import { createReadStream } from "node:fs";
import type { Duplex } from "node:stream";
import type { BoxConnection, BoxState } from "@neo/host";
import { LineReader } from "@neo/host/box";
import {
	AGENT_MAX_LINE_BYTES,
	type AttentionItem,
	compareRelease,
	NeoError,
	parseWireLine,
	ReleasePutDone,
	type ReleaseStatus,
} from "@neo/shared";

// Keeps a box on the release box 1 runs (milestone 4). On every connect the two releases are compared; when they differ, box 1 sends
// the signed build it runs and the box installs it with its own root helper (`release.put`, `release.apply`), or, when box 1 went back
// to an older release the box still has installed, the box goes back too (`release.rollback`). Then it waits for the box to answer
// with the right release. One automatic attempt is made per release; after that the owner sees it and chooses "Try again".
//
// The signature is checked by the box's own `neo-helper` as root, with the verifier of the self-update: nothing here decides that a
// build is good. What this file adds is the order of the steps, the waiting, and what the owner is told.

/** How long the box gets to come back with the new release after the installer started. */
export const UPDATE_WAIT_MS = 15 * 60_000;
const POLL_MS = 5_000;
/** The whole transfer of the tarball must finish within this time. */
const SEND_LIMIT_MS = 30 * 60_000;
// after this long of waiting for a unit of an app on the box, the owner is told
const UNITS_TOLD_MS = 30 * 60_000;

export type BoxUpdateStep =
	"current" | "sending" | "installing" | "waiting" | "failed";

export interface BoxUpdateState {
	step: BoxUpdateStep;
	/** For the owner: what is happening, or why it failed. Never a path, a key or anything the box read out of a file. */
	message: string | null;
}

/** The signed build box 1 runs: the packed copy it kept, with the manifest and the signature that came with it. */
export interface UpdateSource {
	version: string;
	/** The tarball on this host. */
	path: string;
	/** From the signed manifest: what the bytes must hash to, and how many there are. */
	sha256: string;
	bytes: number;
	manifest: string;
	signature: string;
}

/** What a job does with a machine of a box that must not lose it half way; or it walks the box's disks (`scan`). */
export type MachineWork = "backup" | "restore" | "move" | "scan";

const workText = (work: MachineWork): string =>
	work === "scan" ? "scan of its disks" : `machine's ${work}`;

export interface BoxUpdaterDeps {
	/** The release this server runs. */
	release: string;
	/** The connection of a stored box, or null when there is none. */
	connection(id: string): BoxConnection | null;
	/** What the owner calls the box. */
	name(id: string): string;
	/** The signed build of `release`, or null when this server has none to send (installed by hand and never updated). */
	source(): Promise<UpdateSource | null>;
	/** This server's own update (the installer of the release it runs) has not ended yet: the build it keeps is not there yet. */
	ownUpdateRunning?(): Promise<boolean>;
	/** A job of an app works on the box now: its release is not switched meanwhile. */
	appsBusy?(id: string): boolean;
	/** A job works on a machine of the box now (see `MachineWork`): its release is not switched meanwhile either. */
	machineWork?(id: string): MachineWork | null;
	/** How long a build that is not there yet is waited for while the own update runs (default 10 minutes). */
	sourceWaitMs?: number;
	/** Something changed that the lists show. */
	onChange(): void;
	/** The box is expected to be away for about this long (the installer restarts things). */
	expectOffline?(id: string, ms: number): void;
	waitMs?: number;
	pollMs?: number;
	now?: () => number;
	log?: { warn(o: object, msg: string): void };
}

interface Entry {
	state: BoxUpdateState;
	/** The release that was tried automatically (or by "Try again"): no second automatic attempt for it. */
	attempted: string | null;
	run: Promise<void> | null;
	abort: AbortController | null;
	/** The update has waited so long for a unit of an app that the owner is told. */
	overdue?: boolean;
}

/** The text a refusal or a failure of the box carries, cut to something the owner can read. */
const plain = (text: string, max = 300): string =>
	text.replace(/[^\x20-\x7e]/g, "?").slice(0, max);

export class BoxUpdater {
	private readonly entries = new Map<string, Entry>();
	private readonly waitMs: number;
	private readonly pollMs: number;
	private readonly sourceWaitMs: number;
	private readonly now: () => number;
	private closed = false;

	constructor(private readonly d: BoxUpdaterDeps) {
		this.waitMs = d.waitMs ?? UPDATE_WAIT_MS;
		this.pollMs = d.pollMs ?? POLL_MS;
		this.sourceWaitMs = d.sourceWaitMs ?? 10 * 60_000;
		this.now = d.now ?? Date.now;
	}

	private entry(id: string): Entry {
		let entry = this.entries.get(id);
		if (!entry) {
			entry = {
				state: { step: "current", message: null },
				attempted: null,
				run: null,
				abort: null,
			};
			this.entries.set(id, entry);
		}
		return entry;
	}

	state(id: string): BoxUpdateState {
		const { step, message } = this.entry(id).state;
		return { step, message };
	}

	/** Whether the box is in the middle of an update (the link is `mismatch` then, and the lists say "being updated"). */
	busy(id: string): boolean {
		const step = this.entries.get(id)?.state.step;
		return step === "sending" || step === "installing" || step === "waiting";
	}

	/** Whether any box is in the middle of an update. */
	anyBusy(): boolean {
		return [...this.entries.keys()].some((id) => this.busy(id));
	}

	/** Resolves when no run of this box is going on (tests, and a clean stop). */
	async settled(id: string): Promise<void> {
		await this.entries.get(id)?.run;
	}

	/** Called whenever the link of a box changes: compares the releases and, when they differ, starts the one automatic attempt. */
	check(id: string): void {
		if (this.closed) return;
		const link = this.d.connection(id);
		if (!link) return;
		const seen: Readonly<BoxState> = link.state;
		if (seen.link !== "online" && seen.link !== "mismatch") return;
		const entry = this.entry(id);
		if (entry.run) return;
		if (seen.release === null) return;
		if (seen.release === this.d.release) {
			if (entry.state.step !== "current" || entry.state.message !== null) {
				entry.state = { step: "current", message: null };
				this.d.onChange();
			}
			// a later release difference is a new case: it gets its own attempt
			entry.attempted = null;
			return;
		}
		if (entry.attempted === this.d.release) return;
		this.start(id, entry, seen.release);
	}

	/** "Try again": one more attempt, whatever happened before. */
	retry(id: string): void {
		const link = this.d.connection(id);
		if (!link) throw new NeoError("NOT_FOUND", "There is no such box");
		const entry = this.entry(id);
		if (entry.run)
			throw new NeoError(
				"CONFLICT",
				`${this.d.name(id)} is being updated already`,
			);
		const seen = link.state;
		if (seen.link !== "online" && seen.link !== "mismatch")
			throw new NeoError("UNAVAILABLE", `${this.d.name(id)} is offline`);
		if (seen.release === this.d.release)
			throw new NeoError(
				"CONFLICT",
				`${this.d.name(id)} runs this release already`,
			);
		this.start(id, entry, seen.release ?? "unknown");
	}

	/** Forgets a box that was removed: a run that is going on is stopped. */
	forget(id: string): void {
		const entry = this.entries.get(id);
		entry?.abort?.abort();
		this.entries.delete(id);
	}

	async stop(): Promise<void> {
		this.closed = true;
		for (const entry of this.entries.values()) entry.abort?.abort();
		await Promise.all([...this.entries.values()].map((e) => e.run));
	}

	/** What the Home screen and the box list show for a box that could not be updated. */
	attention(): AttentionItem[] {
		const items: AttentionItem[] = [];
		for (const [id, entry] of this.entries) {
			const name = this.d.name(id);
			if (entry.overdue) {
				const work = this.d.machineWork?.(id);
				items.push({
					id: `box-update-waits:${id}`,
					level: "warn",
					title: `Update of ${name} waits for ${work ? `a ${workText(work)}` : "a deploy"}`,
					detail: `${work ? `A ${workText(work)}` : "A deploy or another change of an app"} still runs on ${name} after half an hour. The update starts when it is done; to update now, cancel the job.`,
					href: "/settings/boxes",
				});
			}
			if (entry.state.step !== "failed") continue;
			items.push({
				id: `box-update:${id}`,
				level: "error",
				title: `${name} could not be updated`,
				detail: `${(entry.state.message ?? "The update did not finish.").slice(0, 380)} Open Settings > Boxes and choose Try again.`,
				href: "/settings/boxes",
			});
		}
		return items;
	}

	// ---- one run ----

	private set(entry: Entry, step: BoxUpdateStep, message: string | null): void {
		entry.state = { step, message };
		this.d.onChange();
	}

	private start(id: string, entry: Entry, boxRelease: string): void {
		entry.attempted = this.d.release;
		const abort = new AbortController();
		entry.abort = abort;
		entry.run = this.run(id, entry, boxRelease, abort.signal)
			.catch((error: unknown) => {
				if (abort.signal.aborted) return;
				const message =
					error instanceof NeoError
						? `${this.d.name(id)}: ${plain(error.message)}`
						: `${this.d.name(id)} could not be updated`;
				if (!(error instanceof NeoError))
					this.d.log?.warn(
						{ box: id, name: error instanceof Error ? error.name : "unknown" },
						"a box update failed",
					);
				this.set(entry, "failed", message);
			})
			.finally(() => {
				entry.overdue = false;
				entry.run = null;
				entry.abort = null;
			});
	}

	private async run(
		id: string,
		entry: Entry,
		boxRelease: string,
		signal: AbortSignal,
	): Promise<void> {
		const name = this.d.name(id);
		const link = this.d.connection(id);
		if (!link) return;
		const target = this.d.release;
		this.set(entry, "sending", `Looking at the release on ${name}`);
		const before = await link.call("release.status", {}, { signal });
		// A box on a newer release than this server (this server went back): it goes back too, when it still has this release.
		// A box on an older one gets the build: a folder left by an update that failed is not a reason to skip the installer.
		let direction: "newer" | "older" | "same";
		try {
			const c = compareRelease(boxRelease, target);
			direction = c > 0 ? "newer" : c < 0 ? "older" : "same";
		} catch {
			direction = "older";
		}
		let runId: string;
		let kind: "update" | "rollback";
		if (direction === "newer") {
			if (!before.installed.includes(target))
				throw new NeoError(
					"CONFLICT",
					`${name} runs a newer release (${boxRelease}) than this server (${target}) and does not have this one any more. Update this server first`,
				);
			kind = "rollback";
			await this.waitForUnits(id, entry, signal);
			this.set(entry, "installing", `Going back to ${target} on ${name}`);
			runId = (
				await link.request("release.rollback", { version: target }, { signal })
			).runId;
		} else {
			// This server may have come up on this release a minute ago: the installer keeps the signed build only after its own health
			// check, and neod is already running by then. While its own update is still running the build is waited for.
			let source = await this.d.source();
			const until = this.now() + this.sourceWaitMs;
			while (
				(!source || source.version !== target) &&
				this.now() < until &&
				(await this.d.ownUpdateRunning?.())
			) {
				this.set(
					entry,
					"sending",
					`Waiting for this server to finish updating itself`,
				);
				await sleep(this.pollMs, signal);
				source = await this.d.source();
			}
			if (!source || source.version !== target)
				throw new NeoError(
					"UNAVAILABLE",
					`This server has no signed copy of its own release (${target}) to send to ${name}. Update this server once in Settings > Updates, then try again`,
				);
			kind = "update";
			this.set(entry, "sending", `Sending release ${target} to ${name}`);
			await this.send(name, link, source, signal);
			await this.waitForUnits(id, entry, signal);
			this.set(entry, "installing", `Installing release ${target} on ${name}`);
			const applied = await link.call("release.apply", {}, { signal });
			if (applied.version !== target)
				throw new NeoError(
					"INVALID",
					`${name} installed ${plain(applied.version, 80)}, not ${target}`,
				);
			runId = applied.runId;
		}
		this.d.expectOffline?.(id, this.waitMs);
		this.set(entry, "waiting", `Waiting for ${name} to run ${target}`);
		await this.waitFor(id, link, { kind, runId, target }, signal);
		// the open session still runs the old agent: a new one says the new release
		link.reconnect();
		this.set(entry, "current", null);
	}

	/**
	 * Waits while a job of an app works on the box: no release is switched under a running `compose up`. A backup, a restore
	 * or a move of a machine there is waited for the same way (the box would refuse the rest of it). This server's jobs
	 * are asked, not the box: every `neo-job-*` unit was started by one, which ends only on the box's word, and an agent of
	 * an older release ends the session on a question it does not know. The box takes no new one meanwhile (it is on another
	 * release). This server's own update does not wait: its units and the follower survive a restart.
	 */
	private async waitForUnits(
		id: string,
		entry: Entry,
		signal: AbortSignal,
	): Promise<void> {
		const name = this.d.name(id);
		const told = this.now() + UNITS_TOLD_MS;
		for (;;) {
			const work = this.d.machineWork?.(id);
			if (!work && !this.d.appsBusy?.(id)) break;
			if (!entry.overdue && this.now() >= told) {
				entry.overdue = true;
				this.d.onChange();
			}
			this.set(
				entry,
				"sending",
				work
					? `Waiting for a deploy or a ${workText(work)} on ${name} to finish`
					: `Waiting for a deploy on ${name} to finish`,
			);
			await sleep(this.pollMs, signal);
		}
		if (entry.overdue) {
			entry.overdue = false;
			this.d.onChange();
		}
	}

	/** Sends the tarball: the box says it is ready, takes exactly `bytes` bytes, and says once more whether they arrived whole. */
	private async send(
		name: string,
		link: BoxConnection,
		source: UpdateSource,
		outer: AbortSignal,
	): Promise<void> {
		const signal = AbortSignal.any([outer, AbortSignal.timeout(SEND_LIMIT_MS)]);
		const stream = await link.stream(
			"release.put",
			{
				sha256: source.sha256,
				bytes: source.bytes,
				manifest: source.manifest,
				signature: source.signature,
			},
			{ signal },
		);
		try {
			const reader = new LineReader(stream, AGENT_MAX_LINE_BYTES);
			const answer = reader.readLine().then(
				(line) => ({ line }),
				() => ({ line: null as string | null }),
			);
			const sent = writeFile(stream, source, signal).then(
				() => ({ sent: true as const }),
				(error: unknown) => ({ error }),
			);
			const first = await Promise.race([answer, sent]);
			let line: string | null;
			if ("line" in first) line = first.line;
			else if ("sent" in first) line = (await answer).line;
			else {
				// the box may have said why it stopped taking bytes (no room, say)
				line = await Promise.race([
					answer.then((a) => a.line),
					new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
				]);
				if (signal.aborted && line === null)
					throw signal.reason ?? new Error("aborted");
				if (line === null && first.error instanceof NeoError) throw first.error;
			}
			if (line === null)
				throw new NeoError(
					"UNAVAILABLE",
					`${name} went away while the release was sent`,
				);
			const parsed = parseWireLine(line, ReleasePutDone);
			if (!parsed.ok)
				throw new NeoError(
					"INTERNAL",
					"The box answered the release in a way neod does not understand",
				);
			if ("failed" in parsed.value)
				throw new NeoError(
					parsed.value.failed.code,
					plain(parsed.value.failed.message),
				);
		} finally {
			stream.destroy();
		}
	}

	/** Polls the box with a session of its own each time (a new session runs what is installed now) until the run ended. */
	private async waitFor(
		id: string,
		link: BoxConnection,
		o: { kind: "update" | "rollback"; runId: string; target: string },
		signal: AbortSignal,
	): Promise<void> {
		const name = this.d.name(id);
		const deadline = this.now() + this.waitMs;
		for (;;) {
			await sleep(this.pollMs, signal);
			if (this.now() > deadline)
				throw new NeoError(
					"UNAVAILABLE",
					`${name} did not come back with release ${o.target} within ${span(this.waitMs)}`,
				);
			let status: ReleaseStatus;
			try {
				status = await link.call("release.status", {}, { signal });
			} catch {
				// not there for a moment (the installer restarts things, sshd may reload): keep waiting until the deadline
				if (signal.aborted) throw signal.reason ?? new Error("aborted");
				continue;
			}
			const run = status.run?.runId === o.runId ? status.run : null;
			if (run && (run.state === "failed" || run.state === "rolled-back")) {
				const why = run.reason ?? run.message ?? "the installer failed";
				throw new NeoError(
					"UNAVAILABLE",
					`${name} could not ${o.kind === "update" ? "install" : "go back to"} release ${o.target}: ${plain(why)}${run.state === "rolled-back" ? ". It is running its old release again" : ""}`,
				);
			}
			if (run && (run.state === "starting" || run.state === "running"))
				continue;
			if (status.release === o.target) return;
		}
	}
}

/** All of `source` into `stream`, in order, with the back-pressure of the stream; ends with exactly the bytes the manifest names. */
async function writeFile(
	stream: Duplex,
	source: UpdateSource,
	signal: AbortSignal,
): Promise<void> {
	let sent = 0;
	for await (const chunk of createReadStream(source.path, {
		highWaterMark: 1024 * 1024,
	})) {
		if (signal.aborted) throw signal.reason ?? new Error("aborted");
		const buffer = chunk as Buffer;
		sent += buffer.length;
		if (sent > source.bytes)
			throw new NeoError(
				"INVALID",
				"The copy of this server's release is larger than its manifest says",
			);
		if (stream.destroyed) throw new Error("closed");
		if (!stream.write(buffer))
			await new Promise<void>((resolve, reject) => {
				const done = (): void => {
					stream.off("drain", done);
					stream.off("close", gone);
					signal.removeEventListener("abort", gone);
					resolve();
				};
				const gone = (): void => {
					stream.off("drain", done);
					stream.off("close", gone);
					signal.removeEventListener("abort", gone);
					reject(new Error("closed"));
				};
				stream.once("drain", done);
				stream.once("close", gone);
				signal.addEventListener("abort", gone);
			});
	}
	if (sent !== source.bytes)
		throw new NeoError(
			"INVALID",
			"The copy of this server's release does not have the size its manifest says",
		);
}

/** "15 minutes", "1 minute", "30 seconds". */
function span(ms: number): string {
	if (ms >= 60_000) {
		const minutes = Math.round(ms / 60_000);
		return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
	}
	const seconds = Math.max(1, Math.ceil(ms / 1000));
	return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason ?? new Error("aborted"));
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(signal.reason ?? new Error("aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}
