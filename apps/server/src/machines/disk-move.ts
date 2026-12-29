import {
	type DiskFacts,
	editDomain,
	type HelperClient,
	headOf,
	type VmDriver,
	vmOn,
} from "@neo/host";
import {
	DISK_FILE_THERE,
	type MachineDetail,
	MachineName,
	type MachinePlace,
	type MoveDiskInput,
	NeoError,
	placeOfPool,
	poolOfPlace,
	type VmPoolName,
	vmFileAt,
	vmPoolDir,
} from "@neo/shared";
import { qcow2HeaderProblem } from "../backups/qcow2-header.js";
import type { Db } from "../db/open.js";
import type { DiskMoveParams } from "../jobs/kinds/machine-disk-move.js";
import { volumePicture } from "../jobs/leftovers.js";
import type { JobService } from "../jobs/service.js";
import { holdUntilEnded } from "./create-claims.js";
import { type DiskMoveNote, DiskMoveNotes } from "./disk-move-notes.js";
import { poolNeed } from "./guard.js";
import { SHUTDOWN_WAIT_MS } from "./move-ops.js";
import type { MachineService } from "./service.js";

// Moving one disk of a machine to another place on this server, and bringing in one whose file neod does not keep. The job
// (jobs/kinds/machine-disk-move.ts) copies, compares and switches; what may be moved, and how a move that was cut off ends, is
// decided here. The one question that settles a cut at any point is which file libvirt's definition names: the new one (then the move
// is finished) or another (then the machine is as it was). The old file is never removed here. The new one is only removed before the
// machine was given it: a machine may have run on it at any time since, also while neod was not there to see it.

const RETRY_MS = 60_000;
/** How long after it was asked a machine may still shut down: the wait of the move and a little more. */
const GOING_OFF_MS = SHUTDOWN_WAIT_MS + 60_000;
/** Files neod itself puts in front of a disk for a while: a backup's layer, the safety copy of an update. */
const LAYER = /\.neo-(bk|au)-/;

export interface DiskMoveDeps {
	db: Db;
	clock: () => number;
	driver: VmDriver;
	helper: Pick<HelperClient, "call">;
	machines: MachineService;
	jobs: JobService;
	/** A file that is on that list as one that goes by itself: from now on only the owner removes it. */
	keepOldDisk: (at: { pool: VmPoolName; volume: string }) => Promise<void>;
	/** Puts a disk neod keeps on the list of old disks, where the owner sees it and removes it. False when there is no such list. */
	recordOldDisks: (
		machine: { name: string; uuid: string },
		disks: { pool: string; volume: string; why: string }[],
	) => Promise<boolean>;
	onError: (what: string, error: unknown) => void;
	/** How long a shutdown may take, and how often the machine is looked at (tests). */
	shutdownWaitMs?: number;
	shutdownPollMs?: number;
}

/** A disk that may be moved, as libvirt has it now. */
export interface Movable {
	detail: MachineDetail;
	facts: DiskFacts & { path: string; format: "qcow2" | "raw" };
	/** Its place; null for a file in a folder neod does not keep. */
	from: { pool: VmPoolName; volume: string } | null;
	/** What it takes on its disk now. */
	allocatedBytes: number;
}

/** How a move ended. */
export interface Ended {
	/** `moved`: the machine is on its new file. */
	end: "moved" | "undone";
	/** What the owner has to know besides: why it went back, or that the machine does not run. */
	said: string | null;
	/** Where the file is that the machine does not use any more, when it is not on the list of old disks. */
	unlisted: string | null;
}

const pathOf = (at: { pool: VmPoolName; volume: string }) =>
	`${vmPoolDir(at.pool)}/${at.volume}`;

type Start = { ran: "yes" } | { ran: "no" | "not-tried"; why: string };

const conflict = (message: string) => new NeoError("CONFLICT", message);

/** Why what a disk's file says of itself keeps it where it is, or null. The format is the definition's, never guessed. */
export function headProblem(
	name: string,
	target: string,
	format: "qcow2" | "raw",
	head: Buffer,
): string | null {
	if (format === "raw") return null;
	const why = qcow2HeaderProblem(head, {
		maxVirtualBytes: Number.MAX_SAFE_INTEGER,
	});
	return why && `The disk ${target} of ${name} cannot be moved: ${why}`;
}

export class DiskMoves {
	readonly notes: DiskMoveNotes;
	private timer: ReturnType<typeof setInterval> | null = null;
	private settling = false;

	constructor(readonly deps: DiskMoveDeps) {
		this.notes = new DiskMoveNotes(deps.db, deps.clock);
	}

	get vm(): VmDriver {
		return vmOn(this.deps.driver, "local");
	}

	// ---- what may be moved ----

	/** Looks at the disk and refuses what must stay where it is; the same look before the job, in it, and before the switch. */
	async look(
		p: { name: string; target: string; uuid?: string; to: MachinePlace },
		opts: { mayRun: boolean },
	): Promise<Movable> {
		const { name, target } = p;
		const detail = await this.vm.get(name);
		if (!detail)
			throw new NeoError("NOT_FOUND", `The machine ${name} does not exist`);
		if (p.uuid && detail.id !== p.uuid)
			throw conflict(`${name} is a different machine now`);
		const facts = await this.vm.diskFacts(name, target);
		const disk = `The disk ${target} of ${name}`;
		const { path, format } = facts;
		if (facts.type !== "file" || !path)
			throw conflict(`${disk} is not a file, so neod cannot move it`);
		if (format !== "qcow2" && format !== "raw")
			throw conflict(
				`${disk} has the format ${format}, which neod cannot move`,
			);
		if (facts.readonly || facts.shareable)
			throw conflict(
				`${disk} is ${facts.readonly ? "read-only" : "shared with other machines"}, so neod does not move it`,
			);
		if (facts.sourceParts.length > 0)
			throw conflict(
				`${disk} has more settings in the machine's definition than its file (${facts.sourceParts.join(", ")}), which a move would lose, so neod does not move it`,
			);
		if (facts.others.length > 0)
			throw conflict(
				`${facts.others.join(", ")} uses the file of the disk ${target} too. A disk that two machines name cannot be moved`,
			);
		if (LAYER.test(path))
			throw conflict(
				`${name} still runs on a working copy of a backup or an update; neod merges it first. Try again in a few minutes`,
			);
		if (facts.snapshots > 0)
			throw conflict(
				`${name} has ${facts.snapshots === 1 ? "a snapshot" : `${facts.snapshots} snapshots`}, which belong to where the disk lies now. Delete ${facts.snapshots === 1 ? "it" : "them"} on the Snapshots tab first`,
			);
		if (facts.savedState)
			throw conflict(
				`${name} has a saved state (it was saved while it ran). Start it, shut it down normally once, and try again`,
			);
		if (detail.state !== "stopped" && detail.state !== "running")
			throw conflict(
				`${name} is ${detail.state}. Resume it or shut it down yourself, and try again`,
			);
		if (detail.state === "running" && !opts.mayRun)
			throw conflict(
				`${name} is running. Shut it down first, or let neod shut it down for this`,
			);
		const from = vmFileAt(path);
		if (from && from.pool === poolOfPlace(p.to))
			throw conflict(
				`${disk} is on ${this.deps.machines.places.nameOf(p.to)} already`,
			);
		const listed = detail.disks.find((d) => d.target === target);
		return {
			detail,
			facts: { ...facts, path, format },
			from,
			allocatedBytes: listed?.allocationBytes ?? 0,
		};
	}

	/** The header of the disk's file. One outside neod's folders is read by the helper, which finds the file itself. */
	async judge(
		at: Movable,
		target: string,
	): Promise<{ allocatedBytes: number }> {
		const { facts, from, detail } = at;
		let head: Buffer = Buffer.alloc(0);
		let { allocatedBytes } = at;
		if (from) {
			if (facts.format === "qcow2")
				head = await headOf(this.vm, from.pool, from.volume);
		} else {
			const seen = await this.deps.helper.call("machine.disk.look", {
				name: detail.name,
				uuid: detail.id,
				target,
			});
			if (seen.path !== facts.path || seen.format !== facts.format)
				throw conflict(`${detail.name} was changed just now. Try again`);
			head = Buffer.from(seen.head, "base64");
			allocatedBytes = seen.allocatedBytes;
		}
		const why = headProblem(detail.name, target, facts.format, head);
		if (why) throw conflict(why);
		return { allocatedBytes };
	}

	/**
	 * A name for the new file: the one it has when that is one of neod's own and free, else the next of the machine. It is no name of
	 * another disk of the machine either, so that all of them can lie in one place again.
	 */
	async freeName(
		detail: Pick<MachineDetail, "name" | "disks">,
		target: string,
		pool: VmPoolName,
		format: "qcow2" | "raw",
	): Promise<string> {
		const taken = new Set(
			(await this.vm.volumes(pool, { refresh: true })).map((v) => v.name),
		);
		for (const d of detail.disks)
			if (d.target !== target && d.volume) taken.add(d.volume);
		const own = MachineName.safeParse(detail.name).success
			? detail.name
			: detail.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") ||
				"machine";
		const names = (n: number) => `${own}-disk${n}.${format}`;
		// a machine can name a file that is not there now, and would take this one for it
		const free = async (name: string) =>
			!taken.has(name) &&
			(await this.vm.volumeHolders(pool, name)).length === 0;
		const now = detail.disks.find((d) => d.target === target)?.volume;
		if (now)
			for (let n = 0; n < 100; n++)
				if (names(n) === now && (await free(now))) return now;
		for (let n = 0; n < 1000; n++) if (await free(names(n))) return names(n);
		throw conflict(`There is no free name for the disk of ${detail.name}`);
	}

	// ---- the start ----

	/** Starts the job. Everything that can be refused is refused before it: nothing has changed then. */
	async move(
		input: MoveDiskInput,
	): Promise<{ jobId: string; from: MachinePlace | null }> {
		const { machines, jobs } = this.deps;
		const { name, target, to } = input;
		machines.assertNotBusy(name);
		if (machines.boxOf(name) !== "local")
			throw new NeoError(
				"INVALID",
				`${name} is on another box. neod moves disks between places on this server only`,
			);
		const at = await this.look(input, { mayRun: input.shutDown });
		if (this.notes.list().some((n) => n.uuid === at.detail.id))
			throw conflict(
				`An earlier move of a disk of ${name} is still being settled. Try again in a minute`,
			);
		// going back to the original of a machine that came from another box is decided by the files of its disks
		if (machines.originals.get(at.detail.id))
			throw conflict(
				`${name} was moved here from another box and its original is still kept. Delete the original first, then move the disk`,
			);
		const pool = await machines.places.ready(to);
		if (at.from) await machines.places.readyFor([at.from]);
		const { allocatedBytes } = await this.judge(at, target);
		const release = await machines.hold(name, "disk", "local");
		let unspace: () => void = () => {};
		try {
			unspace = await machines.guard.check({
				bytes: allocatedBytes,
				purpose: "disk",
				...poolNeed(pool),
			});
			const params: DiskMoveParams = {
				name,
				uuid: at.detail.id,
				target,
				to,
				toName: machines.places.nameOf(to),
				from: at.from ? placeOfPool(at.from.pool) : null,
				shutDown: input.shutDown,
				running: at.detail.state === "running",
				bytes: allocatedBytes,
			};
			const job = await jobs.start("machine.disk-move", params);
			holdUntilEnded(jobs, job.id, () => {
				unspace();
				release();
				void machines.refresh(name).catch(() => {});
			});
			return { jobId: job.id, from: params.from };
		} catch (error) {
			unspace();
			release();
			throw error;
		}
	}

	// ---- how it ends ----

	/**
	 * Ends a move by what libvirt says the machine's disk is now: "moved" when it is the new file, else "undone". A machine that was
	 * shut down for the move runs again either way. Throws when something could not be done or is not known yet; the note stays then.
	 *
	 * Before the machine was given the new file (`switched`), that file is an unfinished copy and goes. Afterwards nothing here removes
	 * it. A machine that does not start on it goes back to the old file only in the job itself (`own`), and only while the new file is
	 * as it was when it was compared: then nothing was written there. In every other case it stays on the new file, which may hold what
	 * it wrote last.
	 */
	async settle(
		found: DiskMoveNote,
		opts: { own?: boolean } = {},
	): Promise<Ended> {
		const name = await this.nameNow(found);
		let note = { ...found, name: name ?? found.name };
		let facts = name ? await this.factsOf(note) : null;
		if (note.done) return this.startsLater(note, facts);
		if (!note.switched || !note.to) return this.cutBefore(note, facts);
		const path = pathOf(note.to);
		if (facts?.running && facts.livePath === path && facts.path !== path) {
			// cut while it went back, and started on the new file in that moment: that is the one it writes to
			if (facts.path !== note.from.path) throw this.notKnown(note);
			await this.pointAt(note, path);
			facts = await this.factsOf(note);
		}
		const live = facts?.running ? facts.livePath : null;
		if (facts?.path !== path) {
			// it runs on the new file, whatever its definition says: that is no copy to put on a list
			if (live === path || live === "") throw this.notKnown(note);
			if (facts?.path === note.from.path && !(await this.unwritten(note)))
				return this.newerFile(note, facts);
			const start = await this.runsAgain(note, facts);
			const unlisted = await this.keepUnused(note);
			this.close(note, start);
			const said = !name
				? `${note.name} does not exist any more`
				: facts?.path === note.from.path
					? null
					: `${note.name} has another disk there now`;
			return { end: "undone", said, unlisted };
		}
		// started in the moment before the switch: it runs on the old file, and nothing was ever written to the new one
		if (live === note.from.path)
			return this.goBack(
				note,
				`${note.name} was started while its disk was switched, so it stays on its old disk`,
			);
		if (live !== null && live !== path) throw this.notKnown(note);
		let start: Start | null = null;
		let said: string | null = null;
		if (!facts.running && note.start) {
			start = await this.starts(note.name, note.to.pool);
			// it runs: when it is off later, that is its owner's doing
			if (start.ran === "yes") {
				note = { ...note, start: false };
				this.notes.put(note);
			}
			if (start.ran === "not-tried")
				said = `${note.name} is not started yet: ${start.why}. neod starts it when that is over`;
			else if (start.ran === "no") {
				if (opts.own && (await this.untouched(note)))
					return this.goBack(
						note,
						`${note.name} did not start on its new disk, so it went back to the old one (${start.why})`,
					);
				said = `${note.name} did not start (${start.why}). It stays on its new disk, which may hold what it wrote last`;
			}
		}
		const unlisted = await this.finished(note);
		if (said) this.say(note.name, "warn", said);
		this.close(note, start);
		return { end: "moved", said, unlisted };
	}

	/**
	 * The definition names the old file, but the new one was written to since the switch: the machine ran on it. Starting it now would go
	 * on from an older state, so that is left to the owner, who sees both.
	 */
	private async newerFile(
		note: DiskMoveNote,
		facts: DiskFacts,
	): Promise<Ended> {
		const unlisted = await this.keepUnused(
			note,
			`${note.name} may have written to it last, though its disk ${note.target} is on the old file`,
		);
		this.close(note, null);
		const now = facts.running
			? "runs on the old one"
			: "is on the old one and is not started";
		return {
			end: "undone",
			said: `The new file of the disk ${note.target} was written to after the switch, or is gone, and ${note.name} ${now}. Look at both files first`,
			unlisted,
		};
	}

	/** By its UUID: a machine may have another name by now. Null when it does not exist any more. */
	private async nameNow(note: DiskMoveNote): Promise<string | null> {
		const all = await this.vm.list();
		return all.find((m) => m.id === note.uuid)?.name ?? null;
	}

	private notKnown(note: DiskMoveNote): NeoError {
		return new NeoError(
			"UNAVAILABLE",
			`It is not certain yet which file ${note.name} runs on`,
		);
	}

	/** Everything is said and done. Only a start that could not be tried stays open. */
	private close(note: DiskMoveNote, start: Start | null): void {
		if (start?.ran === "not-tried") this.notes.put({ ...note, done: true });
		else this.notes.drop(note.jobId);
	}

	/** What is left of a move that is done: the machine is to run again. */
	private async startsLater(
		note: DiskMoveNote,
		facts: DiskFacts | null,
	): Promise<Ended> {
		const ended: Ended = { end: "undone", said: null, unlisted: null };
		if (this.goingOff(note, facts)) return ended;
		this.close(note, await this.runsAgain(note, facts));
		return ended;
	}

	/** It still runs, but it was asked to shut down: it may be about to go off, and is to run again then. Looked at once more later. */
	private goingOff(note: DiskMoveNote, facts: DiskFacts | null): boolean {
		return (
			!!facts?.running &&
			note.start &&
			!note.switched &&
			this.deps.clock() - note.since < GOING_OFF_MS
		);
	}

	/** Null when the machine has no such disk any more. */
	private factsOf(note: DiskMoveNote): Promise<DiskFacts | null> {
		return this.vm.diskFacts(note.name, note.target).catch((error) => {
			if (error instanceof NeoError && error.code === "NOT_FOUND") return null;
			throw error;
		});
	}

	/** The machine was not given the new file yet. */
	private async cutBefore(
		note: DiskMoveNote,
		facts: DiskFacts | null,
	): Promise<Ended> {
		const start = await this.runsAgain(note, facts);
		await this.removeCopy(note);
		if (this.goingOff(note, facts)) this.notes.put({ ...note, done: true });
		else this.close(note, start);
		return { end: "undone", said: null, unlisted: null };
	}

	/** Starts a machine that was shut down for the move, on the file it is on. Null when there is nothing to start. */
	private async runsAgain(
		note: DiskMoveNote,
		facts: DiskFacts | null,
	): Promise<Start | null> {
		if (!facts || facts.running || !note.start) return null;
		const start = await this.starts(
			note.name,
			vmFileAt(facts.path)?.pool ?? null,
		);
		// what comes after this can fail and be tried again: a machine that runs again is the owner's to turn off
		if (start.ran === "yes") this.notes.put({ ...note, start: false });
		if (start.ran === "no")
			this.say(
				note.name,
				"warn",
				`${note.name} did not start again after the move of its disk (${start.why})`,
			);
		return start;
	}

	/** Nothing was written to the new file since it was compared with the old one. What cannot be looked at is not known to be so. */
	private async untouched(note: DiskMoveNote): Promise<boolean> {
		const machine = await this.vm.get(note.name).catch(() => null);
		if (machine?.state !== "stopped") return false;
		return this.unwritten(note).catch(() => false);
	}

	/** The new file is as it was when it was compared. Throws when it cannot be looked at now. */
	private async unwritten(note: DiskMoveNote): Promise<boolean> {
		if (!note.to || note.picture === null) return false;
		const { pool, volume } = note.to;
		return (await volumePicture(this.vm, pool, volume)) === note.picture;
	}

	/** Back to the old file, where it is certain that nothing was written to the new one. That one is kept and shown all the same. */
	private async goBack(note: DiskMoveNote, why: string): Promise<Ended> {
		await this.pointAt(note, note.from.path);
		const facts = await this.factsOf(note);
		const wrote =
			facts?.running === false &&
			note.picture !== null &&
			!(await this.unwritten(note));
		if (
			note.to &&
			(wrote || (facts?.running && facts.livePath === pathOf(note.to)))
		) {
			// started on the new file in the moment before this: that is the one it wrote to
			await this.pointAt(note, pathOf(note.to));
			throw this.notKnown(note);
		}
		if (facts && facts.path !== note.from.path)
			throw new NeoError(
				"UNAVAILABLE",
				`${note.name} could not be put back on its old disk yet`,
			);
		const start = await this.runsAgain(note, facts);
		const unlisted = await this.keepUnused(note);
		this.close(note, start);
		const off =
			start && start.ran !== "yes"
				? `. It is off: it did not start there either (${start.why})`
				: "";
		return { end: "undone", said: `${why}${off}`, unlisted };
	}

	/** Gives the machine's disk another file and leaves the rest of its definition as it is. */
	async pointAt(
		note: Pick<DiskMoveNote, "name" | "target" | "from">,
		path: string,
	): Promise<void> {
		const xml = await this.vm.dumpXml(note.name);
		await this.vm.defineXml(
			editDomain(xml, (doc) =>
				doc.setDiskFile(note.target, path, note.from.format),
			),
			"replace",
		);
	}

	/** A disk that is not ready is no answer to whether the machine starts on it (`not-tried`). */
	private async starts(name: string, pool: VmPoolName | null): Promise<Start> {
		const words = (error: unknown) =>
			error instanceof Error ? error.message : "?";
		try {
			await this.deps.machines.places.readyFor([{ pool }]);
		} catch (error) {
			return { ran: "not-tried", why: words(error) };
		}
		try {
			await this.vm.power(name, "start");
			return { ran: "yes" };
		} catch (error) {
			this.deps.onError(`${name} did not start`, error);
			// an answer that was lost: the machine itself says whether it runs
			const now = await this.vm.get(name).catch(() => null);
			return now?.state === "running"
				? { ran: "yes" }
				: { ran: "no", why: words(error) };
		}
	}

	/** The old disk of neod goes on the list; one outside its folders is the owner's and is left alone. */
	private async finished(note: DiskMoveNote): Promise<string | null> {
		const { pool, volume } = note.from;
		const now = this.placeName(note.to?.pool ?? "neo-vms");
		const unlisted =
			pool && volume
				? await this.list(
						note,
						{ pool, volume },
						`the disk ${note.target} was moved to ${now}, and this is the file it was on before`,
					)
				: null;
		this.say(
			note.name,
			"info",
			`The disk ${note.target} is on ${now} now. ${pool ? "The old file is kept" : "The old file still lies where it was, outside neod's folders"}`,
		);
		return unlisted;
	}

	/** Shows the files of a move that did not end and that no machine uses: the new one, and the old one when the machine left that too. */
	private async keepUnused(
		note: DiskMoveNote,
		why = `a move of the disk ${note.target} did not end, and no machine uses this file`,
	): Promise<string | null> {
		const { pool, volume } = note.from;
		const files = [note.to, pool && volume ? { pool, volume } : null];
		const paths: string[] = [];
		for (const at of files) {
			if (!at) continue;
			const there = await this.vm.volumes(at.pool, { refresh: true });
			if (!there.some((v) => v.name === at.volume)) continue;
			if ((await this.vm.volumeHolders(at.pool, at.volume)).length > 0)
				continue;
			const path = await this.list(
				note,
				{ pool: at.pool, volume: at.volume },
				why,
			);
			if (path) paths.push(path);
		}
		return paths.join(" and ") || null;
	}

	/** Puts a file on the list of old disks; its path when there is no list, so that it can be said. */
	private async list(
		note: DiskMoveNote,
		at: { pool: VmPoolName; volume: string },
		why: string,
	): Promise<string | null> {
		if (await this.deps.recordOldDisks(note, [{ ...at, why }])) return null;
		const path = pathOf(at);
		this.say(
			note.name,
			"warn",
			`${path} is kept, and neod has no list to show it on: ${why}`,
		);
		return path;
	}

	/**
	 * Removes the copy a move did not finish. Never a file a machine names, never one the move did not make, and never one a machine was
	 * given, whatever it names by now.
	 */
	private async removeCopy(note: DiskMoveNote): Promise<void> {
		if (!note.to || note.switched) return;
		const { pool, volume, made } = note.to;
		const found = (await this.vm.volumes(pool, { refresh: true })).find(
			(v) => v.name === volume,
		);
		// cut between the note and the new file: a file that has something in it by now is not the move's
		if (!found || (!made && found.allocationBytes > 0)) return;
		if ((await this.vm.volumeHolders(pool, volume)).length > 0) return;
		await this.vm.deleteVolume(pool, volume);
	}

	private placeName(pool: VmPoolName): string {
		return this.deps.machines.places.nameOf(placeOfPool(pool) ?? "system");
	}

	private say(name: string, level: "info" | "warn", message: string): void {
		this.deps.machines.record(name, level, "neo", message);
	}

	// ---- after a restart ----

	start(): void {
		void this.recover();
		this.timer ??= setInterval(() => void this.recover(), RETRY_MS);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** Whether a move of a disk of this machine is not over, with or without its job. */
	unsettled(name: string): boolean {
		return this.notes.list().some((note) => note.name === name);
	}

	/** Settles every move whose job is not running any more. One that cannot be settled yet is tried again. */
	async recover(): Promise<void> {
		if (this.settling) return;
		this.settling = true;
		try {
			const running = new Set(
				this.deps.jobs.activeParams("machine.disk-move").map((j) => j.id),
			);
			for (const seen of this.notes.list()) {
				if (running.has(seen.jobId)) continue;
				let note = seen;
				let release: (() => void) | null = null;
				try {
					const name = (await this.nameNow(seen)) ?? seen.name;
					release = await this.deps.machines.hold(name, "disk", "local");
					// the wait for the machine can be long: what is written down now counts
					const now = this.notes.list().find((n) => n.jobId === seen.jobId);
					if (!now) continue;
					note = { ...now, name };
					const { end, said } = await this.settle(note);
					if (end === "undone" && !now.done)
						this.say(
							name,
							"warn",
							`The move of the disk ${note.target} was cut off. ${said ?? "The machine is on its old disk, as it was"}`,
						);
				} catch (error) {
					this.deps.onError(
						`the move of the disk ${note.target} of ${note.name} could not be settled yet`,
						error,
					);
				} finally {
					release?.();
				}
				await this.deps.machines.refresh(note.name).catch(() => {});
			}
		} finally {
			this.settling = false;
		}
	}
}

/** The name was taken in the moment before the copy: that file is somebody else's and is left alone. */
export class NameTaken extends NeoError {
	constructor() {
		super("CONFLICT", `${DISK_FILE_THERE}. Try again`);
	}
}
