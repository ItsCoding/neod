import { hostname } from "node:os";
import {
	BackupConsistency,
	BackupDefaults,
	BackupSchedule,
	type BackupTarget,
	DEFAULT_BACKUP_DEFAULTS,
	DEFAULT_BACKUP_FOLDER,
	type MachineBackupSettings,
	machineItemId,
	RetentionPolicy,
	type VmBackup,
} from "@neo/shared";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { backupItem, backupSchedule, setting, vmBackup } from "../db/schema.js";
import { defaultBackupTarget } from "../storage/defaults.js";
import { readLayout } from "../storage/layout.js";
import { BackupNotes } from "./notes.js";

const DEFAULTS_KEY = "backup.defaults";

type Row = typeof vmBackup.$inferSelect;

/** What the database holds about backups: attempts, per-machine schedules and the defaults. */
export class BackupStore {
	constructor(private readonly db: Db) {}

	// ---- defaults (Settings > Backups) ----

	defaults(): BackupDefaults {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, DEFAULTS_KEY))
			.get();
		const parsed = BackupDefaults.safeParse(row?.value);
		return parsed.success ? parsed.data : { ...DEFAULT_BACKUP_DEFAULTS };
	}

	setDefaults(next: BackupDefaults, now: number): BackupDefaults {
		const value = BackupDefaults.parse(next);
		this.db
			.insert(setting)
			.values({ key: DEFAULTS_KEY, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
		return value;
	}

	// ---- schedules ----

	/**
	 * A machine whose schedule follows the defaults (the items layer's "use the defaults" with backups switched on): its row keeps
	 * the switch and the share, a marker row of `backup_item` says the time, days and retention are the defaults'.
	 */
	follows(uuid: string): boolean {
		const marker = this.db
			.select()
			.from(backupItem)
			.where(eq(backupItem.id, machineItemId(uuid)))
			.get();
		return marker !== undefined && marker.schedule === null;
	}

	setFollows(uuid: string, name: string, follow: boolean, now: number): void {
		const id = machineItemId(uuid);
		if (!follow) {
			this.db.delete(backupItem).where(eq(backupItem.id, id)).run();
			return;
		}
		this.db
			.insert(backupItem)
			.values({
				id,
				kind: "machine",
				ref: uuid,
				name,
				enabled: true,
				schedule: null,
				config: {},
				createdAt: now,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: backupItem.id,
				set: { name, schedule: null, updatedAt: now },
			})
			.run();
	}

	private defaultsSavedAt(): number {
		return (
			this.db.select().from(setting).where(eq(setting.key, DEFAULTS_KEY)).get()
				?.updatedAt ?? 0
		);
	}

	/** The machine's own schedule, or the defaults while it has none (and the share to use, if one is known). */
	settings(uuid: string): {
		schedule: BackupSchedule | null;
		retention: RetentionPolicy;
		custom: boolean;
		/** The row's switch and share are the machine's, its time, days and retention are the defaults'. */
		follows: boolean;
		updatedAt: number | null;
	} {
		const row = this.db
			.select()
			.from(backupSchedule)
			.where(eq(backupSchedule.machineUuid, uuid))
			.get();
		const defaults = this.defaults();
		if (row && this.follows(uuid)) {
			const target = BackupSchedule.shape.target.safeParse(row.target);
			const own = BackupSchedule.omit({
				target: true,
				enabled: true,
			}).safeParse(row.schedule);
			if (target.success && own.success)
				return {
					schedule: {
						enabled: row.enabled,
						...own.data,
						at: defaults.at,
						days: defaults.days,
						target: target.data,
					},
					retention: defaults.retention,
					custom: false,
					follows: true,
					updatedAt: Math.max(row.updatedAt, this.defaultsSavedAt()),
				};
		}
		if (row) {
			const own = BackupSchedule.omit({
				target: true,
				enabled: true,
			}).safeParse(row.schedule);
			const target = BackupSchedule.shape.target.safeParse(row.target);
			const retention = RetentionPolicy.safeParse(row.retention);
			if (own.success && target.success && retention.success)
				return {
					schedule: {
						enabled: row.enabled,
						...own.data,
						target: target.data,
					},
					retention: retention.data,
					custom: true,
					follows: false,
					updatedAt: row.updatedAt,
				};
		}
		return {
			schedule: defaults.target
				? {
						enabled: false,
						at: defaults.at,
						days: defaults.days,
						target: defaults.target,
						encryptFirmware: defaults.encryptFirmware,
						excludeDisks: [],
					}
				: null,
			retention: defaults.retention,
			custom: false,
			follows: false,
			updatedAt: null,
		};
	}

	/**
	 * The share and folder offered while a machine has no target chosen: the box's folder on neod's share when the storage layout has
	 * one, else the folder from before the storage rule. A placeholder only: nothing stored is changed by it.
	 */
	suggestedTarget(): BackupTarget {
		return (
			defaultBackupTarget(readLayout(this.db, hostname), "vms") ?? {
				mount: "nas",
				folder: DEFAULT_BACKUP_FOLDER,
			}
		);
	}

	/** The target of a machine that has no own schedule yet: the defaults', else the conventional folder is not guessed. */
	defaultTarget(): BackupTarget | null {
		return this.defaults().target;
	}

	saveSchedule(
		uuid: string,
		schedule: BackupSchedule,
		retention: RetentionPolicy,
		now: number,
	): void {
		const { target, enabled, ...own } = BackupSchedule.parse(schedule);
		const values = {
			machineUuid: uuid,
			enabled,
			schedule: own,
			retention: RetentionPolicy.parse(retention),
			target,
			updatedAt: now,
		};
		this.db
			.insert(backupSchedule)
			.values(values)
			.onConflictDoUpdate({ target: backupSchedule.machineUuid, set: values })
			.run();
		// a schedule saved with its own numbers is the machine's own: it no longer follows the defaults
		this.db
			.delete(backupItem)
			.where(eq(backupItem.id, machineItemId(uuid)))
			.run();
	}

	enabledSchedules(): {
		uuid: string;
		schedule: BackupSchedule;
		updatedAt: number;
	}[] {
		const out: { uuid: string; schedule: BackupSchedule; updatedAt: number }[] =
			[];
		for (const row of this.db.select().from(backupSchedule).all()) {
			if (!row.enabled) continue;
			const settings = this.settings(row.machineUuid);
			if ((settings.custom || settings.follows) && settings.schedule)
				out.push({
					uuid: row.machineUuid,
					schedule: settings.schedule,
					updatedAt: settings.updatedAt ?? row.updatedAt,
				});
		}
		return out;
	}

	// ---- attempts ----

	insert(
		row: Omit<
			Row,
			"format" | "snapshotId" | "repoDir" | "keptBytes" | "diskSnapshots"
		> &
			Partial<
				Pick<
					Row,
					"format" | "snapshotId" | "repoDir" | "keptBytes" | "diskSnapshots"
				>
			>,
	): void {
		this.db.insert(vmBackup).values(row).run();
	}

	update(id: string, patch: Partial<Row>): void {
		this.db.update(vmBackup).set(patch).where(eq(vmBackup.id, id)).run();
	}

	remove(id: string): void {
		this.db.delete(vmBackup).where(eq(vmBackup.id, id)).run();
		new BackupNotes(this.db).remove([id]);
	}

	get(id: string): Row | undefined {
		return this.db.select().from(vmBackup).where(eq(vmBackup.id, id)).get();
	}

	byMachine(uuid: string, limit = 200): Row[] {
		return this.db
			.select()
			.from(vmBackup)
			.where(eq(vmBackup.machineUuid, uuid))
			.orderBy(desc(vmBackup.startedAt))
			.limit(limit)
			.all();
	}

	all(limit = 200): Row[] {
		return this.db
			.select()
			.from(vmBackup)
			.orderBy(desc(vmBackup.startedAt))
			.limit(limit)
			.all();
	}

	running(): Row[] {
		return this.db
			.select()
			.from(vmBackup)
			.where(eq(vmBackup.state, "running"))
			.all();
	}

	succeeded(uuid: string, mount: string): Row[] {
		return this.db
			.select()
			.from(vmBackup)
			.where(
				and(
					eq(vmBackup.machineUuid, uuid),
					eq(vmBackup.mount, mount),
					eq(vmBackup.state, "succeeded"),
				),
			)
			.orderBy(desc(vmBackup.startedAt))
			.all();
	}

	lastSuccessAt(uuid: string): number | null {
		const row = this.db
			.select()
			.from(vmBackup)
			.where(
				and(eq(vmBackup.machineUuid, uuid), eq(vmBackup.state, "succeeded")),
			)
			.orderBy(desc(vmBackup.startedAt))
			.get();
		return row?.finishedAt ?? row?.startedAt ?? null;
	}

	/** The newest attempt of any state that is not running (a failed scheduled run counts as the run for that time). */
	lastAttempt(uuid: string): Row | undefined {
		return this.db
			.select()
			.from(vmBackup)
			.where(eq(vmBackup.machineUuid, uuid))
			.orderBy(desc(vmBackup.startedAt))
			.get();
	}
}

export const consistencyOf = (value: string | null): VmBackup["consistent"] => {
	const parsed = BackupConsistency.safeParse(value);
	return parsed.success ? parsed.data : null;
};

export type { MachineBackupSettings };
export { DEFAULT_BACKUP_FOLDER };
