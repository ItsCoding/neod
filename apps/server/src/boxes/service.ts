import { mkdirSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import {
	BoxConnection,
	type BoxConnectionTiming,
	type BoxState,
	type BoxTransport,
	cleanBoxKeyLeftovers,
	sshTransport,
} from "@neo/host";
import {
	type AttentionItem,
	type BoxAddStartInput,
	type BoxAddStartResult,
	type BoxAdoptionState,
	type BoxCredentials,
	type BoxId,
	type BoxInfo,
	type BoxRenameInput,
	type BoxUpdateView,
	type BoxView,
	type Color,
	DEFAULT_DESKTOP_PREFS,
	type HelperOp,
	helperOpTimeoutMs,
	LOCAL_DEFAULT_COLOR,
	NeoError,
	type Regional,
	utcDay,
	utcTime,
} from "@neo/shared";
import type { BoxExpectations } from "../hostops/expect.js";
import type { SecretStore } from "../secrets/store.js";
import {
	type AdoptionDeps,
	AdoptionService,
	type Candidate,
} from "./adoption.js";
import { deleteBoxKeys, loadControlKey } from "./keys.js";
import type { BoxStore, StoredBox } from "./store.js";
import {
	BoxUpdater,
	type BoxUpdaterDeps,
	type MachineWork,
} from "./updater.js";

// The boxes this panel runs: one connection to each (kept for as long as the box is stored), their state for the lists, and what
// the owner does to them: add, rename, remove, reboot, switch off, wake. Adding is `AdoptionService`; a box is stored only after
// its first hello.

export type TerminalOffWhy = "off" | "removed";

/** A box that stays offline this long raises attention (a host key that changed or a refused key raises it at once). */
export const OFFLINE_ATTENTION_MS = 2 * 60_000;
/** After the owner starts a reboot, a switch-off, a wake or an update, nothing is raised for up to this long. */
export const PLANNED_OFFLINE_MS = 10 * 60_000;
/** Adding waits this long for the first hello. */
const ADMIT_TIMEOUT_MS = 60_000;
const SWEEP_EVERY_MS = 5 * 60_000;
/** How often a box that says it has no Docker is asked again. */
const DOCKER_POLL_MS = 30_000;
const HELPER_CALL_MS = 20_000;

export interface BoxServiceDeps {
	store: BoxStore;
	secrets: SecretStore;
	clock: () => number;
	/** The release this server runs: a box that runs another one is in `mismatch`. */
	release: string;
	/** Where ssh keys of the transports are written (a 0700 folder inside is made per box). */
	tmpDir: string;
	/**
	 * What box 1 is called and where it is, for the first row of the list; `color` only once the owner picked one.
	 */
	local: () => { name: string; address: string; color?: Color };
	/** Stores what the owner calls this server and its colour. Without it this server cannot be renamed. */
	renameLocal?(input: { name?: string; color: Color | null }): void;
	/** How the owner writes dates and times, for the sentences the panel shows as they are. */
	regional?(): Regional;
	/** Replaces the ssh transport (tests and the mock box run the agent as a child process). */
	transportFor?(
		box: Pick<StoredBox, "id" | "address" | "port" | "hostKey">,
		privateKey: string,
	): BoxTransport & { dispose?(): Promise<void> };
	timing?: Partial<BoxConnectionTiming>;
	admitTimeoutMs?: number;
	/** Default `DOCKER_POLL_MS` (tests). */
	dockerPollMs?: number;
	/** How many machines neo lists on a box; remove refuses while it is more than none. */
	machinesOn?(id: string): number;
	/** A job works on a machine of the box now: its release is not switched, and the box is not removed. */
	machineWork?(id: string): MachineWork | null;
	/** The apps neod keeps on a box. */
	apps?: {
		/** How many run there; remove refuses while it is more than none. */
		on(id: string): number;
		/** A job of one of them works there now: its release is not switched, and the box is not removed. */
		busy(id: string, away: boolean): boolean;
		/** The box is removed with "forget": their rows, revisions and secrets on this server go. */
		forget(id: string): Promise<void>;
	};
	/**
	 * The machines whose move names this box: an original that a move kept, or a move that is not finished. A box that is named by one
	 * is not removed (its disks and its name are still held for the machine); `forget` does not change that.
	 */
	movesOn?(id: string): { name: string; kept: boolean }[];
	/** Called when a box is connected (at start or when it was added); the function it returns is called when the connection ends. */
	/** Called when a box is removed (its connection is gone already): what neo kept about it goes. */
	onRemoved?(id: string): void;
	onConnection?(
		box: { id: string; name: string },
		connection: BoxConnection,
	): () => void;
	/** What the owner told a box to do and it has not answered since (hostops/expect.ts): its absence is no fault. */
	expected?: Pick<BoxExpectations, "get" | "clear">;
	/** Wake-on-LAN for a MAC address (the LAN service: it adds the device when it is not listed). */
	wake?(mac: string, name: string): Promise<unknown>;
	/** What the adoption needs of its surroundings (the rest it gets from here). */
	adoption: Pick<
		AdoptionDeps,
		"panelBase" | "panelAddresses" | "release" | "self" | "dockerRanges"
	>;
	/**
	 * Keeps the boxes on this server's release (see updater.ts). Without it a box that runs another release stays in `mismatch`
	 * and nothing is sent.
	 */
	update?: {
		source: BoxUpdaterDeps["source"];
		ownUpdateRunning?: BoxUpdaterDeps["ownUpdateRunning"];
		sourceWaitMs?: number;
		waitMs?: number;
		pollMs?: number;
	};
	log?: { warn(o: object, msg: string): void };
}

interface Live {
	conn: BoxConnection;
	transport: BoxTransport & { dispose?(): Promise<void> };
	info: BoxInfo | null;
	/** The next question after Docker, while the box has none. */
	dockerRetry?: ReturnType<typeof setTimeout>;
	off: Array<() => void>;
}

const bytes = (n: number | undefined): number | null =>
	n === undefined ? null : n;

export class BoxService {
	readonly adoption: AdoptionService;
	private readonly live = new Map<string, Live>();
	private readonly listeners = new Set<() => void>();
	private readonly planned = new Map<string, number>();
	/** The account each online box's terminal key opens, as the box said; forgotten when the box goes away. */
	private readonly loginUsers = new Map<string, string>();
	private readonly terminalOff = new Set<
		(id: string, why: TerminalOffWhy) => void
	>();
	/** The terminal orders to one box go to it one at a time (the helper moves a key line: two at once could lose it). */
	private readonly terminalQueue = new Map<string, Promise<unknown>>();
	/** Counts the owner's off orders of a box: an "on" that was overtaken by an "off" must not switch the box back on. */
	private readonly terminalOffs = new Map<string, number>();
	/** When each box that is not there was last seen there (or when neod began waiting for it). */
	private readonly away = new Map<string, number>();
	private sweeper: ReturnType<typeof setInterval> | undefined;
	private started = false;
	private readonly startedAt: number;
	/** Brings a box that runs another release to this server's (null when no source of a build is given). */
	readonly updater: BoxUpdater | null;

	constructor(private readonly d: BoxServiceDeps) {
		this.startedAt = d.clock();
		const update = d.update;
		this.updater = update
			? new BoxUpdater({
					release: d.release,
					connection: (id) => this.live.get(id)?.conn ?? null,
					name: (id) => this.d.store.get(id)?.name ?? "The box",
					source: update.source,
					ownUpdateRunning: update.ownUpdateRunning,
					appsBusy: (id) => this.d.apps?.busy(id, false) ?? false,
					machineWork: (id) => this.d.machineWork?.(id) ?? null,
					sourceWaitMs: update.sourceWaitMs,
					onChange: () => this.emit(),
					expectOffline: (id, ms) => this.expectOffline(id, ms),
					waitMs: update.waitMs,
					pollMs: update.pollMs,
					log: d.log,
				})
			: null;
		this.adoption = new AdoptionService({
			store: d.store,
			secrets: d.secrets,
			clock: d.clock,
			...d.adoption,
			localName: () => d.local().name,
			admit: (candidate) => this.admit(candidate),
			onChange: () => this.emit(),
		});
	}

	// ---- life ----

	/** Connects to every stored box and starts the sweep of old offers. Call once, when the server is ready. */
	async start(): Promise<void> {
		if (this.started) return;
		this.started = true;
		await cleanBoxKeyLeftovers(this.d.tmpDir);
		for (const box of this.d.store.list()) this.attach(box, true);
		this.adoption.sweep();
		this.sweeper = setInterval(() => this.adoption.sweep(), SWEEP_EVERY_MS);
		this.sweeper.unref();
	}

	/** Ends every connection (the processes are gone when this resolves) and removes the keys written for ssh. */
	async stop(): Promise<void> {
		if (this.sweeper) clearInterval(this.sweeper);
		this.sweeper = undefined;
		this.started = false;
		await this.updater?.stop();
		await Promise.all([...this.live.keys()].map((id) => this.detach(id)));
	}

	// ---- what the lists show ----

	list(): BoxView[] {
		const local = this.d.local();
		const own: BoxView = {
			id: "local",
			name: local.name,
			color: local.color ?? LOCAL_DEFAULT_COLOR,
			...(local.color ? { colorPicked: true as const } : {}),
			address: local.address,
			link: "online",
			since: this.startedAt,
			reason: null,
			release: this.d.release,
			memoryBytes: totalmem(),
			memoryFreeBytes: null,
			diskBytes: null,
			diskFreeBytes: null,
			threads: availableParallelism(),
			terminalEnabled: true,
			canWake: false,
		};
		return [own, ...this.d.store.list().map((box) => this.view(box))];
	}

	private view(box: StoredBox): BoxView {
		const live = this.live.get(box.id);
		const state: BoxState = live?.conn.state ?? {
			link: "refused",
			since: this.d.clock(),
			release: box.release,
			reason: "The key for this box is missing",
		};
		const info = live?.info ?? null;
		return {
			id: box.id as BoxId,
			name: box.name,
			color: box.color as Color,
			address: box.address,
			link: state.link,
			// for a box that is not there, since when it was last seen (not since the last retry)
			since: this.away.get(box.id) ?? state.since,
			reason: state.reason,
			release: state.release ?? box.release,
			memoryBytes: bytes(info?.memoryBytes),
			memoryFreeBytes: null,
			diskBytes: null,
			diskFreeBytes: bytes(info?.diskFreeBytes),
			threads: bytes(info?.threads),
			...(info && info.docker !== "off" && state.link === "online"
				? { docker: info.docker }
				: {}),
			terminalEnabled: box.terminalEnabled,
			canWake: box.mac !== null,
			...this.updateView(box.id),
			...this.expectedView(box.id, state.link === "online"),
		};
	}

	private expectedView(id: string, online: boolean): Pick<BoxView, "expected"> {
		const expected = online ? null : this.d.expected?.get(id);
		return expected
			? { expected: { action: expected.action, at: expected.at } }
			: {};
	}

	/** The update of a box, only while there is something to say (an update on its way, or one that failed). */
	private updateView(id: string): { update?: BoxUpdateView } {
		const state = this.updater?.state(id);
		return state && state.step !== "current" ? { update: state } : {};
	}

	/** What an action is told while a box runs another release: it is being updated, or it could not be. */
	private mismatchText(id: string, name: string): string {
		const state = this.updater?.state(id);
		return state?.step === "failed"
			? `${name} runs another release of neod and could not be updated. Open Settings > Boxes and choose Try again`
			: `${name} is being updated`;
	}

	/** "Try again" after an update that did not finish. */
	retryUpdate(id: string): void {
		this.box(id);
		if (!this.updater)
			throw new NeoError("UNAVAILABLE", "Updates of boxes are not available");
		this.updater.retry(id);
	}

	/** The connection to a box (for the services that talk to it). */
	connection(id: string): BoxConnection {
		if (id === "local")
			throw new NeoError("UNAVAILABLE", "That is this server itself");
		const live = this.live.get(id);
		if (!live || !this.d.store.get(id))
			throw new NeoError("NOT_FOUND", "There is no such box");
		return live.conn;
	}

	/**
	 * What a job process needs to reach these boxes (address, pinned host key, the control key). Handed to the job through a 0600 file
	 * (jobs/files.ts) and nowhere else; never logged, never part of an error.
	 */
	credentialsFor(ids: string[]): BoxCredentials {
		return ids.map((id) => {
			const box = this.box(id);
			const key = loadControlKey(this.d.secrets, box.id);
			if (!key)
				throw new NeoError("UNAVAILABLE", `The key for ${box.name} is missing`);
			return {
				id: box.id as BoxId,
				name: box.name,
				address: box.address,
				port: box.port,
				hostKey: box.hostKey,
				privateKey: key,
			};
		});
	}

	onChange(callback: () => void): () => void {
		this.listeners.add(callback);
		return () => this.listeners.delete(callback);
	}

	private emit(): void {
		for (const callback of [...this.listeners]) {
			try {
				callback();
			} catch {
				// a listener that throws must not stop the others
			}
		}
	}

	// ---- adding ----

	startAdoption(
		input: BoxAddStartInput,
		origin: string | undefined,
	): Promise<BoxAddStartResult> {
		return this.adoption.start(input, origin);
	}

	/** What is under way for a box that a restart of neod would cut into, or null. */
	underWay(): "setup" | "update" | null {
		if (this.adoption.pending()) return "setup";
		return this.updater?.anyBusy() ? "update" : null;
	}

	adoptionState(id: string): BoxAdoptionState {
		return this.adoption.state(id);
	}

	/** Connects to a box that proved itself, waits for its first hello, and only then stores it. */
	private async admit(c: Candidate): Promise<void> {
		const key = loadControlKey(this.d.secrets, c.id);
		if (!key)
			throw new NeoError("UNAVAILABLE", "The key for the new box is missing");
		const target = {
			id: c.id,
			address: c.address,
			port: c.port,
			hostKey: c.hostKey,
		};
		const transport = this.makeTransport(target, key);
		const conn = new BoxConnection({
			name: c.name,
			release: this.d.release,
			transport,
			timing: this.d.timing,
			mismatchMessage: () => this.mismatchText(c.id, c.name),
		});
		const dropped = async (): Promise<void> => {
			await conn.stop().catch(() => {});
			await transport.dispose?.().catch(() => {});
		};
		const first = new Promise<BoxState>((resolve) => {
			const timer = setTimeout(
				() => resolve(conn.state),
				this.d.admitTimeoutMs ?? ADMIT_TIMEOUT_MS,
			);
			const off = conn.onState((state) => {
				if (
					state.link === "online" ||
					state.link === "mismatch" ||
					state.link === "refused"
				) {
					clearTimeout(timer);
					off();
					resolve(state);
				}
			});
		});
		conn.start();
		const state = await first;
		if (state.link !== "online" && state.link !== "mismatch") {
			await dropped();
			throw new NeoError(
				"UNAVAILABLE",
				`neod could not connect to the new box: ${state.reason ?? "no answer"}`,
			);
		}
		if (conn.machineId !== c.machineId) {
			await dropped();
			throw new NeoError(
				"CONFLICT",
				"The computer that answered is not the one that was set up",
			);
		}
		const now = this.d.clock();
		try {
			this.d.store.insert({
				id: c.id,
				name: c.name,
				color: c.color,
				address: c.address,
				port: c.port,
				hostKey: c.hostKey,
				machineId: c.machineId,
				mac: null,
				release: state.release,
				terminalEnabled: true,
				createdAt: now,
				lastSeenAt: now,
			});
		} catch {
			await dropped();
			throw new NeoError("CONFLICT", "That computer or name is already added");
		}
		// later: storage assignBoxFolder at adoption
		this.register(c.id, conn, transport);
		this.emit();
		void this.refreshInfo(c.id);
	}

	private makeTransport(
		box: Pick<StoredBox, "id" | "address" | "port" | "hostKey">,
		privateKey: string,
	): BoxTransport & { dispose?(): Promise<void> } {
		if (this.d.transportFor) return this.d.transportFor(box, privateKey);
		// the folder of the key files is made when the first transport needs it, so a host with no box has none
		mkdirSync(this.d.tmpDir, { recursive: true, mode: 0o700 });
		return sshTransport({
			address: box.address,
			port: box.port,
			hostKey: box.hostKey,
			privateKey,
			tmpDir: this.d.tmpDir,
		});
	}

	// ---- connections ----

	/** Makes the connection of a stored box (at start) and starts it. A box whose key is gone is shown as refused. */
	private attach(box: StoredBox, begin: boolean): void {
		const key = loadControlKey(this.d.secrets, box.id);
		if (!key) {
			this.d.log?.warn({ box: box.id }, "the key of a box is missing");
			return;
		}
		let transport: BoxTransport & { dispose?(): Promise<void> };
		try {
			transport = this.makeTransport(box, key);
		} catch (error) {
			this.d.log?.warn(
				{ box: box.id, name: error instanceof Error ? error.name : "unknown" },
				"a box could not be set up",
			);
			return;
		}
		const conn = new BoxConnection({
			name: box.name,
			release: this.d.release,
			transport,
			timing: this.d.timing,
			mismatchMessage: () => this.mismatchText(box.id, box.name),
		});
		this.register(box.id, conn, transport);
		if (begin) conn.start();
	}

	private register(
		id: string,
		conn: BoxConnection,
		transport: BoxTransport & { dispose?(): Promise<void> },
	): void {
		const live: Live = { conn, transport, info: null, off: [] };
		// the machines of this box join the lists of the VM driver for as long as the connection is kept
		const leaveVm = this.d.onConnection?.(
			{ id, name: this.d.store.get(id)?.name ?? "The box" },
			conn,
		);
		if (leaveVm) live.off.push(leaveVm);
		const there =
			conn.state.link === "online" || conn.state.link === "mismatch";
		// when the box was last known to be there: attention counts from here, not from the last retry
		if (there) this.away.delete(id);
		else this.away.set(id, this.d.clock());
		live.off.push(
			conn.onState((state) => {
				if (state.link === "online" || state.link === "mismatch") {
					this.away.delete(id);
					this.planned.delete(id);
					this.d.store.update(id, {
						release: state.release,
						lastSeenAt: this.d.clock(),
					});
					if (state.link === "online") {
						void this.refreshInfo(id);
						void this.enforceTerminal(id);
					}
				} else if (!this.away.has(id)) this.away.set(id, this.d.clock());
				// a box that went away may come back as another login (a reinstall): ask again
				if (state.link !== "online") this.loginUsers.delete(id);
				this.emit();
				// every connect compares the releases
				this.updater?.check(id);
			}),
		);
		this.live.set(id, live);
		if (conn.state.link === "online") void this.refreshInfo(id);
		if (there) this.updater?.check(id);
	}

	/** Asks a box who it is (memory, disk, MAC) and keeps the answer for the lists. */
	private async refreshInfo(id: string): Promise<void> {
		const live = this.live.get(id);
		if (!live) return;
		try {
			const info = await live.conn.request("box.info", {});
			if (this.live.get(id) !== live) return;
			live.info = info;
			const stored = this.d.store.get(id);
			if (stored && info.mac && stored.mac !== info.mac)
				this.d.store.update(id, { mac: info.mac });
			this.emit();
		} catch {
			// offline again or an answer neod does not understand: the lists keep what they had
		}
		// A box gets Docker minutes after it answers with a new release (the installer is still running): asked again until it is there.
		if (
			this.live.get(id) !== live ||
			live.info?.docker !== null ||
			live.conn.state.link !== "online"
		)
			return;
		clearTimeout(live.dockerRetry);
		live.dockerRetry = setTimeout(
			() => void this.refreshInfo(id),
			this.d.dockerPollMs ?? DOCKER_POLL_MS,
		);
		live.dockerRetry.unref();
	}

	private async detach(id: string): Promise<void> {
		const live = this.live.get(id);
		if (!live) return;
		this.live.delete(id);
		clearTimeout(live.dockerRetry);
		for (const off of live.off) off();
		await live.conn.stop().catch(() => {});
		await live.transport.dispose?.().catch(() => {});
	}

	// ---- what the owner does to a box ----

	private box(id: string): StoredBox {
		if (id === "local")
			throw new NeoError("INVALID", "That is this server itself");
		const box = this.d.store.get(id);
		if (!box) throw new NeoError("NOT_FOUND", "There is no such box");
		return box;
	}

	/**
	 * Name and colour of a box, or of this server (`local`). A name is used once across this server and the boxes; a new colour
	 * with the name as it was (sent back, or left out) is never refused for the name.
	 */
	rename(id: string, input: Pick<BoxRenameInput, "name" | "color">): void {
		const wanted = input.name?.toLowerCase();
		const taken = () => new NeoError("CONFLICT", "That name is already in use");
		if (id === "local") {
			if (!this.d.renameLocal)
				throw new NeoError("UNAVAILABLE", "This server cannot be renamed");
			if (
				input.name !== undefined &&
				wanted !== this.d.local().name.toLowerCase() &&
				this.d.store.nameTaken(input.name)
			)
				throw taken();
			this.d.renameLocal({ name: input.name, color: input.color });
		} else {
			const box = this.box(id);
			if (input.color === null)
				throw new NeoError("INVALID", "A box always has a colour");
			if (
				input.name !== undefined &&
				((wanted !== box.name.toLowerCase() &&
					wanted === this.d.local().name.toLowerCase()) ||
					this.d.store.nameTaken(input.name, id))
			)
				throw taken();
			this.d.store.update(box.id, { name: input.name, color: input.color });
		}
		this.emit();
	}

	/**
	 * Takes a box out of neo: the pin, the keys and the row go; nothing on the box is stopped. A box that is online is asked to
	 * delete its key files (`box.release`); if it cannot, nothing is removed, so the owner can try again. An offline box keeps
	 * its files and the owner runs `sudo neo box leave` on it. `released` says which of the two happened.
	 */
	async remove(
		id: string,
		o: { forget: boolean },
	): Promise<{ released: boolean }> {
		const box = this.box(id);
		const moves = this.d.movesOn?.(id) ?? [];
		if (moves.length > 0) {
			const named = (kept: boolean) =>
				moves.filter((m) => m.kept === kept).map((m) => m.name);
			const [kept, open] = [named(true), named(false)].map((n) => n.join(", "));
			// Going back, deleting and finishing all need the box: while it is away none of them is offered as if it worked now. A move
			// that is not finished can neither go back nor lose its original.
			const connected = this.live.get(id)?.conn.state.link === "online";
			const ways = [
				...(kept ? [`go back or delete the original of ${kept}`] : []),
				...(open
					? [
							`let the move of ${open} finish (Home says what it waits for, and "Settle this move" there ends it when neod cannot)`,
						]
					: []),
			].join(", and ");
			const way = connected
				? `First ${ways}`
				: `${box.name} cannot be removed while this is open. It is not connected. If ${box.name} is gone for good, use "Settle this move" on Home; for a finished move it is offered once the box has been away for a day`;
			throw new NeoError(
				"CONFLICT",
				`The move of ${moves.map((m) => m.name).join(", ")} names ${box.name}: an original is kept there or a move is not finished. ${way}`,
			);
		}
		// with "forget" too: a job that works there would lose the rows it settles into
		const link = this.live.get(id)?.conn.state.link;
		if (this.d.apps?.busy(id, link !== "online" && link !== "mismatch"))
			throw new NeoError(
				"CONFLICT",
				`An app on ${box.name} is being deployed or changed. Wait for it to finish, or cancel it, then remove ${box.name}`,
			);
		const work = this.d.machineWork?.(id);
		// a scan of its disks does not hold a removal back: it ends with the box
		if (work && work !== "scan")
			throw new NeoError(
				"CONFLICT",
				`A machine on ${box.name} ${{ backup: "is being backed up", restore: "is being restored", move: "is being moved" }[work]}. Wait for it to finish, or cancel it, then remove ${box.name}`,
			);
		const listed = [
			["machine", this.d.machinesOn?.(id) ?? 0],
			["app", this.d.apps?.on(id) ?? 0],
		] as const;
		const there = listed
			.filter(([, n]) => n > 0)
			.map(([what, n]) => `${n} ${what}${n === 1 ? "" : "s"}`)
			.join(" and ");
		if (there && !o.forget)
			throw new NeoError(
				"CONFLICT",
				`neod still lists ${there} on ${box.name}. Remove them first, or choose to forget them`,
			);
		const live = this.live.get(id);
		let released = false;
		if (live?.conn.state.link === "online") {
			try {
				await this.helper(id, "box.release");
				released = true;
			} catch {
				throw new NeoError(
					"UNAVAILABLE",
					`${box.name} did not let go. Try again, or run "sudo neo box leave" on it and remove it once it shows as offline`,
				);
			}
		}
		this.updater?.forget(id);
		await this.detach(id);
		// before the box's row goes: cut off here, the box is still listed and can be removed again
		await this.d.apps?.forget(id);
		this.d.store.delete(id);
		deleteBoxKeys(this.d.secrets, id);
		this.planned.delete(id);
		this.away.delete(id);
		this.loginUsers.delete(id);
		this.emitTerminalOff(id, "removed");
		this.d.onRemoved?.(id);
		this.emit();
		return { released };
	}

	private async helper(
		id: string,
		op: HelperOp,
		args: Record<string, unknown> = {},
	): Promise<void> {
		const conn = this.connection(id);
		await conn.call(
			"helper.call",
			{ op, args },
			{
				// longer than the helper of the box takes itself: an error here must mean that nothing follows
				signal: AbortSignal.timeout(
					Math.max(HELPER_CALL_MS, (helperOpTimeoutMs(op) ?? 0) + 5000),
				),
			},
		);
	}

	// ---- the terminal of a box ----

	/** The boxes a terminal may be opened to, as the terminal targets see them: where each is, its pin and whether it is there. */
	terminalBoxes(): Array<{
		id: string;
		name: string;
		address: string;
		port: number;
		hostKey: string;
		enabled: boolean;
		link: BoxView["link"];
	}> {
		return this.d.store.list().map((box) => ({
			id: box.id,
			name: box.name,
			address: box.address,
			port: box.port,
			hostKey: box.hostKey,
			enabled: box.terminalEnabled,
			link: this.live.get(box.id)?.conn.state.link ?? "refused",
		}));
	}

	/**
	 * The account the box's terminal key opens a shell as, as the box says (its `NEO_LOGIN_USER`). Only a box that answers is asked;
	 * the answer is kept until the box goes away.
	 */
	async terminalLogin(id: string): Promise<string> {
		const box = this.box(id);
		const live = this.live.get(id);
		if (live?.conn.state.link !== "online")
			throw new NeoError("UNAVAILABLE", `${box.name} is not answering`);
		const known = this.loginUsers.get(id);
		if (known) return known;
		const { loginUser } = await live.conn.request("terminal.info", {});
		// asked while the box went away: the answer is not kept
		if (this.live.get(id) === live && live.conn.state.link === "online")
			this.loginUsers.set(id, loginUser);
		return loginUser;
	}

	/** Forgets what boxes said about their login user (tests). */
	dropLoginUsers(): void {
		this.loginUsers.clear();
	}

	/**
	 * Calls `callback(id, why)` when box 1 stops opening terminals to a box: `off` (switched off: open terminals close, the sessions
	 * stay in the box's tmux) or `removed` (the box is gone: its sessions end).
	 */
	onTerminalOff(
		callback: (id: string, why: TerminalOffWhy) => void,
	): () => void {
		this.terminalOff.add(callback);
		return () => this.terminalOff.delete(callback);
	}

	private emitTerminalOff(id: string, why: TerminalOffWhy): void {
		for (const callback of [...this.terminalOff]) {
			try {
				callback(id, why);
			} catch {
				// a listener that throws must not stop the others
			}
		}
	}

	/**
	 * The terminal switch. Off is certain on box 1's side at once (no terminal is opened, open ones end) and then the box is asked
	 * to move the key line out of `terminal.keys`; a box that cannot be asked gets the order when it is back (`applied` false).
	 * On needs the box: it puts the line back first, and only then does box 1 open terminals again.
	 */
	async setTerminal(
		id: string,
		enabled: boolean,
	): Promise<{ applied: boolean }> {
		const box = this.box(id);
		const online = this.live.get(id)?.conn.state.link === "online";
		if (enabled) {
			if (!online)
				throw new NeoError(
					"UNAVAILABLE",
					`${box.name} has to answer to switch its terminal on, because it moves a key on the box. Try again when it is online`,
				);
			const offsBefore = this.terminalOffs.get(id) ?? 0;
			return await this.inTerminalQueue(id, async () => {
				try {
					await this.helper(id, "box.terminal.set", { enabled: true });
				} catch {
					throw new NeoError(
						"UNAVAILABLE",
						`${box.name} did not switch its terminal on. Try again`,
					);
				}
				// The owner switched it off while the box was busy: that order was queued after this one and wins.
				if ((this.terminalOffs.get(id) ?? 0) !== offsBefore)
					throw new NeoError(
						"UNAVAILABLE",
						`${box.name}'s terminal was switched off meanwhile`,
					);
				if (!this.d.store.get(id)) return { applied: true };
				this.d.store.update(id, { terminalEnabled: true });
				this.emit();
				return { applied: true };
			});
		}
		this.terminalOffs.set(id, (this.terminalOffs.get(id) ?? 0) + 1);
		this.d.store.update(id, { terminalEnabled: false });
		this.emitTerminalOff(id, "off");
		this.emit();
		if (!online) return { applied: false };
		return await this.inTerminalQueue(id, async () => {
			try {
				await this.helper(id, "box.terminal.set", { enabled: false });
				return { applied: true };
			} catch {
				// the order is repeated at the next connect
				return { applied: false };
			}
		});
	}

	/** Runs a terminal order of one box after the ones before it have finished (whatever became of them). */
	private inTerminalQueue<T>(id: string, task: () => Promise<T>): Promise<T> {
		const run = (this.terminalQueue.get(id) ?? Promise.resolve()).then(
			task,
			task,
		);
		const tail = run.catch(() => {});
		this.terminalQueue.set(id, tail);
		void tail.then(() => {
			if (this.terminalQueue.get(id) === tail) this.terminalQueue.delete(id);
		});
		return run;
	}

	/** A box whose terminal is off gets the order again whenever it connects (it may have been away, or the first order failed). */
	private async enforceTerminal(id: string): Promise<void> {
		await this.inTerminalQueue(id, async () => {
			// read the store when it is this order's turn: a switch on that went before it has changed the answer
			const box = this.d.store.get(id);
			if (!box || box.terminalEnabled) return;
			try {
				await this.helper(id, "box.terminal.set", { enabled: false });
			} catch {
				// a box on another release refuses it (it is being updated); the next connect asks again
			}
		});
	}

	/** Tells attention that a box is expected to be away for a while (the owner started it). */
	expectOffline(id: string, ms: number = PLANNED_OFFLINE_MS): void {
		this.planned.set(id, this.d.clock() + ms);
	}

	async reboot(id: string): Promise<void> {
		this.box(id);
		await this.helper(id, "system.reboot");
		this.expectOffline(id);
		this.emit();
	}

	async shutdown(id: string): Promise<void> {
		this.box(id);
		await this.helper(id, "system.poweroff");
		this.expectOffline(id);
		this.emit();
	}

	async wake(id: string): Promise<void> {
		const box = this.box(id);
		if (!box.mac || !this.d.wake)
			throw new NeoError(
				"UNAVAILABLE",
				`neod does not know the network address to wake ${box.name} with`,
			);
		if (this.live.get(id)?.conn.state.link === "online")
			throw new NeoError("CONFLICT", `${box.name} is on already`);
		await this.d.wake(box.mac, box.name);
		// from now on it is wanted back
		this.d.expected?.clear(id);
		this.expectOffline(id);
		this.emit();
	}

	// ---- attention ----

	/** A box that is away for 2 minutes, or one that refuses (a changed host key) at once; nothing while the owner expects it. */
	attention(): AttentionItem[] {
		const now = this.d.clock();
		const items: AttentionItem[] = [];
		const regional = this.d.regional?.() ?? DEFAULT_DESKTOP_PREFS.regional;
		for (const box of this.d.store.list()) {
			const state = this.live.get(box.id)?.conn.state;
			if (!state) {
				items.push({
					id: `box-key:${box.id}`,
					level: "error",
					title: `${box.name} cannot be reached`,
					detail: `The key for ${box.name} is missing. Remove ${box.name} in Settings > Boxes and add it again.`,
					href: "/settings/boxes",
				});
				continue;
			}
			if (state.link === "refused") {
				items.push({
					id: `box-refused:${box.id}`,
					level: "error",
					title: `${box.name} was refused`,
					detail: `The host key of ${box.name} changed, or it no longer accepts this server's key. neod does not connect until you decide: remove ${box.name} in Settings > Boxes and add it again if you trust it.`,
					href: "/settings/boxes",
				});
				continue;
			}
			if (state.link === "online" || state.link === "mismatch") continue;
			const expected = this.d.expected?.get(box.id) ?? null;
			if (expected?.action === "poweroff") continue;
			if (expected) {
				if (now - expected.at < PLANNED_OFFLINE_MS) continue;
				items.push({
					id: `box-offline:${box.id}`,
					level: "warn",
					title: `${box.name} has not come back`,
					detail: `You restarted it on ${utcDay(expected.at, regional)} at ${utcTime(expected.at, regional)} UTC, and it has not answered since.${
						expected.asksPassword === false
							? ""
							: expected.asksPassword
								? " Its system disk is encrypted: it may be waiting for the password at its own screen."
								: " If its system disk is encrypted, it may be waiting for the password at its own screen."
					}`,
					href: "/settings/boxes",
				});
				continue;
			}
			if ((this.planned.get(box.id) ?? 0) > now) continue;
			const since = this.away.get(box.id) ?? state.since;
			if (now - since < OFFLINE_ATTENTION_MS) continue;
			items.push({
				id: `box-offline:${box.id}`,
				level: "warn",
				title: `${box.name} is offline`,
				detail: `It has been away since ${utcDay(since, regional)} ${utcTime(since, regional)} UTC. Things on it are shown as they were.`,
				href: "/settings/boxes",
			});
		}
		if (this.updater) items.push(...this.updater.attention());
		return items;
	}
}
