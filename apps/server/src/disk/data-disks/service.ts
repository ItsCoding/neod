import { randomBytes } from "node:crypto";
import type { HelperClient } from "@neo/host";
import {
	DATA_DISK_FOLDER,
	DATA_DISK_FS,
	DATA_DISK_MARKER,
	DATA_SLOTS,
	type DataDiskAttachInput,
	DataDiskAttachResult,
	type DataDiskEjectArgs,
	type DataDiskFits,
	DataDiskFs,
	type DataDiskKeyInput,
	type DataDiskList,
	DataDiskName,
	DataDiskPeekResult,
	type DataDiskRenameInput,
	DataDiskRestoreResult,
	type DataDiskSlotStatus,
	type DataDiskState,
	DataDiskStatus,
	DataDiskUnlockResult,
	type DataDiskUser,
	type DataDiskUses,
	type DataDiskView,
	type DataSlot,
	DRIVE_CHANGED_MESSAGE,
	type Drive,
	DriveEjectResult,
	dataDiskByHand,
	dataDiskPath,
	driveLayoutDigest,
	isBlankDrive,
	type MountName,
	NeoError,
} from "@neo/shared";
import type { DiskFence } from "../../files/protocol.js";
import type { JobService } from "../../jobs/service.js";
import { UNSEEN_MACHINES } from "../../machines/places.js";
import { listDrives } from "../drives.js";
import { DiskAttachParams } from "./attach-job.js";
import { keepHeader, NO_COPIES } from "./header-copy.js";
import type { DataDiskRow, DataDiskStore } from "./store.js";

// The data disks of this server. The helper does everything that needs root and reads the drives again itself; this side
// keeps which disk has which place and name, says how each one is now, and holds neod's own work to the rules: one disk is
// set up at a time, none while neod is updated, and nothing is taken out of use while something uses it.

/** Something of neod that keeps things on a data disk. */
export interface DiskUse {
	/** The names of what uses the disk at `slot` now, as the owner knows them. */
	usedBy(slot: DataSlot): Promise<string[]>;
	/** What does not use the disk now and still needs it: a machine or an app that is off with files there. */
	keptOn?(slot: DataSlot): Promise<string[]>;
}

/** The same as the data disks know it. */
export interface DiskUser extends DiskUse {
	/** What it is, for the line on the disk's card. */
	readonly kind: DataDiskUser["kind"];
	/** Old copies that lie there and that nothing uses: they are named before the disk is forgotten, for one may be the last. */
	copiesOn?(slot: DataSlot): Promise<string[]>;
	/** The disk at `slot` left, or is about to be taken out of use: what still has it open closes it. */
	letGo?(slot: DataSlot): Promise<void>;
	/** The places it has something of this disk at that is not in the database (`DataDiskStore.placesOf`). */
	names?(diskId: string): DataSlot[];
}

/** Whether the id of a drive is its own for good: not made of the kernel's name, and no other drive answers to it. */
const lasting = (drive: Drive, drives: Drive[]): boolean =>
	(drive.id.startsWith("wwn-") || drive.serial !== null) &&
	!drives.some(
		(d) =>
			d.id !== drive.id &&
			((drive.serial !== null && d.serial === drive.serial) ||
				d.id.startsWith(`${drive.id}-`) ||
				drive.id.startsWith(`${d.id}-`)),
	);

/** What `neo disks repair` did with one disk. */
export interface RepairAnswer {
	slot: DataSlot;
	name: string;
	done: boolean;
	connected: boolean;
	/** neod had no record of this disk and has one again. */
	takenBack?: boolean;
}

/** Not mounted: it has to be connected before it can be told. Mounted: it is that file system with its own marker. */
const mayTakeBack = (at: DataDiskSlotStatus): boolean =>
	!at.mounted || (at.ours && at.markerFits && at.markerDiskId !== null);

/** A disk as the last look found it. */
export interface DiskNow {
	slot: DataSlot;
	name: string;
	state: DataDiskState;
	removable: boolean;
	/** Something of neod keeps things on it, as far as asked: asked while the disk is not ready. */
	used: boolean;
	/** It is encrypted and nobody has said yet that its recovery key is written down. */
	keyOpen: boolean;
	/** Since when it has been ready without a break, as far as neod looked; null while it is not. */
	readyAt: number | null;
}

/**
 * What helps with a disk that had errors: it is still mounted, so only a new mount does, and asking the system to connect it (`retry`)
 * finds it connected and changes nothing.
 */
export const ERRORS_TODO =
	"Restart the server. When nothing uses the disk, you can stop using it and use it again instead. If that does not help, copy what can still be read off it in the terminal and look at its Health details: the drive may be broken";

/** What somebody is told who wants to use a disk that is not ready. */
export function unusable(
	name: string,
	slot: DataSlot,
	state: DataDiskState,
): string {
	if (state === "unreadable") return dataDiskByHand(slot);
	const why: Partial<Record<DataDiskState, string>> = {
		"read-only": `The disk ${name} can only be read now`,
		wrong: `Something else is at the place of the disk ${name}`,
		errors: `The disk ${name} had errors and neod cannot read it now. ${ERRORS_TODO}`,
		preparing: `The disk ${name} is being set up`,
		"not-finished": `The disk ${name} was not set up to the end`,
		"not-set-up": `The disk ${name} is not set up in this system (sudo neo disks repair)`,
	};
	return why[state] ?? `The disk ${name} is not connected`;
}

export const DISK_WORK_MESSAGE =
	"A disk is being set up or formatted. Wait until that is done.";

const NO_DISK = "There is no disk there";
const UNFINISHED = "neod has not finished setting up this disk";
/** How often the state of the disks is read. */
const LOOK_MS = 30_000;
/** How long what has a disk open may take to close it. */
const CLOSE_MS = 30_000;

export interface DataDisksDeps {
	store: DataDiskStore;
	helper: HelperClient;
	jobs: Pick<JobService, "start" | "activeParams">;
	clock: () => number;
	log: (line: string) => void;
	onError: (what: string, error: unknown) => void;
	/** Why no drive may be set up or formatted now (neod is being updated, a hardware check runs), or null. */
	blocked?: () => string | null;
	/** The share that gets a copy of the header of an encrypted disk, or null. */
	headerShare: () => MountName | null;
	/** Default `CLOSE_MS`. */
	closeMs?: number;
}

export class DataDisks {
	private readonly users = new Set<DiskUser>();
	private held = 0;
	/** The places a stop or an eject runs for, and when each was last taken out of use (a count, not a time). */
	private readonly stopping = new Set<DataSlot>();
	private readonly stoppedAt = new Map<DataSlot, number>();
	private stops = 0;
	private timer: ReturnType<typeof setInterval> | null = null;
	/** Each disk as the last look found it. */
	private readonly found = new Map<DataSlot, DiskNow>();
	/** The state somebody was told last: `found` is the loop's own, which goes by what changed between two of its looks. */
	private readonly latest = new Map<DataSlot, DataDiskState>();
	/** The places the system had a unit for at the last look, also of disks neod has no record of. */
	private units: readonly DataSlot[] = [];
	/** The places the helper is asked to connect now, with how often. */
	private readonly connecting = new Map<DataSlot, number>();
	/** A look of the loop is under way: one that connects a disk can take long. */
	private looking = false;

	constructor(private readonly deps: DataDisksDeps) {}

	// ---- what runs on its own ----

	start(): void {
		void this.check().catch((error) =>
			this.deps.onError("the data disks could not be read", error),
		);
		this.timer ??= setInterval(() => {
			void this.refresh().catch((error) =>
				this.deps.onError("the data disks could not be read", error),
			);
		}, LOOK_MS);
		this.timer.unref?.();
	}

	stopLooking(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	/** Compares what the system connects with what neod remembers, and says the differences. Nothing is changed. */
	async check(): Promise<void> {
		const before = this.stops;
		const { slots, unreadable } = await this.status();
		const rows = this.deps.store.list();
		for (const slot of unreadable)
			this.deps.log(`data disks: the unit at ${slot} cannot be read`);
		const known = new Set<DataSlot>([
			...rows.map((r) => r.slot),
			...this.preparing().map((p) => p.slot),
		]);
		for (const { slot } of slots)
			if (!known.has(slot))
				this.deps.log(`data disks: neod has no record of the disk at ${slot}`);
		for (const row of rows)
			if (unreadable.includes(row.slot)) continue;
			else if (!row.finished)
				this.deps.log(`data disks: a set up was not finished (${row.slot})`);
			else {
				const at = slots.find((s) => s.slot === row.slot);
				if (!at)
					this.deps.log(
						`data disks: ${row.slot} is not set up in this system (sudo neo disks repair)`,
					);
				else if (at.uuid !== row.fsUuid)
					this.deps.log(
						`data disks: what is set up at ${row.slot} is not the disk neod knows there`,
					);
			}
		this.seen(rows, slots, before);
		await this.refresh();
	}

	/** One pass of the loop: what is there, and a disk that is there and not connected is connected. */
	async refresh(): Promise<void> {
		const rows = this.deps.store.list();
		if (rows.length === 0 || this.looking) return;
		this.looking = true;
		try {
			const before = this.stops;
			let status = await this.status();
			// a disk that left cannot be connected again while something still has it open
			for (const row of rows) {
				const state = this.stateOf(
					row,
					status.slots.find((s) => s.slot === row.slot),
					status.unreadable.includes(row.slot),
				);
				if (state !== "ready" && state !== "read-only") {
					// said before anybody closes it, so that nobody opens it again meanwhile
					this.latest.set(row.slot, state);
					await this.closedBy(row.slot);
				}
			}
			if (await this.reconnect(rows, status, before))
				status = await this.status();
			this.seen(rows, status.slots, before);
			for (const row of rows)
				if (this.note(row, status).state !== "ready")
					await this.noteUsed(row.slot);
		} finally {
			this.looking = false;
		}
	}

	/**
	 * Asks the helper to connect the disks that came back, and to clear away the mount of one that left while it was
	 * connected. A disk that does not connect is asked for again only after it was away. True when something was asked.
	 */
	private async reconnect(
		rows: DataDiskRow[],
		status: DataDiskStatus,
		before: number,
	): Promise<boolean> {
		let asked = false;
		for (const row of rows) {
			const { slot } = row;
			if (!row.finished || row.ejected || this.stopping.has(slot)) continue;
			if ((this.stoppedAt.get(slot) ?? 0) > before) continue;
			const at = status.slots.find((s) => s.slot === slot);
			if (!at || at.uuid !== row.fsUuid) continue;
			const state = this.stateOf(row, at, false);
			const came =
				state === "failed" && this.found.get(slot)?.state !== "failed";
			if (!came && !(state === "missing" && at.mounted)) continue;
			asked = true;
			await this.connect(slot).catch(() => {
				if (came) this.deps.log(`data disks: ${slot} did not connect`);
			});
		}
		return asked;
	}

	private async connect(slot: DataSlot): Promise<void> {
		this.connecting.set(slot, (this.connecting.get(slot) ?? 0) + 1);
		try {
			await this.deps.helper.call("datadisk.start", { slot });
		} finally {
			this.connecting.set(slot, (this.connecting.get(slot) ?? 1) - 1);
		}
	}

	/**
	 * Has everything of neod close what it has open on the disk of a place, and waits for that only so long. One that cannot does not
	 * stop the others. False: one of them may still have the disk open.
	 */
	private async closedBy(slot: DataSlot): Promise<boolean> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new Error("it did not close in time")),
				this.deps.closeMs ?? CLOSE_MS,
			);
		});
		late.catch(() => {});
		try {
			const closed = await Promise.all(
				[...this.users].map((user) =>
					Promise.race([user.letGo?.(slot), late]).then(
						() => true,
						(error) => {
							this.deps.onError(`the disk at ${slot} is still open`, error);
							return false;
						},
					),
				),
			);
			return closed.every(Boolean);
		} finally {
			clearTimeout(timer);
		}
	}

	private async noteUsed(slot: DataSlot): Promise<void> {
		const used = (await this.usersOf(slot)).length > 0;
		const now = this.found.get(slot);
		if (now) this.found.set(slot, { ...now, used });
	}

	/** What keeps things on each disk, also what is off now. */
	async uses(): Promise<DataDiskUses> {
		return Promise.all(
			this.deps.store.list().map(async ({ slot }) => {
				const users = await Promise.all(
					[...this.users].map(async (u): Promise<DataDiskUser[]> => {
						const now = await u.usedBy(slot);
						const kept = (await u.keptOn?.(slot)) ?? [];
						return [...new Set([...now, ...kept])].map((name) => ({
							kind: u.kind,
							name,
							now: now.includes(name),
						}));
					}),
				);
				return { slot, users: users.flat() };
			}),
		);
	}

	private async usersOf(slot: DataSlot): Promise<string[]> {
		return (
			await Promise.all([...this.users].map((u) => u.usedBy(slot)))
		).flat();
	}

	/** Keeps how a disk is now, for what does not ask: items, messages, what waits for it. */
	private note(row: DataDiskRow, status: DataDiskStatus): DiskNow {
		const state = this.stopping.has(row.slot)
			? "stopped"
			: this.stateOf(
					row,
					status.slots.find((s) => s.slot === row.slot),
					status.unreadable.includes(row.slot),
				);
		const now: DiskNow = {
			slot: row.slot,
			name: row.name,
			state,
			removable: row.removable,
			used: this.found.get(row.slot)?.used ?? false,
			keyOpen: this.keyOpen(row),
			readyAt:
				state === "ready"
					? (this.found.get(row.slot)?.readyAt ?? this.deps.clock())
					: null,
		};
		this.found.set(row.slot, now);
		this.latest.set(row.slot, state);
		return now;
	}

	private keyOpen(row: DataDiskRow): boolean {
		return (
			row.finished &&
			row.encrypted &&
			this.deps.store.keyWrittenAt(row) === null
		);
	}

	/** The disks as the last look found them; whether a recovery key is still to be written down is as of now. */
	seenNow(): DiskNow[] {
		return [...this.found.values()]
			.flatMap((d) => {
				const row = this.deps.store.get(d.slot);
				return row ? [{ ...d, keyOpen: this.keyOpen(row) }] : [];
			})
			.sort((a, b) => a.slot.localeCompare(b.slot));
	}

	/** What neod knows of the disk of a place without asking anybody; null when it has none there. */
	about(slot: DataSlot): {
		diskId: string;
		name: string;
		encrypted: boolean;
		state: DataDiskState | null;
		readyAt: number | null;
		/** When it got its place; 0 for one neod took back into its list, which was there before. */
		setUpAt: number;
	} | null {
		const row = this.deps.store.get(slot);
		if (!row?.finished) return null;
		return {
			diskId: row.diskId,
			name: row.name,
			encrypted: row.encrypted,
			state: this.stopping.has(slot)
				? "stopped"
				: (this.latest.get(slot) ?? null),
			readyAt: this.found.get(slot)?.readyAt ?? null,
			setUpAt: row.createdAt,
		};
	}

	/** How the disk of a place is now; null when neod has none there. */
	async lookAt(slot: DataSlot): Promise<DiskNow | null> {
		const row = this.deps.store.get(slot);
		if (!row) return null;
		return this.note(row, await this.status());
	}

	/** Notes what a look found. A look says nothing about a disk that was stopped or ejected since it was asked for. */
	private seen(
		rows: DataDiskRow[],
		slots: DataDiskSlotStatus[],
		before: number,
	): void {
		const now = this.deps.clock();
		for (const row of rows) {
			if (!row.finished || this.stopping.has(row.slot)) continue;
			if ((this.stoppedAt.get(row.slot) ?? 0) > before) continue;
			const at = slots.find((s) => s.slot === row.slot);
			if (!at?.mounted || !at.ours || at.uuid !== row.fsUuid) continue;
			this.deps.store.update(row.slot, {
				ejected: false,
				lastMountedAt: now,
				...(at.driveId ? { driveId: at.driveId } : {}),
			});
		}
	}

	// ---- what is there ----

	private async status(): Promise<DataDiskStatus> {
		const answer = DataDiskStatus.safeParse(
			await this.deps.helper.call("datadisk.status", {}),
		);
		if (!answer.success)
			throw new NeoError("UNAVAILABLE", "The helper gave no readable answer");
		this.units = [
			...answer.data.slots.map((s) => s.slot),
			...answer.data.unreadable,
		];
		return answer.data;
	}

	/**
	 * The places of data disks for the file browser: what neod keeps there for itself, and why a disk cannot be opened now, by
	 * the last look. None on a system without a data disk.
	 */
	fences(): DiskFence[] {
		const rows = this.deps.store.list();
		if (rows.length === 0 && this.units.length === 0) return [];
		return DATA_SLOTS.map((slot) => {
			const path = dataDiskPath(slot);
			const row = rows.find((r) => r.slot === slot);
			const state = this.latest.get(slot);
			return {
				path,
				own: [`${path}/${DATA_DISK_FOLDER}`, `${path}/${DATA_DISK_MARKER}`],
				away: !row
					? "neod has no data disk there"
					: state === "ready" || state === "read-only"
						? null
						: state === undefined
							? `neod has not looked at the disk ${row.name} yet`
							: unusable(row.name, slot, state),
			};
		});
	}

	private preparing(): (DiskAttachParams & { jobId: string })[] {
		return this.deps.jobs.activeParams("disk.attach").flatMap((job) => {
			const params = DiskAttachParams.safeParse(job.params);
			return params.success ? [{ ...params.data, jobId: job.id }] : [];
		});
	}

	private stateOf(
		row: DataDiskRow,
		at: DataDiskSlotStatus | undefined,
		unreadable: boolean,
	): DataDiskState {
		if (unreadable && !this.preparing().some((p) => p.slot === row.slot))
			return "unreadable";
		if (!row.finished)
			return this.preparing().some((p) => p.slot === row.slot)
				? "preparing"
				: "not-finished";
		if (!at) return "not-set-up";
		if (at.uuid !== row.fsUuid) return "wrong";
		if (at.mounted && at.present) {
			if (!at.ours) return "wrong";
			if (at.markerDiskId !== row.diskId)
				return at.markerDiskId === null && at.markerUnread ? "errors" : "wrong";
			return at.readOnly ? "read-only" : "ready";
		}
		// also when neod's own note of it is lost: the system does not connect a disk that was stopped
		if (row.ejected || !at.comesBack) return "stopped";
		return at.present ? "failed" : "missing";
	}

	private viewOf(
		row: DataDiskRow,
		at: DataDiskSlotStatus | undefined,
		unreadable: boolean,
	): DataDiskView {
		const state = this.stateOf(row, at, unreadable);
		const fsType = DataDiskFs.safeParse(row.fsType);
		const connected = state === "ready" || state === "read-only";
		const under = this.preparing().find((p) => p.slot === row.slot);
		return {
			slot: row.slot,
			diskId: row.diskId,
			name: under?.name ?? row.name,
			path: dataDiskPath(row.slot),
			state,
			fsType: fsType.success ? fsType.data : null,
			encrypted: row.encrypted,
			locked: at?.locked === true && at.uuid === row.fsUuid,
			headerCopies: row.encrypted
				? {
						here: row.headerHere,
						// one on a share the backups have left does not count
						share:
							row.headerShare !== null &&
							row.headerShare === this.deps.headerShare(),
					}
				: null,
			recoveryKey:
				row.encrypted && row.finished
					? { confirmedAt: this.deps.store.keyWrittenAt(row) }
					: null,
			jobId: under?.jobId ?? null,
			connecting:
				state !== "ready" &&
				at?.present === true &&
				at.uuid === row.fsUuid &&
				(at.unit === "activating" || (this.connecting.get(row.slot) ?? 0) > 0),
			removable: row.removable,
			comesBack: at?.comesBack ?? false,
			driveId: !row.finished
				? unreadable
					? null
					: row.driveId
				: at?.present && at.uuid === row.fsUuid
					? at.driveId
					: null,
			totalBytes: connected ? (at?.totalBytes ?? null) : null,
			freeBytes: connected ? (at?.freeBytes ?? null) : null,
			lastMountedAt: row.lastMountedAt,
		};
	}

	async list(): Promise<DataDiskList> {
		const { slots, unreadable } = await this.status();
		const disks = this.deps.store.list().map((row) => {
			const view = this.viewOf(
				row,
				slots.find((s) => s.slot === row.slot),
				unreadable.includes(row.slot),
			);
			this.latest.set(row.slot, view.state);
			return view;
		});
		const known = new Set(disks.map((d) => d.slot));
		return {
			disks,
			leftovers: slots
				.filter((s) => !known.has(s.slot))
				.map((s) => ({ slot: s.slot, takeBack: s.present && mayTakeBack(s) })),
			unreadable: unreadable.filter((slot) => !known.has(slot)),
		};
	}

	/** Where the disk of a place is mounted, when neod has one there. It says nothing about whether it is connected. */
	pathOf(slot: DataSlot): string | null {
		return this.deps.store.get(slot)?.finished ? dataDiskPath(slot) : null;
	}

	/** The path of a disk that is connected, is the one neod knows and takes writes; a disk that can be connected is. */
	async ensureMounted(slot: DataSlot): Promise<string> {
		const row = this.row(slot);
		const look = async () => {
			const { slots, unreadable } = await this.status();
			return this.stateOf(
				row,
				slots.find((s) => s.slot === slot),
				unreadable.includes(slot),
			);
		};
		let found = await look();
		if (found === "failed") {
			await this.connect(slot);
			found = await look();
		}
		// a disk on its way out takes nothing new, even while it is still mounted
		const state = this.stopping.has(slot) ? "stopped" : found;
		if (state !== "ready")
			throw new NeoError("UNAVAILABLE", unusable(row.name, slot, state));
		return dataDiskPath(slot);
	}

	registerUser(use: DiskUser): () => void {
		this.users.add(use);
		return () => void this.users.delete(use);
	}

	// ---- work that must not meet an update ----

	busy(): string | null {
		return this.held > 0 || this.preparing().length > 0
			? DISK_WORK_MESSAGE
			: null;
	}

	/** Runs a drive operation that neod must not be updated or restarted under (format, partition). */
	async hold<T>(work: () => Promise<T>): Promise<T> {
		// Asked and counted with nothing in between, so an update cannot start in the gap.
		const blocked = this.refusal();
		if (blocked) throw new NeoError("CONFLICT", blocked);
		this.held += 1;
		try {
			return await work();
		} finally {
			this.held -= 1;
		}
	}

	/** Why no drive may be set up, formatted or partitioned now, or null. */
	refusal(): string | null {
		return this.deps.blocked?.() ?? null;
	}

	// ---- what the owner does ----

	private row(slot: DataSlot): DataDiskRow {
		const row = this.deps.store.get(slot);
		if (!row) throw new NeoError("NOT_FOUND", NO_DISK);
		return row;
	}

	/**
	 * The row of an earlier set up of this drive that was not finished: a new one carries it on, with its place and its id.
	 * The drive is told by its id only where the id is its own for good (`lasting`), else by the file system on it.
	 */
	private earlierOn(drive: Drive, drives: Drive[]): DataDiskRow | null {
		const running = new Set(this.preparing().map((p) => p.slot));
		const sure = lasting(drive, drives);
		return (
			this.deps.store
				.list()
				.find(
					(r) =>
						!r.finished &&
						!running.has(r.slot) &&
						((sure && r.driveId === drive.id) ||
							drive.partitions.some((p) => p.uuid === r.fsUuid && p.uuid)),
				) ?? null
		);
	}

	/** The disk on the list with this id: a copy of a disk has the marker of the one it was made from. */
	private withId(
		diskId: string | null | undefined,
		but?: DataSlot,
	): DataDiskRow | undefined {
		return this.deps.store
			.list()
			.find((r) => r.diskId === diskId && r.slot !== but);
	}

	/** Where neod still has something of a disk: it may have been forgotten since. The place it had comes first. */
	private placesOf(diskId: string): DataSlot[] {
		return [
			...this.deps.store.placesOf(diskId),
			...[...this.users].flatMap((u) => u.names?.(diskId) ?? []),
		];
	}

	/**
	 * Whether this is a disk that neod does not have on its list and that apps or Drop still wait for: then it keeps its id. Only by a marker
	 * that was written for the file system it is on, for one that came with copied files names the disk they are from. `but`: the place
	 * of an earlier try to set up this very disk. Refused while a copy of it has its id: the marker is all that tells it from others.
	 */
	private knownBy(
		marker: { diskId: string; fsUuid: string } | null,
		uuid: string | null,
		but?: DataSlot,
	): { diskId: string; former: DataSlot[] } | null {
		if (!marker || marker.fsUuid !== uuid) return null;
		const { diskId } = marker;
		const former = this.placesOf(diskId);
		if (former.length === 0) return null;
		const twin = this.withId(diskId, but);
		if (twin)
			throw new NeoError(
				"CONFLICT",
				`This disk and ${twin.name} have the same mark of neod: one is a copy of the other. To use this one, take ${twin.name} off the list first (sudo neo disks forget ${twin.slot}). To have both, connect the right one first, then delete the file .neod-disk on the other and set that up too.`,
			);
		return { diskId, former };
	}

	/** The places that cannot be given to a disk now; `but`: the one it has already. */
	private takenPlaces(at: DataDiskStatus, but?: DataSlot): Set<DataSlot> {
		return new Set(
			[
				...at.unreadable,
				...at.slots.map((s) => s.slot),
				...this.deps.store.list().map((r) => r.slot),
			].filter((s) => s !== but),
		);
	}

	private freeName(name: string, but: readonly DataDiskRow[] = []): void {
		const wanted = name.toLocaleLowerCase();
		const taken = this.deps.store
			.list()
			.filter((r) => !but.some((b) => b.slot === r.slot))
			.some((r) => r.name.toLocaleLowerCase() === wanted);
		if (taken) throw new NeoError("CONFLICT", "Another disk has that name");
	}

	/** Why a disk cannot be set up now; asked before a password is used and again right before the job starts. */
	private requireIdle(): void {
		const blocked = this.refusal();
		if (blocked) throw new NeoError("CONFLICT", blocked);
		if (this.preparing().length > 0)
			throw new NeoError(
				"CONFLICT",
				"Another disk is being set up. Wait until that is done.",
			);
	}

	/** What can be refused before the password is asked. */
	async precheck(input: DataDiskAttachInput): Promise<void> {
		this.requireIdle();
		const { drives } = await listDrives(this.deps.helper);
		const drive = drives.find((d) => d.id === input.driveId);
		const earlier = drive ? this.earlierOn(drive, drives) : null;
		this.freeName(input.name, earlier ? [earlier] : []);
	}

	async attach(
		input: DataDiskAttachInput,
	): Promise<{ jobId: string; slot: DataSlot }> {
		this.requireIdle();
		const { drives } = await listDrives(this.deps.helper);
		const drive = drives.find((d) => d.id === input.driveId);
		if (!drive)
			throw new NeoError(
				"NOT_FOUND",
				"That drive is not there any more. Look at the list again.",
			);
		if (driveLayoutDigest(drive) !== input.expect)
			throw new NeoError("CONFLICT", DRIVE_CHANGED_MESSAGE);
		const holdsFiles = !isBlankDrive(drive);
		const earlier = this.earlierOn(drive, drives);
		this.freeName(input.name, earlier ? [earlier] : []);
		let partition: string | null = null;
		let uuid: string | null = null;
		if (input.mode === "keep") {
			const found = drive.partitions.find((p) => p.path === input.partition);
			if (!found)
				throw new NeoError("INVALID", "That partition is not on that drive");
			if (!DATA_DISK_FS.some((fs) => fs === found.fsType))
				throw new NeoError(
					"INVALID",
					"neod can keep disks that were made for Linux",
				);
			if (!found.uuid)
				throw new NeoError(
					"INVALID",
					"neod cannot tell this disk from others, so it cannot keep it",
				);
			const known = this.deps.store
				.list()
				.find((r) => r.fsUuid === found.uuid && r.slot !== earlier?.slot);
			if (known)
				throw new NeoError(
					"CONFLICT",
					`neod remembers this disk already, as ${known.name}`,
				);
			partition = found.path;
			uuid = found.uuid;
		}
		const status = await this.status();
		const { slots, unreadable } = status;
		// a unit at its place that cannot be read or names another file system is not of that set up: the row and the unit stay
		const unit = slots.find((s) => s.slot === earlier?.slot);
		const reused =
			earlier &&
			!unreadable.includes(earlier.slot) &&
			(!unit || unit.uuid === earlier.fsUuid)
				? earlier
				: null;
		this.freeName(input.name, reused ? [reused] : []);
		// What is on the disk is read now, not taken from the page. Where an earlier try left its unit, the disk is held by that: the job
		// looks at it once the unit is gone.
		const look =
			input.mode === "keep" && !(reused && unit)
				? DataDiskPeekResult.parse(
						await this.deps.helper.call("datadisk.peek", {
							driveId: input.driveId,
							expect: input.expect,
							partition,
						}),
					)
				: null;
		// Nothing is awaited from here to the job's row, so two requests cannot both pass.
		this.requireIdle();
		this.freeName(input.name, reused ? [reused] : []);
		const row = reused && this.deps.store.get(reused.slot);
		if (reused && (row?.finished !== false || row.diskId !== reused.diskId))
			throw new NeoError(
				"CONFLICT",
				"That changed meanwhile. Look at the list again.",
			);
		// A disk that was forgotten and that apps or Drop still wait for is the same one when it is back: it keeps its id, and gets its
		// place when that is free. The place on its marker is not asked: anybody can have written that.
		const marker = look?.marker ?? null;
		const ofRow = reused?.fsUuid && {
			diskId: reused.diskId,
			fsUuid: reused.fsUuid,
		};
		const known = this.knownBy(
			// no marker: the earlier try may have been cut off while it was written
			marker ?? (look && !look.cannotKeep && ofRow ? ofRow : null),
			uuid,
			reused?.slot,
		);
		const ofThatTry =
			input.mode === "keep" &&
			(look === null ||
				look.cannotKeep !== null ||
				(marker?.diskId === reused?.diskId && marker?.fsUuid === uuid));
		const taken = this.takenPlaces(status, reused?.slot);
		const slot =
			reused?.slot ??
			[...(known?.former ?? []), ...DATA_SLOTS].find((s) => !taken.has(s));
		if (!slot) throw new NeoError("CONFLICT", "All places for disks are taken");
		const params: DiskAttachParams = {
			mode: input.mode,
			driveId: input.driveId,
			expect: input.expect,
			partition,
			uuid,
			holdsFiles,
			slot,
			// where the marker is the one an earlier try to keep it wrote, the id is this disk's own, with nothing to take over
			diskId:
				known?.diskId ??
				(ofThatTry ? reused?.diskId : undefined) ??
				randomBytes(16).toString("hex"),
			name: input.name,
			// not for a disk that is known, or one that could not be looked into: the helper then refuses any other marker it finds
			takeOver:
				input.mode === "keep" &&
				input.takeOver &&
				known === null &&
				!look?.cannotKeep,
			earlier: reused ? { fsUuid: reused.fsUuid } : null,
		};
		// An earlier row stays as it was until the set up has changed something.
		if (!reused)
			this.deps.store.add({
				slot,
				diskId: params.diskId,
				name: input.name,
				fsType: null,
				fsUuid: uuid,
				driveId: input.driveId,
				removable: drive.removable,
				origin: input.mode === "erase" ? "erased" : "kept",
				createdAt: this.deps.clock(),
			});
		try {
			const job = await this.deps.jobs.start("disk.attach", params);
			return { jobId: job.id, slot };
		} catch (error) {
			if (!reused) this.deps.store.remove(slot);
			throw error;
		}
	}

	/** The row of a disk that was set up to the end. */
	private finishedRow(slot: DataSlot): DataDiskRow {
		const row = this.row(slot);
		if (!row.finished) throw new NeoError("CONFLICT", UNFINISHED);
		return row;
	}

	rename({ slot, name }: DataDiskRenameInput): void {
		const row = this.finishedRow(slot);
		this.freeName(name, [row]);
		this.deps.store.update(slot, { name });
	}

	/** The owner's word that the recovery key is written down, or that it is not. The key itself is never asked for here. */
	recoveryKey({ slot, diskId, written }: DataDiskKeyInput, by: string): void {
		const row = this.finishedRow(slot);
		if (row.diskId !== diskId)
			throw new NeoError(
				"CONFLICT",
				"Another disk is at that place now. Look at the list again.",
			);
		if (!row.encrypted)
			throw new NeoError("INVALID", "That disk is not encrypted");
		if (written) this.deps.store.keyWritten(row, this.deps.clock(), by);
		else this.deps.store.keyOpen(slot);
	}

	/**
	 * Refused when the unit at the place of a disk cannot be read or names another file system: nothing of neod acts on that
	 * one.
	 */
	private async requireOwnUnit(
		row: DataDiskRow,
	): Promise<DataDiskSlotStatus | undefined> {
		const { slots, unreadable } = await this.status();
		if (unreadable.includes(row.slot))
			throw new NeoError("CONFLICT", dataDiskByHand(row.slot));
		const at = slots.find((s) => s.slot === row.slot);
		if (at && at.uuid !== row.fsUuid)
			throw new NeoError(
				"CONFLICT",
				`Something else is set up at the place of the disk ${row.name}`,
			);
		return at;
	}

	/** Whether a stop or an eject of this disk runs, or has ended since `before` (a count of `stops`). */
	private stoppedSince(slot: DataSlot, before: number): boolean {
		return this.stopping.has(slot) || (this.stoppedAt.get(slot) ?? 0) > before;
	}

	/** Refused then: the stop has the last word on whether the disk is wanted. */
	private requireNotStopping(
		{ slot, name }: DataDiskRow,
		before: number,
	): void {
		if (this.stoppedSince(slot, before))
			throw new NeoError(
				"CONFLICT",
				`The disk ${name} is being taken out of use. Wait until that is done, then try again`,
			);
	}

	async retry(slot: DataSlot): Promise<void> {
		const row = this.finishedRow(slot);
		const before = this.stops;
		const at = await this.requireOwnUnit(row);
		const now = await this.lookAt(slot);
		if (now?.state !== "ready") await this.closedBy(slot);
		// Nothing is awaited from here until the helper is asked: a stop or an eject that began meanwhile is seen, one that begins later comes
		// after this.
		this.requireNotStopping(row, before);
		// Wanted again, also when it does not mount now. Written first: a disk the system does not connect stays stopped until the helper has
		// it connected again, which it does for one that is there. One that was ejected and is not there goes on being that.
		if (at && (at.present || !at.comesBack))
			this.deps.store.updateDurably(slot, { ejected: false });
		try {
			await this.connect(slot);
		} catch (error) {
			// said at once, in Home too
			await this.lookAt(slot).catch(() => null);
			throw error;
		}
		if (!this.stoppedSince(slot, before))
			this.deps.store.update(slot, { ejected: false });
		await this.lookAt(slot);
	}

	private async requireUnused(
		row: Pick<DataDiskRow, "slot" | "name">,
	): Promise<void> {
		const names = await this.usersOf(row.slot);
		if (names.length > 0)
			throw new NeoError(
				"CONFLICT",
				`${row.name} is in use by ${names.join(", ")}. Stop that first.`,
			);
	}

	/**
	 * Marks the disk as taken out of use before the helper is asked, so that nothing connects it again while it is being
	 * unmounted; when the helper refuses and the disk is still connected, the mark goes back. A disk that was disconnected
	 * before something else failed stays out of use; one that was not connected at all stays as it was.
	 */
	private async takingOut<T>(
		slot: DataSlot,
		work: () => Promise<T>,
	): Promise<T> {
		const row = this.finishedRow(slot);
		await this.requireUnused(row);
		this.requireNotStopping(row, this.stops);
		this.stopping.add(slot);
		this.deps.store.update(slot, { ejected: true });
		let wasMounted = false;
		try {
			const at = await this.requireOwnUnit(row);
			// The helper sees that an encrypted disk is still open: its volume does not close then. It does not see it of any other: Drop's
			// file process has a view of its own of the folder, so the unmount works and the drive would be switched off under it.
			if (!(await this.closedBy(slot)) && !row.encrypted)
				throw new NeoError(
					"CONFLICT",
					`neod may still have something open on the disk ${row.name}, so nothing was changed. Try again in a few minutes`,
				);
			wasMounted = at?.mounted === true;
			return await work();
		} catch (error) {
			const gone =
				wasMounted &&
				(await this.status().then(
					(s) => !s.slots.find((x) => x.slot === slot)?.mounted,
					() => false,
				));
			if (!gone) this.deps.store.update(slot, { ejected: row.ejected });
			throw error;
		} finally {
			this.stopping.delete(slot);
			this.stops += 1;
			this.stoppedAt.set(slot, this.stops);
		}
	}

	async stop(slot: DataSlot): Promise<void> {
		await this.takingOut(slot, () =>
			this.deps.helper.call("datadisk.stop", { slot }),
		);
	}

	async eject(args: DataDiskEjectArgs): Promise<DriveEjectResult> {
		return this.takingOut(args.slot, async () =>
			DriveEjectResult.parse(
				await this.deps.helper.call("datadisk.eject", args),
			),
		);
	}

	/**
	 * Takes a disk neod has no record of back into the list: only where its unit, its file system and its own marker fit
	 * together. Nothing on the disk changes.
	 */
	async adopt(slot: DataSlot): Promise<string> {
		const unrecorded = () => {
			if (this.preparing().some((p) => p.slot === slot))
				throw new NeoError("CONFLICT", "A disk is being set up there");
			if (this.deps.store.get(slot))
				throw new NeoError("CONFLICT", "neod remembers a disk there");
		};
		const look = async () =>
			(await this.status()).slots.find((s) => s.slot === slot);
		unrecorded();
		let at = await look();
		if (!at) throw new NeoError("NOT_FOUND", "There is no disk there");
		if (!at.mounted && at.present) {
			await this.connect(slot);
			at = await look();
		}
		if (!at?.mounted || !mayTakeBack(at) || !at.markerDiskId)
			throw new NeoError(
				"CONFLICT",
				"neod cannot tell that this disk is one of its own. Take it off and set it up again.",
			);
		const uuid = at.uuid;
		const label = DataDiskName.safeParse(
			(await listDrives(this.deps.helper)).drives
				.flatMap((d) => d.partitions)
				.find((p) => p.uuid === uuid)?.label,
		);
		// Nothing is awaited from here, so two requests cannot both pass.
		unrecorded();
		if (this.deps.store.list().some((r) => r.fsUuid === uuid))
			throw new NeoError(
				"CONFLICT",
				"neod remembers a disk with that file system id",
			);
		const twin = this.withId(at.markerDiskId);
		if (twin)
			throw new NeoError(
				"CONFLICT",
				`This disk has the same id as ${twin.name}: one is a copy of the other. Take it off and set it up again.`,
			);
		const name = this.plainName(slot, label.success ? label.data : null);
		const now = this.deps.clock();
		this.deps.store.add(
			{
				slot,
				name,
				diskId: at.markerDiskId,
				fsType: at.fsType,
				fsUuid: uuid,
				driveId: at.driveId ?? "",
				removable: at.removable,
				origin: "kept",
				// it was here before neod lost it: what waits for it may go on
				createdAt: 0,
			},
			{ encrypted: at.encrypted, finished: true, lastMountedAt: now },
		);
		return name;
	}

	/**
	 * What `neo disks use-again` can be refused for here, asked before a key is changed on the disk or on this system. Answers
	 * which file system may be in it: the one neod remembers at that place, or none it remembers at another.
	 */
	async mayUseAgain(slot: DataSlot, partition: string): Promise<DataDiskFits> {
		return (await this.toUseAgain(slot, partition)).fits;
	}

	private async toUseAgain(slot: DataSlot, partition: string) {
		this.requireIdle();
		const { drives } = await listDrives(this.deps.helper);
		const drive = drives.find((d) =>
			d.partitions.some((p) => p.path === partition),
		);
		if (!drive) throw new NeoError("NOT_FOUND", "That partition is not there");
		const row = this.deps.store.get(slot);
		if (row && !row.finished) throw new NeoError("CONFLICT", UNFINISHED);
		// also what a use again leaves that was cut after the disk was connected: the disk is ready then
		const there = (await this.status()).slots.find((s) => s.slot === slot);
		if (there && !row)
			throw new NeoError(
				"CONFLICT",
				"A disk is connected there already that neod has no record of. sudo neo disks list says what to do about it",
			);
		if (there?.mounted && there.uuid === row?.fsUuid)
			throw new NeoError(
				"CONFLICT",
				`${row.name} is connected there already. If it is this disk, only the copies of its header may be missing: sudo neo disks header-backup ${slot}`,
			);
		const known = this.deps.store.list().flatMap((r) => r.fsUuid ?? []);
		const fits: DataDiskFits = row?.fsUuid
			? { only: row.fsUuid }
			: { not: known };
		return { drive, row, fits };
	}

	/**
	 * Connects an encrypted disk of an earlier system, with its files, after this system was given a key for it
	 * (`neo disks use-again`): at the place neod remembers it at, or as a new disk of a free one.
	 */
	async useAgain(slot: DataSlot, partition: string): Promise<string> {
		const { drive, row, fits } = await this.toUseAgain(slot, partition);
		return this.hold(async () => {
			const at = {
				driveId: drive.id,
				expect: driveLayoutDigest(drive),
				partition,
				slot,
			};
			const found = DataDiskUnlockResult.parse(
				await this.deps.helper.call("datadisk.unlock", { ...at, fits }),
			);
			const { marker } = found;
			const known = row ? null : this.knownBy(marker, found.uuid);
			// a copy gets an id of its own: of the files of a data disk, or of a disk on the list
			const copy =
				!row &&
				!known &&
				marker !== null &&
				(marker.fsUuid !== found.uuid ||
					this.withId(marker.diskId) !== undefined);
			if (known) {
				const taken = this.takenPlaces(await this.status());
				const own = known.former.find((s) => !taken.has(s));
				if (own && !known.former.includes(slot))
					throw new NeoError(
						"CONFLICT",
						`This disk was at ${own} before, and what is on it is looked for there. Run: sudo neo disks use-again ${own} ${partition}`,
					);
			}
			const diskId =
				row?.diskId ??
				(copy ? null : marker?.diskId) ??
				randomBytes(16).toString("hex");
			const result = DataDiskAttachResult.parse(
				await this.deps.helper.call("datadisk.attach", {
					...at,
					uuid: found.uuid,
					diskId,
					takeOver: copy,
				}),
			);
			const now = this.deps.clock();
			const name = row?.name ?? this.plainName(slot, null);
			const connected = {
				...result,
				...NO_COPIES,
				driveId: drive.id,
				ejected: false,
				finished: true,
				lastMountedAt: now,
			};
			if (row) this.deps.store.updateDurably(slot, connected);
			else
				this.deps.store.add(
					{
						slot,
						name,
						diskId,
						fsType: result.fsType,
						fsUuid: found.uuid,
						driveId: drive.id,
						removable: result.removable,
						origin: "kept",
						createdAt: now,
					},
					connected,
				);
			if (result.encrypted) await this.keepHeader(slot);
			return name;
		});
	}

	/** Sees to the copies of the disk's header; logs what is left to do. */
	private async keepHeader(slot: DataSlot): Promise<boolean> {
		const { shared, left } = await keepHeader(this.deps, slot);
		if (left) this.deps.log(left);
		return shared;
	}

	/** The same for the owner who asks for it (`neo disks header-backup`). */
	async backUpHeader(slot: DataSlot): Promise<boolean> {
		if (!this.row(slot).encrypted)
			throw new NeoError("INVALID", "That disk is not encrypted");
		return this.keepHeader(slot);
	}

	/** The name asked for when no other disk has it, else "Disk 1" and on. */
	private plainName(slot: DataSlot, wanted: string | null): string {
		const taken = new Set(
			this.deps.store.list().map((r) => r.name.toLocaleLowerCase()),
		);
		const plain = `Disk ${slot.slice(4)}`;
		let name = wanted ?? plain;
		for (let n = 1; taken.has(name.toLocaleLowerCase()); n++)
			name = n === 1 ? plain : `${plain} (${n})`;
		return name;
	}

	/** Refuses to let go of a disk something needs that is off now. It is named, and the owner says it once more. */
	private async requireUnneeded(slot: DataSlot, name: string): Promise<void> {
		const names = (
			await Promise.all([...this.users].map((u) => u.keptOn?.(slot) ?? []))
		).flat();
		const known = names.filter((n) => n !== UNSEEN_MACHINES);
		const copies = (
			await Promise.all([...this.users].map((u) => u.copiesOn?.(slot) ?? []))
		).flat();
		const why = [
			...(known.length < names.length
				? [`neod cannot see now which machines have a disk on ${name}`]
				: []),
			...(known.length > 0
				? [
						`${name} holds data of ${known.join(", ")}, which will not start without it`,
					]
				: []),
			...(copies.length > 0
				? [
						`${name} has ${copies.join(", ")}. Look first whether you still need ${copies.length === 1 ? "it" : "them"}`,
					]
				: []),
		].join(". ");
		if (why !== "")
			throw new NeoError(
				"CONFLICT",
				`${why}. To take it off all the same: sudo neo disks forget ${slot} --yes`,
			);
	}

	/**
	 * Takes away a set up that was not finished, or a unit neod does not remember. `leave`: the owner knows what lies there and does
	 * not start without it.
	 */
	async clear(slot: DataSlot, opts: { leave?: boolean } = {}): Promise<void> {
		if (this.preparing().some((p) => p.slot === slot))
			throw new NeoError("CONFLICT", "A disk is being set up there");
		const row = this.deps.store.get(slot);
		if (!row) {
			const name = `the disk at ${slot}`;
			await this.requireUnused({ slot, name });
			if (!opts.leave) await this.requireUnneeded(slot, name);
		}
		if (row?.finished)
			throw new NeoError("CONFLICT", "neod remembers a disk there");
		// Asked again after each answer of the helper: a set up may have taken the row up meanwhile.
		const unchanged = () => {
			const now = this.deps.store.get(slot);
			if (
				this.preparing().some((p) => p.slot === slot) ||
				now?.finished ||
				now?.diskId !== row?.diskId
			)
				throw new NeoError(
					"CONFLICT",
					"That changed meanwhile. Look at the list again.",
				);
		};
		const { slots, unreadable } = await this.status();
		unchanged();
		if (unreadable.includes(slot))
			throw new NeoError("CONFLICT", dataDiskByHand(slot));
		// without a row and without a unit the helper says so itself; a unit of another file system than the row's stays
		if (!row || slots.some((s) => s.slot === slot && s.uuid === row.fsUuid))
			await this.deps.helper.call("datadisk.detach", { slot });
		unchanged();
		this.deps.store.remove(slot);
	}

	/** Forgets a disk: its unit and its row go. What is on the disk stays. `leave` as for `clear`. */
	async forget(slot: DataSlot, opts: { leave?: boolean } = {}): Promise<void> {
		const row = this.row(slot);
		if (!row.finished) return this.clear(slot);
		await this.requireUnused(row);
		if (!opts.leave) await this.requireUnneeded(slot, row.name);
		const { slots, unreadable } = await this.status();
		if (unreadable.includes(slot))
			throw new NeoError("CONFLICT", dataDiskByHand(slot));
		if (slots.some((s) => s.slot === slot && s.uuid === row.fsUuid))
			await this.deps.helper.call("datadisk.detach", { slot });
		this.deps.store.remove(slot);
	}

	/**
	 * Writes the unit of every disk neod remembers and the system has none for, and takes back the disks it has no record of
	 * where that can be told safely.
	 */
	async repair(): Promise<RepairAnswer[]> {
		const { slots } = await this.status();
		const answers: RepairAnswer[] = [];
		for (const row of this.deps.store.list()) {
			if (!row.finished || !row.fsUuid) continue;
			if (slots.some((s) => s.slot === row.slot)) continue;
			let done = true;
			let connected = false;
			try {
				connected = DataDiskRestoreResult.parse(
					await this.deps.helper.call("datadisk.restore", {
						slot: row.slot,
						uuid: row.fsUuid,
						fsType: DataDiskFs.parse(row.fsType),
						removable: row.removable,
						encrypted: row.encrypted,
					}),
				).mounted;
			} catch (error) {
				done = false;
				this.deps.onError(
					`the disk at ${row.slot} was not set up again`,
					error,
				);
			}
			answers.push({ slot: row.slot, name: row.name, done, connected });
		}
		for (const at of slots) {
			const slot = at.slot;
			if (this.deps.store.get(slot) || !at.present || !mayTakeBack(at))
				continue;
			try {
				const name = await this.adopt(slot);
				answers.push({
					slot,
					name,
					done: true,
					connected: true,
					takenBack: true,
				});
			} catch (error) {
				this.deps.onError(`the disk at ${slot} was not taken back`, error);
			}
		}
		return answers;
	}
}
