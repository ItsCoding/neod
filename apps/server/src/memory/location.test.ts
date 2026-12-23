import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { MemoryLater } from "./errors.js";
import { memoryDirs } from "./location.js";
import { makeStorage, type StorageHarness } from "./test-support.js";

let h: StorageHarness;
beforeEach(async () => {
	h = await makeStorage();
});
afterEach(async () => {
	await h.cleanup();
});

describe("where the conversations are", () => {
	test("the other folders of Memory are beside the raw one", () => {
		expect(memoryDirs("/x/memory")).toEqual({
			raw: "/x/memory",
			deletions: "/x/memory-deletions",
			index: "/x/memory-index",
			model: "/x/memory-model",
		});
	});

	test("starts on neod's own disk, and asking makes no folder", async () => {
		expect(h.places.state()).toEqual({ at: { location: "disk" } });
		expect(await h.places.root(h.places.state().at)).toBe(h.disk);
		await expect(stat(h.disk)).rejects.toThrow();
	});

	test("the NAS folder is <box>/memory on the neo share; without a neo share there is none", () => {
		expect(() => h.places.target("nas")).toThrow();
		expect(h.places.nasFolder()).toBeNull();
		h.neoShare("nas1", "box1");
		expect(h.places.target("nas")).toEqual({
			location: "nas",
			share: "nas1",
			folder: "box1/memory",
		});
		expect(h.places.nasFolder()).toBe("share nas1, folder box1/memory");
	});

	test("a share that is gone, or a folder without neod's mark, is 'later' and never a new empty folder", async () => {
		h.neoShare();
		const place = h.places.target("nas");
		// nothing there yet: an empty directory where a share should be must not be taken for the share
		await mkdir(join(h.nasRoot, "nas1"), { recursive: true });
		await expect(h.places.root(place)).rejects.toBeInstanceOf(MemoryLater);
		await expect(stat(join(h.nasRoot, "nas1/box1"))).rejects.toThrow();
		const root = await h.places.root(place, { create: true });
		expect(root).toBe(join(h.nasRoot, "nas1/box1/memory"));
		expect((await stat(root)).mode & 0o777).toBe(0o700);
		expect(await h.places.root(place)).toBe(root);
		h.nas.state.gone = true;
		await expect(h.places.root(place)).rejects.toBeInstanceOf(MemoryLater);
	});

	test("a share memory is on, moving to or cleaning up is in use", () => {
		h.neoShare();
		expect(h.places.usersOf("nas1")).toEqual([]);
		for (const state of [
			{ at: h.places.target("nas") },
			{ at: { location: "disk" as const }, moving: h.places.target("nas") },
			{ at: { location: "disk" as const }, leftover: h.places.target("nas") },
		]) {
			h.places.save(state);
			expect(h.places.state()).toEqual(state);
			expect(h.places.usersOf("nas1")).toHaveLength(1);
			expect(h.places.usersOf("other")).toEqual([]);
		}
	});
});
