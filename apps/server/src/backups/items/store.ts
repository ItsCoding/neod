import {
	DEFAULT_RETENTION,
	GroupSchedule,
	type ItemDefaults,
	stackItemId,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/open.js";
import { backupItem, setting } from "../../db/schema.js";

type Row = typeof backupItem.$inferSelect;
export type ItemRow = Row;

/** `backup_item`: neo, folders of this host, other servers, and the overlay (own switch, own schedule) of a stack. */
export class ItemStore {
	constructor(private readonly db: Db) {}

	all(): Row[] {
		return this.db.select().from(backupItem).all();
	}

	byKind(kind: string): Row[] {
		return this.db
			.select()
			.from(backupItem)
			.where(eq(backupItem.kind, kind))
			.orderBy(backupItem.createdAt, backupItem.id)
			.all();
	}

	get(id: string): Row | undefined {
		return this.db.select().from(backupItem).where(eq(backupItem.id, id)).get();
	}

	insert(row: {
		id: string;
		kind: string;
		ref?: string | null;
		name: string;
		enabled?: boolean;
		schedule?: GroupSchedule | null;
		config: unknown;
		now: number;
	}): void {
		this.db
			.insert(backupItem)
			.values({
				id: row.id,
				kind: row.kind,
				ref: row.ref ?? null,
				name: row.name,
				enabled: row.enabled ?? true,
				schedule: row.schedule ?? null,
				config: row.config,
				createdAt: row.now,
				updatedAt: row.now,
			})
			.run();
	}

	update(
		id: string,
		patch: Partial<Pick<Row, "name" | "enabled" | "schedule" | "config">>,
		now: number,
	): void {
		this.db
			.update(backupItem)
			.set({ ...patch, updatedAt: now })
			.where(eq(backupItem.id, id))
			.run();
	}

	remove(id: string): void {
		this.db.delete(backupItem).where(eq(backupItem.id, id)).run();
	}

	// ---- the overlay of a stack ----

	overlay(stackId: string): Row | undefined {
		return this.get(stackItemId(stackId));
	}

	/** The stack's own switch and/or schedule; the row is made when the owner first changes either. */
	setOverlay(
		stackId: string,
		stackName: string,
		patch: { enabled?: boolean; schedule?: GroupSchedule | null },
		now: number,
	): void {
		const id = stackItemId(stackId);
		const row = this.get(id);
		if (!row) {
			this.insert({
				id,
				kind: "stack",
				ref: stackId,
				name: stackName,
				enabled: patch.enabled ?? true,
				schedule: patch.schedule ?? null,
				config: {},
				now,
			});
			return;
		}
		this.update(
			id,
			{
				name: stackName,
				...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
				...(patch.schedule !== undefined ? { schedule: patch.schedule } : {}),
			},
			now,
		);
	}

	removeOverlay(stackId: string): void {
		this.remove(stackItemId(stackId));
	}
}

// ---- defaults of the groups the items layer owns (neo, folders and servers) ----

const DEFAULTS_KEY = "backups.items.defaults";

/** Spec section 8 item 12: neo's own backup runs daily at 02:30 and keeps 7 daily, 4 weekly, 6 monthly. */
export const DEFAULT_NEO_SCHEDULE: GroupSchedule = {
	at: "02:30",
	days: [],
	retention: { ...DEFAULT_RETENTION },
};
/** Folders and other servers start with the stack numbers (section 8 item 6). */
export const DEFAULT_FOLDERS_SERVERS_SCHEDULE: GroupSchedule = {
	at: "02:30",
	days: [],
	retention: { ...DEFAULT_RETENTION },
};

type OwnDefaults = Pick<ItemDefaults, "neo" | "folders-servers">;

export function readOwnDefaults(db: Db): OwnDefaults {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, DEFAULTS_KEY))
		.get();
	const value = (row?.value ?? {}) as Record<string, unknown>;
	const neo = GroupSchedule.safeParse(value.neo);
	const both = GroupSchedule.safeParse(value["folders-servers"]);
	return {
		neo: neo.success ? neo.data : structuredClone(DEFAULT_NEO_SCHEDULE),
		"folders-servers": both.success
			? both.data
			: structuredClone(DEFAULT_FOLDERS_SERVERS_SCHEDULE),
	};
}

/** When the items layer's own defaults were last saved (an item that follows them waits for the next planned time after it). */
export function ownDefaultsSavedAt(db: Db): number {
	return (
		db.select().from(setting).where(eq(setting.key, DEFAULTS_KEY)).get()
			?.updatedAt ?? 0
	);
}

export function writeOwnDefaults(
	db: Db,
	group: "neo" | "folders-servers",
	schedule: GroupSchedule,
	now: number,
): void {
	const next = {
		...readOwnDefaults(db),
		[group]: GroupSchedule.parse(schedule),
	};
	db.insert(setting)
		.values({ key: DEFAULTS_KEY, value: next, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: next, updatedAt: now },
		})
		.run();
}

/** The own schedule a row holds, or null (defaults) when it holds none or something unreadable. */
export function ownScheduleOf(
	row: Pick<Row, "schedule">,
): GroupSchedule | null {
	if (row.schedule === null || row.schedule === undefined) return null;
	const parsed = GroupSchedule.safeParse(row.schedule);
	return parsed.success ? parsed.data : null;
}
