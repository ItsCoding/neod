import { randomBytes } from "node:crypto";
import type { HelperClient } from "@neo/host";
import {
	DATA_DISK_FS,
	DATA_SLOTS,
	type DataDiskAttachInput,
	type DataDiskEjectArgs,
	DataDiskFs,
	type DataDiskList,
	type DataDiskRenameInput,
	type DataDiskSlotStatus,
	type DataDiskState,
	DataDiskStatus,
	type DataDiskView,
	type DataSlot,
	DRIVE_CHANGED_MESSAGE,
	DriveEjectResult,
	dataDiskPath,
	driveLayoutDigest,
	NeoError,
} from "@neo/shared";
import type { JobService } from "../../jobs/service.js";
import { listDrives } from "../drives.js";
import { DiskAttachParams } from "./attach-job.js";
import type { DataDiskRow, DataDiskStore } from "./store.js";

// The data disks of this server. The helper does everything that needs root and reads the drives again itself; this side
// keeps which disk has which place and name, says how each one is now, and holds neod's own work to the rules: one disk is
// set up at a time, none while neod is updated, and nothing is taken out of use while something uses it.

/** Something of neod that keeps things on a data disk. */
export interface DiskUse {
	/** The names of what uses the disk at `slot` now, as the owner knows them. */
	usedBy(slot: DataSlot): Promise<string[]>;
}

export const DISK_WORK_MESSAGE =
	"A disk is being set up or formatted. Wait until that is done.";

const NO_DISK = "There is no disk there";
/** How often the state of the disks is read. */
const LOOK_MS = 30_000;

export interface DataDisksDeps {
	store: DataDiskStore;
	helper: HelperClient;
	jobs: Pick<JobService, "start" | "activeParams">;
	clock: () => number;
	log: (line: string) => void;
	onError: (what: string, error: unknown) => void;
	/** Why no drive may be set up or formatted now (neod is being updated, a hardware check runs), or null. */
	blocked?: () => string | null;
}

export class DataDisks {
	private readonly users = new Set<DiskUse>();
	private held = 0;
	/** The places a stop or an eject runs for, and when each was last taken out of use (a count, not a time). */
	private readonly stopping = new Set<DataSlot>();
	private readonly stoppedAt = new Map<DataSlot, number>();
	private stops = 0;
	private timer: ReturnType<typeof setInterval> | null = null;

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
		const { slots } = await this.status();
		const rows = this.deps.store.list();
		const known = new Set<DataSlot>([
			...rows.map((r) => r.slot),
			...this.preparing().map((p) => p.slot),
		]);
		for (const { slot } of slots)
			if (!known.has(slot))
				this.deps.log(
					`data disks: a set up that was cut off is still there (${slot})`,
				);
		for (const row of rows)
			if (!slots.some((s) => s.slot === row.slot))
				this.deps.log(
					`data disks: ${row.slot} is not set up in this system (sudo neo disks repair)`,
				);
		this.seen(rows, slots, before);
	}

	async refresh(): Promise<void> {
		const rows = this.deps.store.list();
		if (rows.length === 0) return;
		const before = this.stops;
		this.seen(rows, (await this.status()).slots, before);
	}

	/** Notes what a look found. A look says nothing about a disk that was stopped or ejected since it was asked for. */
	private seen(
		rows: DataDiskRow[],
		slots: DataDiskSlotStatus[],
		before: number,
	): void {
		const now = this.deps.clock();
		for (const row of rows) {
			if (this.stopping.has(row.slot)) continue;
			if ((this.stoppedAt.get(row.slot) ?? 0) > before) continue;
			const at = slots.find((s) => s.slot === row.slot);
			if (!at?.mounted || !at.ours) continue;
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
		return answer.data;
	}

	private preparing(): DiskAttachParams[] {
		return this.deps.jobs.activeParams("disk.attach").flatMap((job) => {
			const params = DiskAttachParams.safeParse(job.params);
			return params.success ? [params.data] : [];
		});
	}

	private stateOf(
		row: DataDiskRow,
		at: DataDiskSlotStatus | undefined,
	): DataDiskState {
		if (!at) return "not-set-up";
		if (at.mounted) {
			if (!at.ours || at.markerDiskId !== row.diskId) return "wrong";
			return at.readOnly ? "read-only" : "ready";
		}
		if (row.ejected) return "stopped";
		return at.present ? "failed" : "missing";
	}

	private viewOf(
		row: DataDiskRow,
		at: DataDiskSlotStatus | undefined,
	): DataDiskView {
		const state = this.stateOf(row, at);
		const fsType = DataDiskFs.safeParse(row.fsType);
		const connected = state === "ready" || state === "read-only";
		return {
			slot: row.slot,
			name: row.name,
			path: dataDiskPath(row.slot),
			state,
			fsType: fsType.success ? fsType.data : null,
			removable: row.removable,
			driveId: at?.present ? at.driveId : null,
			totalBytes: connected ? (at?.totalBytes ?? null) : null,
			freeBytes: connected ? (at?.freeBytes ?? null) : null,
			lastMountedAt: row.lastMountedAt,
		};
	}

	async list(): Promise<DataDiskList> {
		const { slots } = await this.status();
		const rows = this.deps.store.list();
		const preparing = this.preparing().filter(
			(p) => !rows.some((r) => r.slot === p.slot),
		);
		const disks: DataDiskView[] = [
			...rows.map((row) =>
				this.viewOf(
					row,
					slots.find((s) => s.slot === row.slot),
				),
			),
			...preparing.map(
				(p): DataDiskView => ({
					slot: p.slot,
					name: p.name,
					path: dataDiskPath(p.slot),
					state: "preparing",
					fsType: null,
					removable: false,
					driveId: p.driveId,
					totalBytes: null,
					freeBytes: null,
					lastMountedAt: null,
				}),
			),
		].sort((a, b) => a.slot.localeCompare(b.slot));
		const known = new Set(disks.map((d) => d.slot));
		return {
			disks,
			leftovers: slots.map((s) => s.slot).filter((slot) => !known.has(slot)),
		};
	}

	/** Where the disk of a place is mounted, when neod has one there. It says nothing about whether it is connected. */
	pathOf(slot: DataSlot): string | null {
		return this.deps.store.get(slot) ? dataDiskPath(slot) : null;
	}

	/** The path of a disk that is connected, is the one neod knows and takes writes; a disk that can be connected is. */
	async ensureMounted(slot: DataSlot): Promise<string> {
		const row = this.row(slot);
		const look = async () =>
			(await this.status()).slots.find((s) => s.slot === slot);
		let at = await look();
		if (this.stateOf(row, at) === "failed") {
			await this.deps.helper.call("datadisk.start", { slot });
			at = await look();
		}
		// a disk on its way out takes nothing new, even while it is still mounted
		const state = this.stopping.has(slot) ? "stopped" : this.stateOf(row, at);
		if (state !== "ready")
			throw new NeoError(
				"UNAVAILABLE",
				state === "read-only"
					? `The disk ${row.name} can only be read now`
					: `The disk ${row.name} is not connected`,
			);
		return dataDiskPath(slot);
	}

	registerUser(use: DiskUse): () => void {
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

	private freeName(name: string, but?: DataSlot): void {
		const wanted = name.toLocaleLowerCase();
		const taken = [
			...this.deps.store.list().filter((r) => r.slot !== but),
			...this.preparing(),
		].some((d) => d.name.toLocaleLowerCase() === wanted);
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
	precheck(input: DataDiskAttachInput): void {
		this.requireIdle();
		this.freeName(input.name);
	}

	async attach(
		input: DataDiskAttachInput,
	): Promise<{ jobId: string; slot: DataSlot }> {
		this.precheck(input);
		const drive = (await listDrives(this.deps.helper)).drives.find(
			(d) => d.id === input.driveId,
		);
		if (!drive)
			throw new NeoError(
				"NOT_FOUND",
				"That drive is not there any more. Look at the list again.",
			);
		if (driveLayoutDigest(drive) !== input.expect)
			throw new NeoError("CONFLICT", DRIVE_CHANGED_MESSAGE);
		const holdsFiles = drive.partitions.some((p) => p.fsType !== null);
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
			const known = this.deps.store.list().find((r) => r.fsUuid === found.uuid);
			if (known)
				throw new NeoError(
					"CONFLICT",
					`neod remembers this disk already, as ${known.name}`,
				);
			partition = found.path;
			uuid = found.uuid;
		}
		const { slots } = await this.status();
		const taken = new Set<DataSlot>([
			...slots.map((s) => s.slot),
			...this.deps.store.list().map((r) => r.slot),
		]);
		const slot = DATA_SLOTS.find((s) => !taken.has(s));
		if (!slot) throw new NeoError("CONFLICT", "All places for disks are taken");
		// Nothing is awaited from here to the job's row, so two requests cannot both pass.
		this.requireIdle();
		this.freeName(input.name);
		const params: DiskAttachParams = {
			mode: input.mode,
			driveId: input.driveId,
			expect: input.expect,
			partition,
			uuid,
			holdsFiles,
			slot,
			diskId: randomBytes(16).toString("hex"),
			name: input.name,
			takeOver: input.mode === "keep" && input.takeOver,
		};
		const job = await this.deps.jobs.start("disk.attach", params);
		return { jobId: job.id, slot };
	}

	rename({ slot, name }: DataDiskRenameInput): void {
		this.row(slot);
		this.freeName(name, slot);
		this.deps.store.update(slot, { name });
	}

	async retry(slot: DataSlot): Promise<void> {
		this.row(slot);
		await this.deps.helper.call("datadisk.start", { slot });
		this.deps.store.update(slot, { ejected: false });
	}

	private async requireUnused(row: DataDiskRow): Promise<void> {
		const names = (
			await Promise.all([...this.users].map((u) => u.usedBy(row.slot)))
		).flat();
		if (names.length > 0)
			throw new NeoError(
				"CONFLICT",
				`${row.name} is in use by ${names.join(", ")}. Stop that first.`,
			);
	}

	/**
	 * Marks the disk as taken out of use before the helper is asked, so that nothing connects it again while it is being
	 * unmounted; when the helper refuses, the mark goes back.
	 */
	private async takingOut<T>(
		slot: DataSlot,
		work: () => Promise<T>,
	): Promise<T> {
		const row = this.row(slot);
		await this.requireUnused(row);
		this.stopping.add(slot);
		this.deps.store.update(slot, { ejected: true });
		try {
			return await work();
		} catch (error) {
			this.deps.store.update(slot, { ejected: row.ejected });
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

	/** Takes away a unit neod does not remember. */
	async clear(slot: DataSlot): Promise<void> {
		if (this.deps.store.get(slot))
			throw new NeoError("CONFLICT", "neod remembers a disk there");
		if (this.preparing().some((p) => p.slot === slot))
			throw new NeoError("CONFLICT", "A disk is being set up there");
		await this.deps.helper.call("datadisk.detach", { slot });
	}

	/** Forgets a disk: its unit and its row go. What is on the disk stays. */
	async forget(slot: DataSlot): Promise<void> {
		const row = this.row(slot);
		await this.requireUnused(row);
		const { slots } = await this.status();
		if (slots.some((s) => s.slot === slot))
			await this.deps.helper.call("datadisk.detach", { slot });
		this.deps.store.remove(slot);
	}

	/** Writes the unit of every disk neod remembers and the system has none for. */
	async repair(): Promise<{ slot: DataSlot; name: string; done: boolean }[]> {
		const { slots } = await this.status();
		const answers: { slot: DataSlot; name: string; done: boolean }[] = [];
		for (const row of this.deps.store.list()) {
			if (slots.some((s) => s.slot === row.slot)) continue;
			let done = true;
			try {
				await this.deps.helper.call("datadisk.restore", {
					slot: row.slot,
					uuid: row.fsUuid,
					fsType: DataDiskFs.parse(row.fsType),
					removable: row.removable,
				});
			} catch (error) {
				done = false;
				this.deps.onError(
					`the disk at ${row.slot} was not set up again`,
					error,
				);
			}
			answers.push({ slot: row.slot, name: row.name, done });
		}
		return answers;
	}
}
