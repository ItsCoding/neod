import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DROP_SETTINGS, type DropSettings } from "@neo/shared";
import { RateLimiter } from "../auth/ratelimit.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { SecretStore } from "../secrets/store.js";
import { DropAddresses } from "./addresses.js";
import { DropCleanup } from "./cleanup.js";
import { DropDevices } from "./devices.js";
import { DropEvents } from "./events.js";
import { DropItems } from "./items.js";
import { DropLinks } from "./links.js";
import { DropRooms } from "./rooms.js";
import { DropStorage } from "./storage.js";
import { DropUploads } from "./uploads.js";

// A Drop module over a temporary folder and an in-memory database, for the tests of the Drop files. Not used by the server.

export interface DropHarness {
	dir: string;
	root: string;
	/** Where uploads are staged (local disk, outside the root). */
	staging: string;
	db: Db;
	settings: DropSettings;
	events: DropEvents;
	storage: DropStorage;
	uploads: DropUploads;
	items: DropItems;
	links: DropLinks;
	rooms: DropRooms;
	devices: DropDevices;
	dropCleanup: DropCleanup;
	/** What the staging disk reports as free (a test lowers it). */
	free: { value: number };
	/** The sessions `devices` treats as live. */
	liveSessions: Set<string>;
	now: { value: number };
	cleanup(): Promise<void>;
}

export function makeDrop(
	overrides: Partial<DropSettings> = {},
	options: { inlineBytes?: number } = {},
): DropHarness {
	const dir = mkdtempSync(join(tmpdir(), "neo-drop-"));
	const db = openDb(":memory:");
	runMigrations(db);
	const settings: DropSettings = {
		...structuredClone(DEFAULT_DROP_SETTINGS),
		...overrides,
	};
	const now = { value: 1_000_000 };
	const free = { value: 1e15 };
	const clock = () => now.value;
	const events = new DropEvents();
	const root = join(dir, "drop");
	const staging = `${root}-staging`;
	const storage = new DropStorage({
		db,
		settings: () => settings,
		storage: {
			ensureMounted: async () => {},
			pathOf: (share, sub = "") => join(dir, "nas", share, sub),
		},
		localRoot: root,
		stagingRoot: staging,
		stateRoot: dir,
		freeBytes: async () => free.value,
		stateLockConf: join(dir, "no-state-lock"),
		clock,
	});
	const uploads = new DropUploads({ db, storage, events, clock });
	const liveSessions = new Set<string>();
	const devices = new DropDevices({
		db,
		events,
		isActive: (id) => liveSessions.has(id),
		clock,
	});
	const items = new DropItems({
		db,
		storage,
		events,
		clock,
		sendsOf: (ids) => devices.sendsOf(ids),
	});
	// as the wiring does: one password limit over links and rooms
	const limiter = new RateLimiter(5, 15 * 60 * 1000);
	const targetLimiter = new RateLimiter(5, 15 * 60 * 1000);
	const addresses = new DropAddresses(
		new SecretStore(db, Buffer.alloc(32, 3), clock),
	);
	const links = new DropLinks({
		addresses,
		limiter,
		linkLimiter: targetLimiter,
		db,
		items,
		uploads,
		settings: () => settings,
		clock,
		events,
		inlineBytes: options.inlineBytes,
	});
	const keeps = (itemId: string): boolean =>
		links.handsOut(itemId) || devices.waitsFor(itemId);
	const rooms = new DropRooms({
		keeps,
		addresses,
		limiter,
		roomLimiter: targetLimiter,
		db,
		items,
		uploads,
		events,
		settings: () => settings,
		clock,
	});
	const dropCleanup = new DropCleanup({
		before: (now) => {
			rooms.holdEnded(now);
			links.holdEnded(now);
		},
		keeps,
		hooks: [
			{
				name: "guest uploads",
				run: async () => {
					await uploads.releaseIdle();
					return 0;
				},
			},
			{ name: "frozen copies", run: () => links.sweepFrozen() },
			{ name: "rooms", run: (now) => rooms.sweep(now) },
			{
				name: "ended",
				run: async (now) =>
					links.forgetEnded(now) + (await rooms.forgetEnded(now)),
			},
			{
				name: "addresses",
				run: async () => links.sweepAddresses() + rooms.sweepAddresses(),
			},
		],
		db,
		storage,
		items,
		uploads,
		isActive: (id) => liveSessions.has(id),
		clock,
	});
	return {
		dir,
		root,
		staging,
		db,
		settings,
		events,
		storage,
		uploads,
		items,
		links,
		rooms,
		devices,
		dropCleanup,
		free,
		liveSessions,
		now,
		async cleanup() {
			rooms.stop();
			await storage.close();
			db.$client.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export const sha256 = (data: Uint8Array | string): string =>
	createHash("sha256").update(data).digest("hex");

/** A request body made of pieces of `data` of `size` bytes each. */
export async function* pieces(
	data: Uint8Array,
	size = 64 * 1024,
): AsyncGenerator<Uint8Array> {
	for (let at = 0; at < data.length; at += size) {
		yield data.subarray(at, Math.min(data.length, at + size));
	}
}
