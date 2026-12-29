import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { importRoom, newestList, recordAfterJob } from "./records.js";
import { convertedRoom } from "./room.js";

const GIB = 2 ** 30;

describe("the newest list of a maker", () => {
	const db = openDb(":memory:");
	runMigrations(db);
	const place = { system: "rocky-9", arch: "x86_64" } as const;
	const fetched = (listAt: number) =>
		recordAfterJob(
			db,
			{ kind: "iso.download", state: "succeeded", result: { listAt } } as never,
			{ name: "rocky.qcow2", ready: place.system, arch: place.arch },
			1,
		);
	test("is kept for each system and processor, and never goes back", () => {
		expect(newestList(db, place)).toBeUndefined();
		fetched(2000);
		fetched(1000);
		expect(newestList(db, place)).toBe(2000);
		expect(newestList(db, { ...place, arch: "aarch64" })).toBeUndefined();
	});
});

describe("the room an import needs", () => {
	test("a checked image: the file, what is in it, and the disk in the pool", () => {
		const record = { virtualBytes: 10 * GIB, fileBytes: GIB };
		expect(
			importRoom({ name: "a.qcow2", capacityBytes: 10 * GIB }, record),
		).toEqual({
			converted: convertedRoom(10 * GIB, GIB),
			staging: GIB + convertedRoom(10 * GIB, GIB),
			all: GIB + 2 * convertedRoom(10 * GIB, GIB),
		});
	});

	test("never more than the disk itself holds", () => {
		const record = { virtualBytes: 2 * GIB, fileBytes: 2 * GIB };
		expect(
			importRoom({ name: "a.raw", capacityBytes: 2 * GIB }, record),
		).toEqual({
			converted: convertedRoom(2 * GIB, 2 * GIB),
			staging: 2 * GIB + convertedRoom(2 * GIB, 2 * GIB),
			all: 2 * GIB + 2 * convertedRoom(2 * GIB, 2 * GIB),
		});
	});

	test("an image nobody checked, or a compressed one, is guessed as before", () => {
		expect(
			importRoom({ name: "a.qcow2", capacityBytes: 2 * GIB }, null).all,
		).toBe(6 * GIB);
		expect(
			importRoom(
				{ name: "a.qcow2.xz", capacityBytes: GIB },
				{ virtualBytes: null, fileBytes: GIB },
			).all,
		).toBe(8 * GIB);
	});
});
