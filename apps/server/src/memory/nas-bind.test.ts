import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HelperClient } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { MemoryLater } from "./errors.js";
import { createLocations, RAW_MARKER } from "./location.js";
import { createMemoryNasBind } from "./nas-bind.js";
import { makeStorage, type StorageHarness } from "./test-support.js";

let h: StorageHarness;
/** The calls of the root helper. */
let calls: [string, unknown][];
let refuse: boolean;
/** Where the pretend bind shows the share's folder; the mount is "there" when the folder is. */
let path: string;

beforeEach(async () => {
	h = await makeStorage();
	h.neoShare("nas1", "box1");
	calls = [];
	refuse = false;
	path = join(h.dir, "bound");
	await mkdir(path);
});
afterEach(async () => {
	await h.cleanup();
});

const helper = {
	async call(op: string, args: unknown) {
		calls.push([op, args]);
		if (refuse) throw new NeoError("UNAVAILABLE", "The share did not mount");
		return { ok: true };
	},
} as unknown as Pick<HelperClient, "call">;

const places = () => {
	const bind = createMemoryNasBind(helper, path);
	return createLocations({
		db: h.db,
		clock: h.clock,
		dir: h.disk,
		nas: h.nas,
		bind,
		hostname: () => "neo-host",
	});
};

describe("the NAS folder is reached through the helper's bind", () => {
	test("the helper is asked with the share and the box's folder name, once; the root is the bind", async () => {
		const at = places();
		const place = at.target("nas");
		expect(await at.root(place, { create: true })).toBe(path);
		expect(await at.root(place)).toBe(path);
		expect(calls).toEqual([
			["memory.bind.start", { share: "nas1", box: "box1" }],
		]);
		expect((await stat(join(path, RAW_MARKER))).isFile()).toBe(true);
	});

	test("a mark that is missing asks again (the share was away and the bind went with it)", async () => {
		const at = places();
		const place = at.target("nas");
		await at.root(place, { create: true });
		await rm(join(path, RAW_MARKER));
		await expect(at.root(place)).rejects.toBeInstanceOf(MemoryLater);
		expect(calls).toHaveLength(2);
		await writeFile(join(path, RAW_MARKER), "");
		expect(await at.root(place)).toBe(path);
	});

	test("a helper that refuses is 'later', and the next look asks again", async () => {
		const at = places();
		const place = at.target("nas");
		refuse = true;
		await expect(at.root(place, { create: true })).rejects.toBeInstanceOf(
			MemoryLater,
		);
		refuse = false;
		await at.root(place, { create: true });
		expect(calls).toHaveLength(2);
	});

	test("the bind is taken down once nothing of Memory is on a NAS any more", async () => {
		const at = places();
		const place = at.target("nas");
		await at.root(place, { create: true });
		at.save({ at: place });
		await at.release();
		expect(calls).toHaveLength(1);
		at.save({ at: { location: "disk" } });
		await at.release();
		expect(calls[1]).toEqual(["memory.bind.stop", {}]);
		// and the next use asks for it again
		await at.root(place);
		expect(calls[2]?.[0]).toBe("memory.bind.start");
	});

	test("disk never asks the helper", async () => {
		const at = places();
		await at.root({ location: "disk" });
		expect(calls).toEqual([]);
	});
});
