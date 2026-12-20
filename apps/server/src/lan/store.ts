import { isIPv4, isIPv6 } from "node:net";
import {
	type LanAutoSource,
	type LanDeviceKind,
	LanMac,
	type LanPresence,
	MAX_LAN_DEVICES,
	normalizeMac,
	type PresenceInterval,
} from "@neo/shared";
import {
	and,
	asc,
	count,
	desc,
	eq,
	gt,
	isNotNull,
	isNull,
	lt,
	or,
	sql,
} from "drizzle-orm";
import type { Db } from "../db/open.js";
import { lanDevice, lanPresence } from "../db/schema.js";
import { isPrivateMac } from "./mac.js";
import { makerOf } from "./oui.js";
import { clearGraph, readGraph, writeGraph } from "./settings.js";

// Persistence of the LAN devices (`lan_device`) and when they were online (`lan_presence`). Reads never write. Whatever the
// service learns is written in its rounds; prune keeps the tables inside the caps.

const DAY = 86_400_000;
export const PRESENCE_RETENTION_MS = 30 * DAY;
export const UNSEEN_RETENTION_MS = 90 * DAY;
export const MAX_PRESENCE_ROWS = 200_000;
export const MAX_IPV6 = 4;
/** Positions of nodes that are not devices (VMs, networks, peers): a cap against ids made up one after the other. */
export const MAX_GRAPH_POSITIONS = 500;
/** The newest intervals `presenceOf` hands out. */
export const MAX_PRESENCE_INTERVALS = 1000;

type Row = typeof lanDevice.$inferSelect;

export interface StoredDevice {
	mac: string;
	name: string | null;
	autoName: string | null;
	autoSource: LanAutoSource | null;
	maker: string | null;
	kind: LanDeviceKind | null;
	note: string | null;
	pinned: boolean;
	manual: boolean;
	known: boolean;
	privateMac: boolean;
	firstSeen: number;
	lastSeen: number | null;
	ipv4: string | null;
	ipv6: string[];
	graphX: number | null;
	graphY: number | null;
	namesCheckedAt: number | null;
}

const toStored = (row: Row): StoredDevice => ({
	mac: row.mac,
	name: row.name,
	autoName: row.autoName,
	autoSource: row.autoSource,
	maker: row.maker,
	kind: row.kind,
	note: row.note,
	pinned: row.pinned,
	manual: row.manual,
	known: row.known,
	privateMac: row.privateMac,
	firstSeen: row.firstSeen,
	lastSeen: row.lastSeen,
	ipv4: row.lastIpv4,
	ipv6: row.ipv6 ?? [],
	graphX: row.graphX,
	graphY: row.graphY,
	namesCheckedAt: row.namesCheckedAt,
});

/** Not pinned, not named by the owner and not added by hand: the devices that retention and the cap may remove. */
const unprotected = and(
	eq(lanDevice.pinned, false),
	eq(lanDevice.manual, false),
	isNull(lanDevice.name),
);

export function listDevices(db: Db): StoredDevice[] {
	return db
		.select()
		.from(lanDevice)
		.orderBy(asc(lanDevice.mac))
		.all()
		.map(toStored);
}

export function getDevice(db: Db, mac: string): StoredDevice | null {
	const row = db.select().from(lanDevice).where(eq(lanDevice.mac, mac)).get();
	return row ? toStored(row) : null;
}

export function countDevices(db: Db): number {
	return db.select({ n: count() }).from(lanDevice).get()?.n ?? 0;
}

export interface SeenRow {
	mac: string;
	ipv4?: string | null;
	ipv6?: string[];
	at: number;
}

/** Drops the oldest-seen device that retention may remove; false when every device is protected. */
function evictOldest(db: Db): boolean {
	const victim = db
		.select({ mac: lanDevice.mac })
		.from(lanDevice)
		.where(unprotected)
		.orderBy(sql`coalesce(${lanDevice.lastSeen}, ${lanDevice.firstSeen})`)
		.limit(1)
		.get();
	if (!victim) return false;
	removeRows(db, victim.mac);
	return true;
}

function removeRows(db: Db, mac: string): void {
	db.delete(lanPresence).where(eq(lanPresence.mac, mac)).run();
	db.delete(lanDevice).where(eq(lanDevice.mac, mac)).run();
}

/**
 * Records sightings: new MACs get a row (`known` while the learning period runs), known ones get a later `lastSeen`, the
 * address they answered from and their IPv6 addresses (the 4 newest). At the device cap the oldest unprotected device makes
 * room; when every device is protected a new one is not stored. Returns the MACs that were new.
 */
export function upsertSeen(
	db: Db,
	rows: SeenRow[],
	learning: boolean,
): { created: string[] } {
	const created: string[] = [];
	db.transaction((tx) => {
		let total = countDevices(tx as unknown as Db);
		for (const seen of rows) {
			const parsed = LanMac.safeParse(seen.mac);
			if (!parsed.success) continue;
			const mac = parsed.data;
			const ipv4 = seen.ipv4 && isIPv4(seen.ipv4) ? seen.ipv4 : null;
			const ipv6 = (seen.ipv6 ?? []).filter((a) => a.length <= 45 && isIPv6(a));
			const existing = tx
				.select()
				.from(lanDevice)
				.where(eq(lanDevice.mac, mac))
				.get();
			if (existing) {
				const merged = [...new Set([...ipv6, ...(existing.ipv6 ?? [])])].slice(
					0,
					MAX_IPV6,
				);
				tx.update(lanDevice)
					.set({
						lastSeen: Math.max(existing.lastSeen ?? 0, seen.at),
						lastIpv4: ipv4 ?? existing.lastIpv4,
						ipv6: merged,
					})
					.where(eq(lanDevice.mac, mac))
					.run();
				continue;
			}
			if (total >= MAX_LAN_DEVICES) {
				if (!evictOldest(tx as unknown as Db)) continue;
				total -= 1;
			}
			tx.insert(lanDevice)
				.values({
					mac,
					maker: makerOf(mac),
					known: learning,
					privateMac: isPrivateMac(mac),
					firstSeen: seen.at,
					lastSeen: seen.at,
					lastIpv4: ipv4,
					ipv6: ipv6.slice(0, MAX_IPV6),
				})
				.run();
			total += 1;
			created.push(mac);
		}
	});
	return { created };
}

/**
 * Opens an interval for a device that came online and closes the open one of a device that went offline. A MAC that is not a
 * stored device (refused at the cap, evicted) gets no interval: the rows would have no device.
 */
export function applyChanges(
	db: Db,
	changes: { mac: string; online: boolean; at: number }[],
): void {
	db.transaction((tx) => {
		for (const change of changes) {
			const stored = tx
				.select({ mac: lanDevice.mac })
				.from(lanDevice)
				.where(eq(lanDevice.mac, change.mac))
				.get();
			if (!stored) continue;
			const open = tx
				.select({ id: lanPresence.id, from: lanPresence.from })
				.from(lanPresence)
				.where(and(eq(lanPresence.mac, change.mac), isNull(lanPresence.to)))
				.get();
			if (change.online) {
				if (!open)
					tx.insert(lanPresence)
						.values({ mac: change.mac, from: change.at })
						.run();
			} else if (open) {
				tx.update(lanPresence)
					.set({ to: Math.max(open.from, change.at) })
					.where(eq(lanPresence.id, open.id))
					.run();
			}
		}
	});
}

/** Closes every open interval at `at` (the last heartbeat) when neo starts. */
export function closeOpen(db: Db, at: number): void {
	db.update(lanPresence)
		.set({ to: sql`max(${lanPresence.from}, ${at})` })
		.where(isNull(lanPresence.to))
		.run();
}

/** The MACs of every stored device. */
export function storedMacs(db: Db): Set<string> {
	return new Set(
		db
			.select({ mac: lanDevice.mac })
			.from(lanDevice)
			.all()
			.map((r) => r.mac),
	);
}

/** The MACs with an open interval. */
export function openMacs(db: Db): string[] {
	return db
		.select({ mac: lanPresence.mac })
		.from(lanPresence)
		.where(isNull(lanPresence.to))
		.all()
		.map((r) => r.mac);
}

export function addManual(
	db: Db,
	input: { mac: string; name: string; kind?: LanDeviceKind; note?: string },
	now: number,
): StoredDevice | null {
	if (getDevice(db, input.mac)) return null;
	db.insert(lanDevice)
		.values({
			mac: input.mac,
			name: input.name,
			maker: makerOf(input.mac),
			kind: input.kind ?? null,
			note: input.note ?? null,
			manual: true,
			known: true,
			privateMac: isPrivateMac(input.mac),
			firstSeen: now,
		})
		.run();
	return getDevice(db, input.mac);
}

export interface DevicePatch {
	mac: string;
	/** null or "" clears the owner's name. */
	name?: string | null;
	kind?: LanDeviceKind | null;
	note?: string | null;
	pinned?: boolean;
	known?: boolean;
}

/** Applies what is given; null when the device does not exist. */
export function updateDevice(db: Db, patch: DevicePatch): StoredDevice | null {
	if (!getDevice(db, patch.mac)) return null;
	const set: Partial<typeof lanDevice.$inferInsert> = {};
	if (patch.name !== undefined) set.name = patch.name?.trim() || null;
	if (patch.kind !== undefined) set.kind = patch.kind;
	if (patch.note !== undefined) set.note = patch.note?.trim() || null;
	if (patch.pinned !== undefined) set.pinned = patch.pinned;
	if (patch.known !== undefined) set.known = patch.known;
	if (Object.keys(set).length > 0)
		db.update(lanDevice).set(set).where(eq(lanDevice.mac, patch.mac)).run();
	return getDevice(db, patch.mac);
}

/** A device the owner added, or one that is offline, can go; an online auto device cannot (it would be back next round). */
export function removeDevice(
	db: Db,
	mac: string,
	online: boolean,
): "removed" | "missing" | "online" {
	const device = getDevice(db, mac);
	if (!device) return "missing";
	if (online && !device.manual) return "online";
	db.transaction((tx) => removeRows(tx as unknown as Db, mac));
	return "removed";
}

/** Keeps the name found on the network (a lookup that finds nothing keeps the old one) and when it was looked for. */
export function setAutoName(
	db: Db,
	mac: string,
	found: { name: string; source: LanAutoSource } | null,
	now: number,
): void {
	db.update(lanDevice)
		.set(
			found
				? {
						autoName: found.name,
						autoSource: found.source,
						namesCheckedAt: now,
					}
				: { namesCheckedAt: now },
		)
		.where(eq(lanDevice.mac, mac))
		.run();
}

/**
 * Devices with an address whose name was never looked up or not for a day, never-looked-up first. `accept` is applied before
 * the limit, so devices that cannot be looked up now (offline, neo machines) do not take the slots of those that can.
 */
export function namesDue(
	db: Db,
	now: number,
	limit: number,
	accept: (x: { mac: string; ipv4: string }) => boolean = () => true,
): { mac: string; ipv4: string }[] {
	return db
		.select({ mac: lanDevice.mac, ipv4: lanDevice.lastIpv4 })
		.from(lanDevice)
		.where(
			and(
				isNotNull(lanDevice.lastIpv4),
				or(
					isNull(lanDevice.namesCheckedAt),
					lt(lanDevice.namesCheckedAt, now - DAY),
				),
			),
		)
		.orderBy(
			sql`${lanDevice.namesCheckedAt} is not null`,
			asc(lanDevice.namesCheckedAt),
		)
		.all()
		.flatMap((r) => (r.ipv4 ? [{ mac: r.mac, ipv4: r.ipv4 }] : []))
		.filter(accept)
		.slice(0, limit);
}

/**
 * The intervals of a device since `sinceMs` (clipped to it), newest last, and its uptime: online time over the time observed
 * since the device was first seen, both inside the window.
 */
export function presenceOf(
	db: Db,
	mac: string,
	sinceMs: number,
	now: number,
): LanPresence {
	const device = getDevice(db, mac);
	const rows = db
		.select()
		.from(lanPresence)
		.where(
			and(
				eq(lanPresence.mac, mac),
				or(isNull(lanPresence.to), gt(lanPresence.to, sinceMs)),
			),
		)
		.orderBy(desc(lanPresence.from))
		.limit(MAX_PRESENCE_INTERVALS)
		.all()
		.reverse();
	const intervals: PresenceInterval[] = rows.map((r) => ({
		from: Math.max(r.from, sinceMs),
		to: r.to,
	}));
	if (!device) return { intervals, uptime: null };
	const start = Math.max(sinceMs, device.firstSeen);
	const observed = now - start;
	if (observed <= 0) return { intervals, uptime: null };
	let online = 0;
	for (const iv of intervals) {
		const from = Math.max(iv.from, start);
		const to = Math.min(iv.to ?? now, now);
		if (to > from) online += to - from;
	}
	return { intervals, uptime: Math.min(1, online / observed) };
}

export interface PruneResult {
	presence: number;
	devices: number;
}

/**
 * Presence older than 30 days, auto devices unseen for 90 days, then the caps (2000 devices, 200 000 presence rows), oldest
 * first. Pinned, named and added-by-hand devices stay, and so does an open interval.
 */
export function prune(db: Db, now: number): PruneResult {
	let presence = 0;
	let devices = 0;
	db.transaction((tx) => {
		const t = tx as unknown as Db;
		presence += tx
			.delete(lanPresence)
			.where(
				and(
					isNotNull(lanPresence.to),
					lt(lanPresence.to, now - PRESENCE_RETENTION_MS),
				),
			)
			.run().changes;

		const cutoff = now - UNSEEN_RETENTION_MS;
		const gone = tx
			.select({ mac: lanDevice.mac })
			.from(lanDevice)
			.where(
				and(
					unprotected,
					sql`coalesce(${lanDevice.lastSeen}, ${lanDevice.firstSeen}) < ${cutoff}`,
				),
			)
			.all();
		for (const { mac } of gone) removeRows(t, mac);
		devices += gone.length;

		let over = countDevices(t) - MAX_LAN_DEVICES;
		while (over > 0 && evictOldest(t)) {
			over -= 1;
			devices += 1;
		}

		const rows = tx.select({ n: count() }).from(lanPresence).get()?.n ?? 0;
		if (rows > MAX_PRESENCE_ROWS) {
			const cut = tx
				.select({ id: lanPresence.id })
				.from(lanPresence)
				.where(isNotNull(lanPresence.to))
				.orderBy(asc(lanPresence.from))
				.limit(rows - MAX_PRESENCE_ROWS)
				.all()
				.map((r) => r.id);
			// A chunk at a time: SQLite caps the number of host parameters of one statement.
			for (let i = 0; i < cut.length; i += 500)
				presence += tx
					.delete(lanPresence)
					.where(
						sql`${lanPresence.id} in (${sql.join(cut.slice(i, i + 500), sql`, `)})`,
					)
					.run().changes;
		}
	});
	return { presence, devices };
}

/** The place of a graph node: a device's lives on the device, any other node's in the `lan.graph` setting. */
export function setPosition(
	db: Db,
	id: string,
	x: number,
	y: number,
	now: number,
): boolean {
	if (id.startsWith("device:")) {
		const mac = normalizeMac(id.slice("device:".length));
		if (!mac) return false;
		return (
			db
				.update(lanDevice)
				.set({ graphX: x, graphY: y })
				.where(eq(lanDevice.mac, mac))
				.run().changes > 0
		);
	}
	const graph = readGraph(db);
	if (!(id in graph) && Object.keys(graph).length >= MAX_GRAPH_POSITIONS)
		return false;
	writeGraph(db, { ...graph, [id]: { x, y } }, now);
	return true;
}

/** Forgets every position: devices and other nodes go back to the automatic layout. */
export function resetPositions(db: Db): void {
	db.update(lanDevice).set({ graphX: null, graphY: null }).run();
	clearGraph(db);
}
