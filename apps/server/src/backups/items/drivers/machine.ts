import {
	type BackupRunView,
	BackupSchedule,
	type GroupSchedule,
	type ItemConfig,
	MachineItemConfig,
	machineItemId,
	NeoError,
	type RestorePointView,
	type RestoreRequest,
} from "@neo/shared";
import { z } from "zod";
import { type BackupService, COPIED_OLD_WAY } from "../../engine.js";
import {
	MANIFEST_FILE,
	parseManifestText,
	readManifest,
} from "../../manifest.js";
import { startRestore } from "../../restore.js";
import { consistencyOf } from "../../store.js";
import { VM_SOURCE, vmTag } from "../../vm-restic.js";
import type { DriverItem, ItemKindDriver, RunQuery } from "../kinds.js";

// Machines as backup items: the VM engine and its tables stay as they are (`vm_backup`, `backup_schedule`); this maps them to the
// common shapes. An item is a machine, whatever its backup state; its id is `vm-<uuid>`.

const uuidOf = (itemId: string): string => itemId.replace(/^vm-/, "");

const MachineConfig = MachineItemConfig.extend({ kind: z.literal("machine") });

export interface MachineDriverDeps {
	backups: BackupService;
	clock: () => number;
}

export function createMachineDriver(d: MachineDriverDeps): ItemKindDriver {
	const { backups } = d;
	const machine = (itemId: string) => {
		const found = backups.deps.machines
			.list()
			.find((m) => machineItemId(m.id) === itemId);
		if (!found)
			throw new NeoError(
				"NOT_FOUND",
				"The machine of this item does not exist",
			);
		return found;
	};

	const runOf = (
		row: ReturnType<typeof backups.store.byMachine>[number],
	): BackupRunView => ({
		id: row.id,
		itemId: machineItemId(row.machineUuid),
		kind: "backup",
		trigger: row.kind,
		startedAt: row.startedAt,
		finishedAt: row.finishedAt,
		result: row.state,
		bytes: row.bytes,
		addedBytes: null,
		keptBytes: row.keptBytes,
		snapshotId: row.snapshotId ?? null,
		consistency: consistencyOf(row.consistent),
		verifiedAt: row.verifiedAt,
		// The message of a good backup is a remark, not an error. The one the history shows is why the disks were copied:
		// that copy needs room a streamed backup does not.
		error:
			row.state === "failed"
				? (row.message ?? "The backup failed")
				: row.message?.startsWith(COPIED_OLD_WAY)
					? row.message
					: null,
		pruned: false,
		jobId: row.jobId,
	});

	const filter = (rows: BackupRunView[], q: RunQuery): BackupRunView[] =>
		rows
			.filter(
				(r) =>
					(!q.kinds?.length || q.kinds.includes(r.kind)) &&
					(!q.results?.length || q.results.includes(r.result)) &&
					(q.before === undefined || r.startedAt < q.before) &&
					(q.since === undefined || r.startedAt >= q.since),
			)
			.sort((a, b) => b.startedAt - a.startedAt)
			.slice(0, q.limit);

	/** The manifest of a backup, for the pool of its disks. */
	const manifestOf = async (backupId: string) => {
		const restic = await backups.snapshotOf(backupId);
		if (restic && backups.deps.restic)
			return parseManifestText(
				await backups.deps.restic.dump(
					restic.snapshotId,
					`${VM_SOURCE}/${MANIFEST_FILE}`,
					restic.repo,
				),
			);
		return readManifest((await backups.dirOf(backupId)).dir);
	};

	return {
		kind: "machine",
		config: MachineConfig as unknown as z.ZodType<ItemConfig>,

		list() {
			// Machines of every box: a machine on box 2 is backed up like one on this server (its disks are copied there and streamed here).
			return backups.deps.machines.list().map((m): DriverItem => {
				const settings = backups.store.settings(m.id);
				return {
					id: machineItemId(m.id),
					name: m.name,
					group: "machines",
					enabled: settings.schedule?.enabled ?? false,
					own:
						settings.custom && settings.schedule
							? {
									at: settings.schedule.at,
									days: settings.schedule.days,
									retention: settings.retention,
								}
							: null,
					savedAt: settings.updatedAt,
					links: { app: `/machines/${encodeURIComponent(m.name)}` },
					// what the engine backs up to: the row's target, else the defaults' (the same function says both)
					target: settings.schedule?.target ?? null,
				};
			});
		},

		runs(q) {
			const rows = q.itemId
				? backups.store.byMachine(uuidOf(q.itemId), Math.max(500, q.limit))
				: backups.store.all(500);
			return filter(rows.map(runOf), q);
		},

		// the snapshots of a machine's backups carry `vm:<uuid>`; its retention runs after the backup, on its own
		spaceTag: (itemId) => vmTag(uuidOf(itemId)),
		spaceReady: () => backups.pruned(),
		isBeingRemoved: (runId) => backups.isBeingRemoved(runId),
		outOfReach: (itemId) => backups.outOfReach(uuidOf(itemId)),
		setRunKept(runId, bytes) {
			backups.store.update(runId, { keptBytes: bytes });
		},

		async points(itemId): Promise<RestorePointView[]> {
			return backups.store
				.byMachine(uuidOf(itemId), 500)
				.filter((r) => r.state === "succeeded")
				.map((r) => ({
					pointId: r.id,
					at: r.startedAt,
					bytes: r.bytes,
					consistency: consistencyOf(r.consistent),
					verifiedAt: r.verifiedAt,
					snapshotId: r.format === "restic" ? (r.snapshotId ?? null) : null,
					folder:
						r.format === "restic"
							? null
							: `${r.mount}/${r.path.split("/").slice(0, -1).join("/")}`,
				}));
		},

		async diskSizes(itemId, pointId) {
			const m = machine(itemId);
			const point = backups.store.get(pointId);
			if (!point || point.machineUuid !== m.id)
				throw new NeoError(
					"NOT_FOUND",
					"That backup is not part of this machine",
				);
			return (await manifestOf(pointId)).disks.map((disk) => ({
				name: disk.target,
				bytes: disk.bytes,
				virtualSize: disk.virtualSize,
			}));
		},

		async start(itemId, trigger) {
			const m = machine(itemId);
			const started = await backups.run({ name: m.name }, trigger);
			return { jobId: started.jobId };
		},

		async restore(req: RestoreRequest) {
			const m = machine(req.itemId);
			if (req.what.kind !== "whole")
				throw new NeoError(
					"INVALID",
					"A machine is restored whole; single files are not in its backups",
				);
			const where = req.where;
			if (typeof where === "string")
				throw new NeoError(
					"INVALID",
					"Restore a machine as a new machine or over the machine",
				);
			const point = backups.store.get(req.pointId);
			if (!point || point.machineUuid !== m.id)
				throw new NeoError(
					"NOT_FOUND",
					"That backup is not part of this machine",
				);
			// one pool for every disk when the sheet chose one
			const pool = where.pool;
			let diskPool: Record<string, typeof pool> | undefined;
			if (pool) {
				const manifest = await manifestOf(req.pointId);
				diskPool = Object.fromEntries(
					manifest.disks.map((disk) => [disk.target, pool]),
				);
			}
			const opId = crypto.randomUUID();
			const started =
				where.vm === "new"
					? await startRestore(backups, {
							backupId: req.pointId,
							mode: "new",
							name: where.name,
							...(where.box ? { box: where.box } : {}),
							startAfter: where.start,
							firmware: where.firmware ?? "restore",
							...(where.ownIdentity ? { ownIdentity: true } : {}),
							...(diskPool ? { diskPool } : {}),
							opId,
						} as never)
					: await startRestore(backups, {
							backupId: req.pointId,
							mode: "overwrite",
							confirmName: req.confirm ?? "",
							safetySnapshot: where.keepOld,
							firmware: where.firmware,
							...(diskPool ? { diskPool } : {}),
							opId,
						} as never);
			return { jobId: started.jobId };
		},

		async deletePoint(itemId, pointId) {
			const m = machine(itemId);
			const point = backups.store.get(pointId);
			if (!point || point.machineUuid !== m.id)
				throw new NeoError(
					"NOT_FOUND",
					"That backup is not part of this machine",
				);
			await backups.delete(pointId);
		},

		async verify(itemId, pointId) {
			const m = machine(itemId);
			const point = pointId
				? backups.store.get(pointId)
				: backups.store
						.byMachine(m.id, 50)
						.find((r) => r.state === "succeeded");
			if (!point || point.machineUuid !== m.id)
				throw new NeoError("NOT_FOUND", "There is no backup to verify");
			return backups.verify(point.id);
		},

		async getConfig(itemId): Promise<ItemConfig> {
			const m = machine(itemId);
			const s = backups.settingsOf(m.name).schedule;
			return {
				kind: "machine",
				encryptFirmware: s.encryptFirmware,
				excludeDisks: s.excludeDisks,
				target: backups.store.settings(m.id).schedule?.target ?? null,
			};
		},

		async setConfig(itemId, config) {
			const m = machine(itemId);
			if (config.kind !== "machine")
				throw new NeoError(
					"INVALID",
					"That is not the configuration of a machine",
				);
			const current = backups.settingsOf(m.name);
			// a machine with numbers of its own keeps them; one that follows the defaults, or has no row yet (never turned on), follows
			// them after the save as well: saving a share and folder alone must not freeze the defaults' time, days and retention
			const custom = backups.store.settings(m.id).custom;
			await backups.setSchedule(
				m.name,
				{
					...current.schedule,
					encryptFirmware: config.encryptFirmware,
					excludeDisks: config.excludeDisks,
					// the share and folder replace the row's; left out they stay (a machine that never chose one keeps the defaults')
					...(config.target ? { target: config.target } : {}),
				},
				current.retention,
			);
			// saving the row made the numbers its own; a machine without numbers of its own still follows the defaults
			if (!custom) backups.store.setFollows(m.id, m.name, true, d.clock());
		},

		async setEnabled(itemId, enabled) {
			const m = machine(itemId);
			const follows = backups.store.follows(m.id);
			const current = backups.settingsOf(m.name);
			await backups.setSchedule(
				m.name,
				{ ...current.schedule, enabled },
				current.retention,
			);
			// saving the row made the numbers its own; a machine that followed the defaults still does
			if (follows) backups.store.setFollows(m.id, m.name, true, d.clock());
		},

		async setSchedule(itemId, schedule: GroupSchedule | null) {
			const m = machine(itemId);
			const current = backups.settingsOf(m.name);
			if (schedule === null) {
				// The row holds the machine's switch and share; a marker says its time, days and retention are the defaults'.
				const defaults = backups.defaults();
				await backups.setSchedule(
					m.name,
					BackupSchedule.parse({
						...current.schedule,
						at: defaults.at,
						days: defaults.days,
					}),
					defaults.retention,
				);
				backups.store.setFollows(m.id, m.name, true, d.clock());
				return;
			}
			await backups.setSchedule(
				m.name,
				BackupSchedule.parse({
					...current.schedule,
					at: schedule.at,
					days: schedule.days,
				}),
				schedule.retention,
			);
		},
	};
}
