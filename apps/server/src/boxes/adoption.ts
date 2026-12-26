import { isIP } from "node:net";
import {
	type BoxAddStartInput,
	type BoxAddStartResult,
	type BoxAdoptionState,
	type BoxCheck,
	type BoxReady,
	Color,
	NeoError,
} from "@neo/shared";
import type { SecretStore } from "../secrets/store.js";
import {
	checkHmac,
	deleteBoxKeys,
	hashSecret,
	hmacMatches,
	makeBoxKeys,
	newAdoptionSecret,
	newBoxId,
	readyHmac,
	saveBoxKeys,
} from "./keys.js";
import type { PackedRelease } from "./release.js";
import {
	type DockerRanges,
	renderSetupScript,
	setupCommand,
	sha256Hex,
} from "./setup-script.js";
import type { BoxStore, StoredAdoption } from "./store.js";

// Adding a box. The owner asks for a command (`start`); the command downloads a script from box 1 and runs it on the new host with
// a one-time secret; at the end the script tells box 1 that the host is ready (`ready`), with a proof that it knew the secret. Box 1
// then connects, and stores the box only after the first hello (`deps.admit`). The script and release routes answer only while the
// adoption is open (not used, not expired, not ended).

/** An offer is good for this long. */
export const ADOPTION_VALID_MS = 30 * 60_000;
/** At most this many offers are open at once. */
export const MAX_OPEN_ADOPTIONS = 4;
/** A box that sends a wrong proof this often closes its adoption. */
export const MAX_WRONG_PROOFS = 5;

/** The new computer is the one neod runs on (its address is this panel's own). */
export const REFUSED_SELF =
	"That is the computer neod runs on, not another one";

/**
 * The setup script prints at most this many characters of the panel's reply, the `{"error":"` start and the `"}` end included
 * (`cut -c1-300` in `setup-script.ts`). A refusal longer than this reaches the owner cut off.
 */
export const SETUP_SCRIPT_PRINT_LIMIT = 300;

/**
 * The new computer has the machine id of the one neod runs on: it is that computer, or a copy of it (a cloned virtual machine
 * keeps the id of the original). The copy needs an id of its own before it can be a box. Short, with the whole fix on one line,
 * and no quotes in it: the setup script prints the answer as it comes, cut at `SETUP_SCRIPT_PRINT_LIMIT`.
 */
export const REFUSED_SAME_MACHINE_ID =
	"This computer has the same machine id as one already connected (a cloned virtual machine?). On the copy run: " +
	"sudo rm -f /etc/machine-id /var/lib/dbus/machine-id && sudo systemd-machine-id-setup - then run the add command again.";

/** The other refusals the adoption returns to the setup script (`check`, `ready` and the two routes). */
const REFUSALS = {
	notOpen: "This setup is not open",
	releaseChanged:
		"The release changed while this setup was open. Start a new one",
	tooManyProofs: "The box sent a wrong proof too many times",
	wrongProof: "That proof is not right",
	beingFinished: "This setup is already being finished",
	alreadyBox: "That computer is already added as a box",
	noAddress: "neod could not tell the address of the new box",
	nameTaken: "The name was taken in the meantime",
	badHostKey: "The host key of the new box is not one neod can pin",
	notConnected: "neod could not connect to the new box",
} as const;

/** Every refusal the adoption itself can return to the setup script. Each one has to fit `SETUP_SCRIPT_PRINT_LIMIT`. */
export const ADOPTION_REFUSALS: readonly string[] = [
	...Object.values(REFUSALS),
	REFUSED_SELF,
	REFUSED_SAME_MACHINE_ID,
];

/** What `admit` gets once the proof, the address and the refusals have passed. */
export interface Candidate {
	id: string;
	name: string;
	color: Color;
	address: string;
	port: number;
	hostKey: string;
	machineId: string;
}

export interface AdoptionDeps {
	store: BoxStore;
	secrets: SecretStore;
	clock: () => number;
	/** The address a new box reaches this panel at (`https://192.168.1.10`), from the page the owner is on; null when unknown. */
	panelBase(origin: string | undefined): string | null;
	/** The addresses this panel connects from, as a new box will see them. */
	panelAddresses(): Promise<string[]>;
	/** Docker's address ranges on this server, for the new box. */
	dockerRanges?(): DockerRanges;
	/** The packed copy of the running release, or null. */
	release(): Promise<PackedRelease | null>;
	/** What identifies this host: a new box that is this host is refused. */
	self(): { machineId: string | null; addresses: string[] };
	/** What this server is called in the panel: no box may be called the same. */
	localName?(): string;
	/** Connects to the box, checks that it is the host that was set up, and stores it. Throws a NeoError whose message is fit for the owner. */
	admit(candidate: Candidate): Promise<void>;
	/** Called whenever an adoption changes state. */
	onChange?(): void;
}

const open = (a: StoredAdoption, now: number): boolean =>
	a.usedAt === null &&
	(a.state === "waiting" || a.state === "installing") &&
	a.expiresAt > now;

/** The IP address a request came from, as a plain address; null for anything a box cannot be reached at. */
export function usableAddress(raw: string | undefined): string | null {
	if (!raw) return null;
	const plain = raw.replace(/^::ffff:/i, "");
	const family = isIP(plain);
	if (family === 0) return null;
	if (family === 4) {
		if (/^(127\.|0\.|169\.254\.|22[4-9]\.|23\d\.|24\d\.|25[0-5]\.)/.test(plain))
			return null;
		return plain;
	}
	const lower = plain.toLowerCase();
	if (lower === "::1" || lower === "::" || lower.startsWith("fe80:"))
		return null;
	return plain;
}

export class AdoptionService {
	private readonly wrongProofs = new Map<string, number>();
	private readonly working = new Set<string>();

	constructor(private readonly d: AdoptionDeps) {}

	private nameTaken(name: string): boolean {
		return (
			this.d.localName?.().toLowerCase() === name.toLowerCase() ||
			this.d.store.nameTaken(name)
		);
	}

	/** Offers a command for one new box. The secret is in the command and nowhere else. */
	async start(
		input: BoxAddStartInput,
		origin: string | undefined,
	): Promise<BoxAddStartResult> {
		const now = this.d.clock();
		this.sweep();
		if (this.nameTaken(input.name))
			throw new NeoError("CONFLICT", "That name is already in use");
		const pending = this.d.store.adoptions().filter((a) => open(a, now));
		if (pending.length >= MAX_OPEN_ADOPTIONS)
			throw new NeoError(
				"CONFLICT",
				"Too many setups are open. Cancel one or wait for it to run out",
			);
		if (pending.some((a) => a.name.toLowerCase() === input.name.toLowerCase()))
			throw new NeoError("CONFLICT", "A setup with that name is already open");
		const panel = this.d.panelBase(origin);
		if (!panel)
			throw new NeoError(
				"UNAVAILABLE",
				"neod cannot tell which address a new box reaches it at",
			);
		const release = await this.d.release();
		if (!release)
			throw new NeoError(
				"UNAVAILABLE",
				"This server has no packed copy of its release to give a box. Update neod with the installer of this release and try again",
			);
		const addresses = await this.d.panelAddresses();
		if (addresses.length === 0)
			throw new NeoError(
				"UNAVAILABLE",
				"neod has no address that a box could connect back from",
			);
		let id = newBoxId();
		while (this.d.store.adoption(id) || this.d.store.get(id)) id = newBoxId();
		const keys = makeBoxKeys();
		const secret = newAdoptionSecret();
		const script = renderSetupScript({
			panel,
			adoption: id,
			releaseFile: release.file,
			releaseSha256: release.sha256,
			arch: release.arch,
			panelAddresses: addresses.slice(0, 8),
			controlKey: keys.control.publicKey,
			terminalKey: keys.terminal.publicKey,
			docker: this.d.dockerRanges?.(),
		});
		saveBoxKeys(this.d.secrets, id, keys);
		const expiresAt = now + ADOPTION_VALID_MS;
		try {
			this.d.store.insertAdoption({
				id,
				secretHash: hashSecret(secret),
				expiresAt,
				name: input.name,
				color: input.color,
				controlPublic: keys.control.publicKey,
				terminalPublic: keys.terminal.publicKey,
				releaseFile: release.file,
				releaseSha256: release.sha256,
				script,
				createdAt: now,
			});
		} catch (error) {
			deleteBoxKeys(this.d.secrets, id);
			throw error;
		}
		this.d.onChange?.();
		return {
			id: id as BoxAddStartResult["id"],
			command: setupCommand({
				panel,
				adoption: id,
				scriptSha256: sha256Hex(script),
				secret,
			}),
			expiresAt,
		};
	}

	/** Where an adoption stands. An unknown id is NOT_FOUND. */
	state(id: string): BoxAdoptionState {
		const a = this.d.store.adoption(id);
		if (!a) throw new NeoError("NOT_FOUND", "There is no such setup");
		if (a.state === "failed")
			return { failed: a.failure ?? "The setup failed" };
		if (a.state === "done") return "done";
		if (a.expiresAt <= this.d.clock() && a.usedAt === null) return "expired";
		return a.state as "waiting" | "installing" | "connecting";
	}

	/** Ends an offer the owner no longer wants (or one that ran out): its keys are deleted. A box that was added is left alone. */
	cancel(id: string): void {
		const a = this.d.store.adoption(id);
		if (!a) throw new NeoError("NOT_FOUND", "There is no such setup");
		// the keys of a stored box are the box's, whatever the offer says; and while `ready` is inside `admit` the box is about to be
		// stored (it is not yet in the store), so its keys are not to be touched either
		if (a.state === "done" || this.working.has(id) || this.d.store.get(id))
			return;
		deleteBoxKeys(this.d.secrets, id);
		this.d.store.deleteAdoption(id);
		this.wrongProofs.delete(id);
		this.d.onChange?.();
	}

	/** Deletes the keys of offers that ran out or failed, and forgets old rows. Cheap: called before every start and by a timer. */
	sweep(): void {
		const now = this.d.clock();
		for (const a of this.d.store.adoptions()) {
			if (
				a.state === "done" ||
				this.working.has(a.id) ||
				this.d.store.get(a.id)
			)
				continue;
			const ended = a.state === "failed" || a.expiresAt <= now;
			if (ended) deleteBoxKeys(this.d.secrets, a.id);
		}
		for (const id of this.d.store.pruneAdoptions(now))
			this.wrongProofs.delete(id);
	}

	/** Whether a setup is open (its command may run at any time) or a box is being admitted now. */
	pending(): boolean {
		const now = this.d.clock();
		return (
			this.working.size > 0 ||
			this.d.store.adoptions().some((a) => open(a, now))
		);
	}

	private openOrThrow(id: string): StoredAdoption {
		const a = this.d.store.adoption(id);
		// one answer for "never was", "ran out", "used" and "ended": nothing tells a stranger which
		if (!a || !open(a, this.d.clock()))
			throw new NeoError("NOT_FOUND", REFUSALS.notOpen);
		return a;
	}

	/** The script of an open adoption (the first fetch moves it to `installing`). */
	script(id: string): string {
		const a = this.openOrThrow(id);
		if (a.state === "waiting") {
			this.d.store.setAdoption(id, "installing");
			this.d.onChange?.();
		}
		return a.script;
	}

	/** The packed release of an open adoption, if it is still the one the script names. */
	async releaseFile(id: string): Promise<PackedRelease> {
		const a = this.openOrThrow(id);
		const release = await this.d.release();
		if (
			!release ||
			release.file !== a.releaseFile ||
			release.sha256 !== a.releaseSha256
		)
			throw new NeoError("CONFLICT", REFUSALS.releaseChanged);
		return release;
	}

	private fail(id: string, reason: string): never {
		this.d.store.setAdoption(id, "failed", { failure: reason });
		deleteBoxKeys(this.d.secrets, id);
		this.d.onChange?.();
		throw new NeoError("CONFLICT", reason);
	}

	/** A wrong proof counts against the adoption; the fifth ends it. */
	private proveOrThrow(id: string, expected: string, given: string): void {
		if (hmacMatches(expected, given)) return;
		const wrong = (this.wrongProofs.get(id) ?? 0) + 1;
		this.wrongProofs.set(id, wrong);
		if (wrong >= MAX_WRONG_PROOFS) this.fail(id, REFUSALS.tooManyProofs);
		throw new NeoError("FORBIDDEN", REFUSALS.wrongProof);
	}

	/**
	 * The question the setup script asks box 1 before it installs anything: may this computer become this box? It changes nothing
	 * (the offer stays open for the right computer), and it shares the counter of wrong proofs with `ready`. A computer that is a box
	 * already, or is box 1 itself, is refused here, so its key files are never replaced by the keys of a second adoption.
	 */
	check(id: string, body: BoxCheck): void {
		const a = this.openOrThrow(id);
		if (this.working.has(id))
			throw new NeoError("CONFLICT", REFUSALS.beingFinished);
		this.proveOrThrow(id, checkHmac(a.secretHash, body), body.hmac);
		const self = this.d.self();
		if (self.machineId !== null && self.machineId === body.machineId)
			throw new NeoError("CONFLICT", REFUSED_SAME_MACHINE_ID);
		if (this.d.store.byMachineId(body.machineId))
			throw new NeoError("CONFLICT", REFUSALS.alreadyBox);
	}

	/**
	 * The box says it is ready. The proof is checked first (a wrong one counts against the adoption); then the refusals, each
	 * ending the adoption with its reason; then box 1 connects and stores the box. One `ready` per adoption.
	 */
	async ready(
		id: string,
		body: BoxReady,
		from: string | undefined,
	): Promise<void> {
		const a = this.openOrThrow(id);
		if (this.working.has(id))
			throw new NeoError("CONFLICT", REFUSALS.beingFinished);
		this.proveOrThrow(id, readyHmac(a.secretHash, body), body.hmac);
		// From here on the adoption is used up: a second call, even a good one, finds it closed.
		this.working.add(id);
		this.d.store.setAdoption(id, "connecting", { usedAt: this.d.clock() });
		this.d.onChange?.();
		try {
			const address = usableAddress(from);
			if (!address) this.fail(id, REFUSALS.noAddress);
			const self = this.d.self();
			if (self.addresses.includes(address as string))
				this.fail(id, REFUSED_SELF);
			if (self.machineId !== null && self.machineId === body.machineId)
				this.fail(id, REFUSED_SAME_MACHINE_ID);
			if (this.d.store.byMachineId(body.machineId))
				this.fail(id, REFUSALS.alreadyBox);
			if (this.nameTaken(a.name)) this.fail(id, REFUSALS.nameTaken);
			if (
				!/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/.test(
					body.hostKey,
				)
			)
				this.fail(id, REFUSALS.badHostKey);
			try {
				await this.d.admit({
					id,
					name: a.name,
					color: Color.catch("gray").parse(a.color),
					address: address as string,
					port: body.port,
					hostKey: body.hostKey,
					machineId: body.machineId,
				});
			} catch (error) {
				// the owner reads this: only a NeoError's own sentence, never what a lower layer happened to say
				this.fail(
					id,
					error instanceof NeoError ? error.message : REFUSALS.notConnected,
				);
			}
			this.d.store.setAdoption(id, "done");
			this.d.onChange?.();
		} finally {
			this.working.delete(id);
		}
	}
}
