import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DROP_SETTINGS } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DropParts } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { dropLink, dropRoom, sealedSecret } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { writeDropSettings } from "../settings/drop.js";
import { createDrop } from "./wiring.js";

// The parts as `app.ts` puts them together: what each is given here is what it has on a running neod.

const DAY = 24 * 60 * 60 * 1000;
let dir: string;
let db: Db;
let drop: DropParts;
const now = { value: 1_000_000 };

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-drop-wiring-"));
	db = openDb(":memory:");
	runMigrations(db);
	now.value = 1_000_000;
	writeDropSettings(
		db,
		{ ...DEFAULT_DROP_SETTINGS, publicHostname: "drop.example.test" },
		now.value,
	);
	drop = createDrop({
		db,
		auth: { isActive: () => true },
		clock: () => now.value,
		secrets: new SecretStore(db, Buffer.alloc(32, 9), () => now.value),
		root: join(dir, "drop"),
		stateLockConf: join(dir, "no-state-lock"),
	});
});
afterEach(async () => {
	drop.rooms.stop();
	await drop.storage.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const sealed = () => db.select().from(sealedSecret).all().length;

describe("createDrop", () => {
	test("keeps addresses, removes them when a link or room has run out, and the rows after 30 days", async () => {
		const link = await drop.links.create({ kind: "upload", title: "Trip" });
		const room = await drop.rooms.create({
			title: "Party",
			directAllowed: false,
		});
		expect(drop.links.address(link.link.id)).toEqual({ url: link.url });
		expect(drop.rooms.address(room.room.id)).toEqual({ url: room.url });
		expect(sealed()).toBe(2);
		now.value += 8 * DAY;
		await drop.cleanup.run();
		expect(sealed()).toBe(0);
		expect(db.select().from(dropLink).all()).toHaveLength(1);
		now.value += 30 * DAY;
		await drop.cleanup.run();
		expect(db.select().from(dropLink).all()).toEqual([]);
		expect(db.select().from(dropRoom).all()).toEqual([]);
	});
});
