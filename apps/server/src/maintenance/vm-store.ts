import { gunzipSync, gzipSync } from "node:zlib";
import type { AptPackage } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { maintVmCheck } from "../db/schema.js";

export type VmCheckStatus = "ok" | "failed" | "not-covered";

/** One row of `maint_vm_check`, without the dpkg status (see `dpkgStatus`). */
export interface VmCheckRow {
	machineId: string;
	/** The time of the last attempt, successful or not. */
	collectedAt: number;
	/** The time of the last successful collection (the age of `updates`); null before the first. */
	dataAt: number | null;
	status: VmCheckStatus;
	reason: string | null;
	osRelease: Record<string, string> | null;
	listsAgeMs: number | null;
	updates: AptPackage[];
	rebootRequired: boolean;
}

export interface VmCheckInput extends VmCheckRow {
	/** The VM's /var/lib/dpkg/status, stored gzipped; `undefined` keeps what is stored, `null` clears it. */
	dpkgStatus?: Buffer | null;
}

export interface VmStore {
	get(machineId: string): VmCheckRow | null;
	list(): VmCheckRow[];
	/** Replaces the row of the machine. */
	put(row: VmCheckInput): void;
	/**
	 * A failed attempt: status, reason and the time change; the earlier updates, os-release and dpkg status stay (the row
	 * then reads "couldn't reach <vm> · data from <age>"). Without an earlier row, an empty one is made.
	 */
	fail(machineId: string, reason: string, at: number): void;
	delete(machineId: string): void;
	/** The stored dpkg status, gunzipped. */
	dpkgStatus(machineId: string): Buffer | null;
}

type Selected = Omit<typeof maintVmCheck.$inferSelect, "dpkgStatus">;

const COLUMNS = {
	machineId: maintVmCheck.machineId,
	collectedAt: maintVmCheck.collectedAt,
	dataAt: maintVmCheck.dataAt,
	status: maintVmCheck.status,
	reason: maintVmCheck.reason,
	osRelease: maintVmCheck.osRelease,
	listsAgeMs: maintVmCheck.listsAgeMs,
	updates: maintVmCheck.updates,
	rebootRequired: maintVmCheck.rebootRequired,
};

function toRow(row: Selected): VmCheckRow {
	return {
		machineId: row.machineId,
		collectedAt: row.collectedAt,
		dataAt: row.dataAt,
		status: row.status as VmCheckStatus,
		reason: row.reason,
		osRelease: row.osRelease,
		listsAgeMs: row.listsAgeMs,
		updates: row.updates as AptPackage[],
		rebootRequired: row.rebootRequired,
	};
}

export function createVmStore(db: Db): VmStore {
	return {
		get(machineId) {
			const row = db
				.select(COLUMNS)
				.from(maintVmCheck)
				.where(eq(maintVmCheck.machineId, machineId))
				.get();
			return row ? toRow(row) : null;
		},
		list() {
			return db.select(COLUMNS).from(maintVmCheck).all().map(toRow);
		},
		put(input) {
			const { dpkgStatus, ...row } = input;
			const values = {
				machineId: row.machineId,
				collectedAt: row.collectedAt,
				dataAt: row.dataAt,
				status: row.status,
				reason: row.reason,
				osRelease: row.osRelease,
				listsAgeMs: row.listsAgeMs,
				updates: row.updates,
				rebootRequired: row.rebootRequired,
			};
			const blob =
				dpkgStatus === undefined
					? undefined
					: { dpkgStatus: dpkgStatus === null ? null : gzipSync(dpkgStatus) };
			db.insert(maintVmCheck)
				.values({ ...values, ...blob })
				.onConflictDoUpdate({
					target: maintVmCheck.machineId,
					set: { ...values, ...blob },
				})
				.run();
		},
		fail(machineId, reason, at) {
			const failed = {
				collectedAt: at,
				status: "failed" as const,
				reason: reason.slice(0, 300),
			};
			db.insert(maintVmCheck)
				.values({ machineId, ...failed, updates: [] })
				.onConflictDoUpdate({ target: maintVmCheck.machineId, set: failed })
				.run();
		},
		delete(machineId) {
			db.delete(maintVmCheck)
				.where(eq(maintVmCheck.machineId, machineId))
				.run();
		},
		dpkgStatus(machineId) {
			const row = db
				.select({ dpkgStatus: maintVmCheck.dpkgStatus })
				.from(maintVmCheck)
				.where(eq(maintVmCheck.machineId, machineId))
				.get();
			return row?.dpkgStatus
				? gunzipSync(row.dpkgStatus, { maxOutputLength: 16 * 1024 * 1024 })
				: null;
		},
	};
}
