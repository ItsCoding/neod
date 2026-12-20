import { randomBytes } from "node:crypto";
import {
	EpochMs,
	type HostKeyFingerprint,
	ScanEntry,
	ScanFound,
	type ServerId,
	ServerRights,
} from "@neo/shared";
import { asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { backupServer } from "../../db/schema.js";

type Row = typeof backupServer.$inferSelect;

/** The newest scan as it is stored: when, why it failed (the list is then the one of the scan before) and what the server had. */
export const StoredScan = z.strictObject({
	at: EpochMs,
	error: z.string().max(500).nullable(),
	/** What that scan could not read in full (containers docker would not inspect), told by name; absent when nothing. */
	warning: z.string().max(500).nullable().optional(),
	found: z.array(ScanFound).max(500),
});
export type StoredScan = z.infer<typeof StoredScan>;

export interface HostKeyRecord {
	type: string;
	fingerprint: string;
	/** `type base64`, as a known_hosts line holds it. */
	key: string;
}

export interface ServerRecord {
	id: ServerId;
	name: string;
	address: string;
	port: number;
	user: string;
	hostKey: HostKeyRecord | null;
	system: string | null;
	rights: ServerRights | null;
	lastTest: { at: number; ok: boolean; error: string | null } | null;
	scan: StoredScan | null;
	/** What the owner chose not to back up. */
	ignored: ScanEntry[];
	createdAt: number;
	updatedAt: number;
}

const recordOf = (row: Row): ServerRecord => {
	const rights = ServerRights.safeParse(row.rights);
	const last = row.lastTest as
		| { at?: unknown; ok?: unknown; error?: unknown }
		| null
		| undefined;
	const scan = StoredScan.safeParse(row.lastScan);
	const ignored = z.array(ScanEntry).safeParse(row.scanIgnored);
	return {
		id: row.id as ServerId,
		name: row.name,
		address: row.address,
		port: row.port,
		user: row.user,
		hostKey:
			row.hostKey && row.hostKeyType && row.hostKeyFingerprint
				? {
						type: row.hostKeyType,
						fingerprint: row.hostKeyFingerprint,
						key: row.hostKey,
					}
				: null,
		system: row.system,
		rights: rights.success ? rights.data : null,
		lastTest:
			last && typeof last.at === "number" && typeof last.ok === "boolean"
				? {
						at: last.at,
						ok: last.ok,
						error: typeof last.error === "string" ? last.error : null,
					}
				: null,
		scan: scan.success ? scan.data : null,
		ignored: ignored.success ? ignored.data : [],
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
	};
};

/** `backup_server`. */
export class ServerStore {
	constructor(private readonly db: Db) {}

	newId(): ServerId {
		return `srv-${randomBytes(6).toString("hex")}` as ServerId;
	}

	list(): ServerRecord[] {
		return this.db
			.select()
			.from(backupServer)
			.orderBy(
				asc(sql`${backupServer.name} COLLATE NOCASE`),
				asc(backupServer.id),
			)
			.all()
			.map(recordOf);
	}

	get(id: string): ServerRecord | undefined {
		const row = this.db
			.select()
			.from(backupServer)
			.where(eq(backupServer.id, id))
			.get();
		return row ? recordOf(row) : undefined;
	}

	byName(name: string): ServerRecord | undefined {
		const row = this.db
			.select()
			.from(backupServer)
			.where(sql`${backupServer.name} = ${name} COLLATE NOCASE`)
			.get();
		return row ? recordOf(row) : undefined;
	}

	insert(input: {
		id: ServerId;
		name: string;
		address: string;
		port: number;
		user: string;
		hostKey: HostKeyRecord | null;
		now: number;
	}): void {
		this.db
			.insert(backupServer)
			.values({
				id: input.id,
				name: input.name,
				address: input.address,
				port: input.port,
				user: input.user,
				hostKeyType: input.hostKey?.type ?? null,
				hostKeyFingerprint: input.hostKey?.fingerprint ?? null,
				hostKey: input.hostKey?.key ?? null,
				createdAt: input.now,
				updatedAt: input.now,
			})
			.run();
	}

	update(
		id: string,
		patch: {
			name?: string;
			address?: string;
			port?: number;
			user?: string;
			hostKey?: HostKeyRecord | null;
			system?: string | null;
			rights?: ServerRights | null;
			lastTest?: ServerRecord["lastTest"];
			scan?: StoredScan | null;
			ignored?: ScanEntry[];
		},
		now: number,
	): void {
		const set: Partial<typeof backupServer.$inferInsert> = { updatedAt: now };
		if (patch.name !== undefined) set.name = patch.name;
		if (patch.address !== undefined) set.address = patch.address;
		if (patch.port !== undefined) set.port = patch.port;
		if (patch.user !== undefined) set.user = patch.user;
		if (patch.hostKey !== undefined) {
			set.hostKeyType = patch.hostKey?.type ?? null;
			set.hostKeyFingerprint = patch.hostKey?.fingerprint ?? null;
			set.hostKey = patch.hostKey?.key ?? null;
		}
		if (patch.system !== undefined) set.system = patch.system;
		if (patch.rights !== undefined) set.rights = patch.rights;
		if (patch.lastTest !== undefined) set.lastTest = patch.lastTest;
		if (patch.scan !== undefined) set.lastScan = patch.scan;
		if (patch.ignored !== undefined)
			set.scanIgnored = patch.ignored.length > 0 ? patch.ignored : null;
		this.db.update(backupServer).set(set).where(eq(backupServer.id, id)).run();
	}

	remove(id: string): void {
		this.db.delete(backupServer).where(eq(backupServer.id, id)).run();
	}
}

export type { HostKeyFingerprint };
