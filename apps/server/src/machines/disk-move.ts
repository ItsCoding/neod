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
import type { JobService } from "../jobs/service.js";
import { holdUntilEnded } from "./create-claims.js";
import { type DiskMoveNote, DiskMoveNotes } from "./disk-move-notes.js";
import { poolNeed } from "./guard.js";
import { SHUTDOWN_WAIT_MS } from "./move-ops.js";
import type { MachineService } from "./service.js";

// Moving one disk of a machine to another place on this server, and bringing in one whose file neod does not keep. The job
// (jobs/kinds/machine-disk-move.ts) copies, compares and switches; what may be moved, and how a move that was cut off ends, is
// decided here. The one question that settles a cut at any point is which file libvirt's definition names: the new one (then the move
// is finished) or another (then the unfinished copy goes and the machine is as it was). The old file is never removed here.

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
	/** Puts a disk neod keeps on the list of old disks, where the owner sees it and removes it. */
	recordOldDisks: (
		machine: { name: string; uuid: string },
		disks: { pool: string; volume: string; why: string }[],
	) => Promise<void>;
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
		const now = detail.disks.find((d) => d.target === target)?.volume;
		if (now && !taken.has(now))
			for (let n = 0; n < 100; n++) if (names(n) === now) return now;
		for (let n = 0; n < 1000; n++) if (!taken.has(names(n))) return names(n);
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

	/** The machine is on the file the note names. */
	private isOn(facts: DiskFacts, note: DiskMoveNote): boolean {
		return (
			note.to !== null &&
			facts.path === `${vmPoolDir(note.to.pool)}/${note.to.volume}`
		);
	}

	/**
	 * Ends a move by what libvirt says the machine's disk is now: "moved" when it is the new file, else "undone" (the unfinished copy is
	 * removed). A machine that was shut down for the move runs again either way; one that does not start on the new file goes back to
	 * the old one. `startFailed`: it was tried already and did not start. Throws when something could not be done yet; the note stays then.
	 */
	async settle(
		note: DiskMoveNote,
		opts: { startFailed?: boolean } = {},
	): Promise<"moved" | "undone"> {
		const vm = this.vm;
		const { name, target } = note;
		const read = async (): Promise<DiskFacts | null> => {
			const machine = await vm.get(name);
			if (machine?.id !== note.uuid) return null;
			return vm.diskFacts(name, target).catch((error) => {
				if (error instanceof NeoError && error.code === "NOT_FOUND")
					return null;
				throw error;
			});
		};
		let facts = await read();
		if (facts && this.isOn(facts, note)) {
			const ok =
				facts.running ||
				(!opts.startFailed &&
					(!note.start || (await this.starts(name, note.to?.pool ?? null))));
			if (ok) {
				await this.finished(note);
				return "moved";
			}
			// it did not start on the new file, so nothing was written there: back to the old one, which nothing has touched
			await this.pointAt(note, note.from.path);
			facts = await read();
			if (facts && this.isOn(facts, note))
				throw new NeoError(
					"UNAVAILABLE",
					`${name} could not be put back on its old disk yet`,
				);
		}
		if (facts && !facts.running && note.start) {
			if (await this.starts(name, note.from.pool)) {
				note = { ...note, start: false };
				this.notes.put(note);
			} else
				this.say(
					name,
					"warn",
					`${name} did not start again after the move of its disk was undone`,
				);
		}
		await this.removeCopy(note);
		// It still runs, but it was asked to shut down: it may be about to go off, and is to run again then. Looked at once more later.
		if (
			facts?.running &&
			note.start &&
			this.deps.clock() - note.since < GOING_OFF_MS
		)
			this.notes.put({ ...note, to: null });
		else this.notes.drop(note.jobId);
		return "undone";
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

	private async starts(
		name: string,
		pool: VmPoolName | null,
	): Promise<boolean> {
		try {
			await this.deps.machines.places.readyFor([{ pool }]);
			await this.vm.power(name, "start");
			return true;
		} catch (error) {
			this.deps.onError(`${name} did not start`, error);
			// an answer that was lost: the machine itself says whether it runs
			return (await this.vm.get(name).catch(() => null))?.state === "running";
		}
	}

	/** The old disk of neod goes on the list; one outside its folders is the owner's and is only named. */
	private async finished(note: DiskMoveNote): Promise<void> {
		const { pool, volume, path } = note.from;
		if (pool && volume)
			await this.deps.recordOldDisks(note, [
				{
					pool,
					volume,
					why: `the disk ${note.target} was moved to ${this.placeName(note.to?.pool ?? "neo-vms")}; this is the file it was on before`,
				},
			]);
		this.say(
			note.name,
			"info",
			`The disk ${note.target} is on ${this.placeName(note.to?.pool ?? "neo-vms")} now${pool ? "" : `. The old file still lies at ${path}`}`,
		);
		this.notes.drop(note.jobId);
	}

	/** Removes the copy a move did not finish. Never a file a machine names, and never one the move did not make. */
	private async removeCopy(note: DiskMoveNote): Promise<void> {
		if (!note.to) return;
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

	/** Settles every move whose job is not running any more. One that cannot be settled yet is tried again. */
	async recover(): Promise<void> {
		if (this.settling) return;
		this.settling = true;
		try {
			const running = new Set(
				this.deps.jobs.activeParams("machine.disk-move").map((j) => j.id),
			);
			for (const note of this.notes.list()) {
				if (running.has(note.jobId)) continue;
				let release: (() => void) | null = null;
				try {
					release = await this.deps.machines.hold(note.name, "disk", "local");
					const end = await this.settle(note);
					if (end === "undone")
						this.say(
							note.name,
							"warn",
							`The move of the disk ${note.target} was cut off. The machine is on its old disk, as it was`,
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
