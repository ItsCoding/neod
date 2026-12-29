import {
	existsSync,
	mkdirSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { audit, dropDevice, dropItem, dropUpload } from "../db/schema.js";
import { STALE_DEVICE_MS, STALE_UPLOAD_MS } from "./cleanup.js";
import { type DropHarness, makeDrop, pieces, sha256 } from "./test-support.js";

let h: DropHarness;
const DAY = 86_400_000;
beforeEach(() => {
	h = makeDrop();
});
afterEach(() => h.cleanup());

async function guestFile(name: string, expiresAt: number) {
	const { id } = await h.uploads.begin(
		"link:l1",
		{ name, size: 3, kind: "file" },
		"guest",
	);
	await h.uploads.chunk(
		id,
		"link:l1",
		0,
		pieces(Buffer.from("abc")),
		sha256("abc"),
	);
	return h.uploads.commit(
		id,
		"link:l1",
		{ by: "guest", linkId: "l1" },
		expiresAt,
	);
}

async function ownerFile(name: string) {
	const { id } = await h.uploads.begin(
		"owner",
		{ name, size: 3, kind: "file" },
		"owner",
	);
	await h.uploads.chunk(
		id,
		"owner",
		0,
		pieces(Buffer.from("abc")),
		sha256("abc"),
	);
	return h.uploads.commit(id, "owner", { by: "owner", deviceId: "dev1" }, null);
}

const live = () =>
	h.items
		.list({ limit: 100 })
		.items.map((i) => i.name)
		.sort();

describe("expired guest items", () => {
	test("an expired guest item goes, a kept one and an owner item stay", async () => {
		const t0 = h.now.value;
		const expired = await guestFile("expired.txt", t0 + DAY);
		const kept = await guestFile("kept.txt", t0 + DAY);
		h.items.keep(kept.id);
		const fresh = await guestFile("fresh.txt", t0 + 10 * DAY);
		await ownerFile("mine.txt");
		h.now.value = t0 + 2 * DAY;
		const counts = await h.dropCleanup.run();
		expect(counts.items).toBe(1);
		expect(live()).toEqual(["fresh.txt", "kept.txt", "mine.txt"]);
		expect(existsSync(join(h.root, "items", expired.id))).toBe(false);
		expect(existsSync(join(h.root, "items", fresh.id))).toBe(true);
	});

	test("an item that expires exactly now goes", async () => {
		const t0 = h.now.value;
		await guestFile("edge.txt", t0 + DAY);
		h.now.value = t0 + DAY;
		expect((await h.dropCleanup.run()).items).toBe(1);
	});

	test("an owner item is never touched, however old", async () => {
		const item = await ownerFile("old.txt");
		h.now.value += 400 * DAY;
		const counts = await h.dropCleanup.run();
		expect(counts.items).toBe(0);
		expect(live()).toEqual(["old.txt"]);
		expect(existsSync(join(h.root, "items", item.id))).toBe(true);
	});

	test("an item whose file is already gone is still marked deleted and does not throw", async () => {
		const t0 = h.now.value;
		const expired = await guestFile("lost.txt", t0 + DAY);
		rmSync(join(h.root, "items", expired.id), { recursive: true });
		h.now.value = t0 + 2 * DAY;
		await expect(h.dropCleanup.run()).resolves.toMatchObject({ items: 1 });
		const row = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, expired.id))
			.get();
		expect(row?.deletedAt).toBe(h.now.value);
	});

	test("announces each removal", async () => {
		const t0 = h.now.value;
		const expired = await guestFile("e.txt", t0 + DAY);
		const seen: string[] = [];
		h.events.on("item.removed", (id) => seen.push(id));
		h.now.value = t0 + 2 * DAY;
		await h.dropCleanup.run();
		expect(seen).toEqual([expired.id]);
	});
});

describe("stale uploads", () => {
	test("an upload older than 24 h that was never committed goes, a fresh one stays", async () => {
		const stale = await h.uploads.begin(
			"owner",
			{ name: "stale.bin", size: 10, kind: "file" },
			"owner",
		);
		const staleRow = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, stale.id))
			.get();
		h.now.value += STALE_UPLOAD_MS - 1000;
		const fresh = await h.uploads.begin(
			"owner",
			{ name: "fresh.bin", size: 10, kind: "file" },
			"owner",
		);
		h.now.value += 2000;
		const counts = await h.dropCleanup.run();
		expect(counts.uploads).toBe(1);
		expect(existsSync(staleRow?.stagingDir ?? "")).toBe(false);
		expect(
			h.db
				.select()
				.from(dropUpload)
				.all()
				.map((r) => r.id),
		).toEqual([fresh.id]);
	});

	test("an item folder no row names is swept once it is an hour old, one with a row never", async () => {
		const orphan = join(h.root, "items", "orphan");
		const young = join(h.root, "items", "young");
		const live = join(h.root, "items", "live");
		for (const dir of [orphan, young, live])
			mkdirSync(dir, { recursive: true });
		h.db
			.insert(dropItem)
			.values({
				id: "live",
				kind: "folder",
				name: "live",
				size: 0,
				originBy: "owner",
				createdAt: 1,
				relPath: "items/live",
			})
			.run();
		const old = new Date(Date.now() - 3 * 3_600_000);
		utimesSync(orphan, old, old);
		utimesSync(live, old, old);
		const counts = await h.dropCleanup.run(Date.now());
		expect(counts.orphans).toBe(1);
		expect(existsSync(orphan)).toBe(false);
		expect(existsSync(young)).toBe(true);
		expect(existsSync(live)).toBe(true);
	});

	test("the folder of a copy to the NAS that is still running is not an orphan, however old it looks", async () => {
		const copying = join(h.root, "items", "copying");
		mkdirSync(copying, { recursive: true });
		const old = new Date(Date.now() - 5 * 3_600_000);
		utimesSync(copying, old, old);
		const spy = vi
			.spyOn(h.uploads, "copying")
			.mockImplementation((id) => id === "copying");
		const counts = await h.dropCleanup.run(Date.now());
		expect(counts.orphans).toBe(0);
		expect(existsSync(copying)).toBe(true);
		spy.mockRestore();
		expect((await h.dropCleanup.run(Date.now() + 1)).orphans).toBe(1);
	});

	test("an items folder that is a link makes the step fail and touches nothing outside", async () => {
		const outside = join(h.dir, "outside");
		mkdirSync(join(outside, "vm1"), { recursive: true });
		const old = new Date(Date.now() - 5 * 3_600_000);
		utimesSync(join(outside, "vm1"), old, old);
		mkdirSync(h.root, { recursive: true });
		symlinkSync(outside, join(h.root, "items"));
		const logs: string[] = [];
		const { DropCleanup } = await import("./cleanup.js");
		const cleanup = new DropCleanup({
			db: h.db,
			storage: h.storage,
			items: h.items,
			uploads: h.uploads,
			isActive: () => true,
			clock: () => h.now.value,
			log: (message) => logs.push(message),
		});
		const counts = await cleanup.run(Date.now());
		expect(counts.orphans).toBe(0);
		expect(logs).toContain("drop clean-up failed (orphan items)");
		expect(existsSync(join(outside, "vm1"))).toBe(true);
	});

	test("a staging folder no session knows is swept once it is old", async () => {
		const orphan = join(h.staging, "orphan");
		mkdirSync(orphan, { recursive: true });
		const youngOrphan = join(h.staging, "young");
		mkdirSync(youngOrphan, { recursive: true });
		const old = new Date(h.now.value - 3 * DAY);
		utimesSync(orphan, old, old);
		const counts = await h.dropCleanup.run(Date.now());
		expect(counts.staging).toBeGreaterThanOrEqual(1);
		expect(existsSync(orphan)).toBe(false);
		expect(existsSync(youngOrphan)).toBe(true);
	});
});

describe("item folders on a NAS target", () => {
	const nasRoot = () => join(h.dir, "nas", "media", "drop");
	const old = () => new Date(Date.now() - 3 * DAY);
	beforeEach(() => {
		// the uploads begin now, so a run at Date.now() does not take them for stale ones
		h.now.value = Date.now();
		h.settings.target = { kind: "nas", share: "media", subdir: "drop" };
		mkdirSync(join(h.dir, "nas", "media"), { recursive: true });
	});
	const withLog = async () => {
		const logs: string[] = [];
		const { DropCleanup } = await import("./cleanup.js");
		const cleanup = new DropCleanup({
			db: h.db,
			storage: h.storage,
			items: h.items,
			uploads: h.uploads,
			isActive: () => true,
			clock: () => h.now.value,
			log: (message) => logs.push(message),
		});
		return { cleanup, logs };
	};
	/** An open, complete upload whose commit recorded `itemId` and then stopped (a restart during the copy). */
	async function cutOffCommit(itemId: string) {
		const { id } = await h.uploads.begin(
			"owner",
			{ name: "movie.bin", size: 3, kind: "file" },
			"owner",
		);
		await h.uploads.chunk(
			id,
			"owner",
			0,
			pieces(Buffer.from("abc")),
			sha256("abc"),
		);
		h.db.update(dropUpload).set({ itemId }).where(eq(dropUpload.id, id)).run();
		mkdirSync(join(nasRoot(), "items", itemId), { recursive: true });
		writeFileSync(join(nasRoot(), "items", itemId, "movie.bin"), "a");
		return id;
	}

	test("an old folder neod has no record of survives; it is counted, logged and shown", async () => {
		const planted = join(nasRoot(), "items", "plantedOld");
		mkdirSync(planted, { recursive: true });
		utimesSync(planted, old(), old());
		const { cleanup, logs } = await withLog();
		const counts = await cleanup.run(Date.now());
		expect(counts).toMatchObject({ orphans: 0, unknown: 1 });
		expect(existsSync(planted)).toBe(true);
		expect(logs).toContain(
			"1 unknown folders in Drop's NAS folder, left alone",
		);
		expect(cleanup.unknownFolders()).toBe(1);
		// the same count is not logged again every hour
		await cleanup.run(Date.now());
		expect(logs.filter((m) => m.includes("unknown folders"))).toHaveLength(1);
		// nothing was removed, so nothing is audited
		expect(h.db.select().from(audit).all()).toEqual([]);
	});

	test("the recorded folder of a cut-off copy is removed, and the upload stays open to be committed again", async () => {
		const id = await cutOffCommit("RecordedCopy1");
		const counts = await h.dropCleanup.run(Date.now());
		expect(counts).toMatchObject({ orphans: 1, unknown: 0 });
		expect(existsSync(join(nasRoot(), "items", "RecordedCopy1"))).toBe(false);
		const row = h.db
			.select()
			.from(dropUpload)
			.where(eq(dropUpload.id, id))
			.get();
		expect(row).toMatchObject({ committedAt: null, itemId: null });
		const item = await h.uploads.commit(
			id,
			"owner",
			{ by: "owner", deviceId: "dev1" },
			null,
		);
		expect(existsSync(join(nasRoot(), "items", item.id, "movie.bin"))).toBe(
			true,
		);
	});

	test("a recorded folder is never counted as unknown, and is left alone while its commit runs", async () => {
		const id = await cutOffCommit("RecordedCopy2");
		utimesSync(join(nasRoot(), "items", "RecordedCopy2"), old(), old());
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const real = h.storage.commitInto.bind(h.storage);
		const copy = vi
			.spyOn(h.storage, "commitInto")
			.mockImplementation(async (...args) => {
				await gate;
				return real(...args);
			});
		// a retry is running: it already removed the leftover and writes into the same recorded folder
		await h.uploads.commitInBackground(
			id,
			"owner",
			{ by: "owner", deviceId: "dev1" },
			null,
		);
		await vi.waitFor(() => expect(copy).toHaveBeenCalled());
		mkdirSync(join(nasRoot(), "items", "RecordedCopy2"), { recursive: true });
		utimesSync(join(nasRoot(), "items", "RecordedCopy2"), old(), old());
		const counts = await h.dropCleanup.run(Date.now());
		expect(counts).toMatchObject({ orphans: 0, unknown: 0 });
		expect(existsSync(join(nasRoot(), "items", "RecordedCopy2"))).toBe(true);
		rmSync(join(nasRoot(), "items", "RecordedCopy2"), { recursive: true });
		release();
		// The copy runs in the file server now: wait for it rather than for a fixed time.
		for (let i = 0; i < 200; i++) {
			if (h.uploads.status(id, "owner").state !== "committing") break;
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(h.uploads.status(id, "owner").state).toBe("done");
	});

	test("a stale upload takes its recorded folder with it", async () => {
		await cutOffCommit("RecordedCopy3");
		h.now.value += STALE_UPLOAD_MS + 1000;
		const counts = await h.dropCleanup.run();
		expect(counts.uploads).toBe(1);
		expect(existsSync(join(nasRoot(), "items", "RecordedCopy3"))).toBe(false);
		expect(h.db.select().from(dropUpload).all()).toEqual([]);
	});
});

describe("devices", () => {
	test("a device of a long-gone session is forgotten, one of a live session stays", async () => {
		h.liveSessions.add("live");
		h.devices.touch("live", "iPhone");
		h.devices.touch("dead", "Macintosh");
		h.now.value += STALE_DEVICE_MS + 1;
		const counts = await h.dropCleanup.run();
		expect(counts.devices).toBe(1);
		expect(
			h.db
				.select()
				.from(dropDevice)
				.all()
				.map((d) => d.sessionId),
		).toEqual(["live"]);
	});
});

describe("run", () => {
	test("is idempotent and audits only when something was removed", async () => {
		const t0 = h.now.value;
		await guestFile("e.txt", t0 + DAY);
		await h.dropCleanup.run();
		expect(h.db.select().from(audit).all()).toEqual([]);
		h.now.value = t0 + 2 * DAY;
		await h.dropCleanup.run();
		const rows = h.db.select().from(audit).all();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ action: "drop.cleanup", actor: "neo" });
		expect(rows[0]?.detail).toMatchObject({ items: 1 });
		const second = await h.dropCleanup.run();
		expect(second).toEqual({
			items: 0,
			uploads: 0,
			staging: 0,
			orphans: 0,
			unknown: 0,
			devices: 0,
			hooks: {},
		});
		expect(h.db.select().from(audit).all()).toHaveLength(1);
	});

	test("hooks run, are counted, and one that throws does not stop the others", async () => {
		const ran: string[] = [];
		const { DropCleanup } = await import("./cleanup.js");
		const cleanup = new DropCleanup({
			db: h.db,
			storage: h.storage,
			items: h.items,
			uploads: h.uploads,
			isActive: () => true,
			clock: () => h.now.value,
			hooks: [
				{
					name: "broken",
					run: () => {
						ran.push("broken");
						throw new Error("boom");
					},
				},
				{
					name: "frozen copies",
					run: () => {
						ran.push("frozen copies");
						return 2;
					},
				},
			],
		});
		const counts = await cleanup.run();
		expect(ran).toEqual(["broken", "frozen copies"]);
		expect(counts.hooks).toEqual({ "frozen copies": 2 });
		expect(h.db.select().from(audit).all()).toHaveLength(1);
	});

	test("two runs at once share one", async () => {
		const a = h.dropCleanup.run();
		const b = h.dropCleanup.run();
		expect(a).toBe(b);
		await a;
	});
});
