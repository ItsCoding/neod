import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { runMigrations } from "./migrate.js";
import { openDb } from "./open.js";
import { diskImage, machineFirstStart, machineOrigin } from "./schema.js";

// The tables of the library's disk images. Found by tag, so a renumber changes the file name and the journal only.
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const { entries } = JSON.parse(
	readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const at = entries.findIndex((e) => e.tag.endsWith("_disk_images"));

const image = {
	box: "local",
	name: "debian-13.qcow2",
	format: "qcow2",
	compressed: false,
	virtualBytes: 3_221_225_472,
	fileBytes: 400_000_000,
	sha256: null,
	origin: "ready",
	originRef: "debian-13",
	makerDate: "2026-12-29",
	checkedAt: 1,
	seenBytes: 3_221_225_472,
	seenMtime: 2,
} as const;
const origin = {
	machineUuid: "11111111-2222-4333-8444-555555555555",
	imageBox: "local",
	imagePool: "neo-iso",
	imageName: image.name,
	madeAt: 3,
};
const start = {
	machineUuid: origin.machineUuid,
	box: "local",
	kind: "first",
	way: "cloud-init",
	state: "waiting",
	source: null,
	user: "demo",
	instance: origin.machineUuid,
	createdAt: 4,
	givenAt: null,
	doneAt: null,
	reason: null,
	ranMs: 0,
	runs: 0,
	restartedAt: null,
	cdMissing: false,
} as const;

describe("migration disk_images", () => {
	test("is in the journal after the data of apps, and every `when` is greater than the one before", () => {
		expect(at).toBeGreaterThan(
			entries.findIndex((e) => e.tag.endsWith("_stack_data")),
		);
		expect(entries[at]?.idx).toBe(at);
		for (let i = 1; i < entries.length; i += 1)
			expect(entries[i]?.when).toBeGreaterThan(entries[i - 1]?.when ?? 0);
	});

	test("makes the tables the schema reads; its statements run again without a change", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.insert(diskImage).values(image).run();
		db.insert(machineOrigin).values(origin).run();
		db.insert(machineFirstStart).values(start).run();
		const sql = readFileSync(
			join(drizzleDir, `${entries[at]?.tag}.sql`),
			"utf8",
		);
		for (const statement of sql.split("--> statement-breakpoint"))
			db.$client.exec(statement);
		expect(db.select().from(diskImage).all()).toEqual([image]);
		expect(db.select().from(machineOrigin).all()).toEqual([origin]);
		expect(db.select().from(machineFirstStart).all()).toEqual([start]);
	});

	test("one row for each file of a box: two boxes may have an image of one name", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.insert(diskImage).values(image).run();
		db.insert(diskImage)
			.values({ ...image, box: "aaaaaaaaaaaa" })
			.run();
		expect(() => db.insert(diskImage).values(image).run()).toThrow();
	});
});
