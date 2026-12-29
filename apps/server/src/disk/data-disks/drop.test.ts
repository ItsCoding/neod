import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DropSettings, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { dropAway, dropDiskUse, dropOnDisks } from "./drop.js";
import type { DataDisks } from "./service.js";

// Drop on a data disk: when the helper is asked, and when Drop holds a disk or lets go of it.

const A = "a".repeat(32);
const B = "b".repeat(32);
const ON = { disk: "disk1", diskId: A } as const;

let root = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-drop-disk-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rig = () => {
	const now = { at: 0 };
	const about = {
		diskId: A,
		name: "Photos",
		encrypted: true,
		state: "ready" as string,
		readyAt: 5,
	};
	const disks = {
		ensureMounted: vi.fn(async () => {
			if (about.state !== "ready")
				throw new NeoError("UNAVAILABLE", "The disk Photos is not connected");
			return "/srv/disks/disk1";
		}),
		lookAt: vi.fn(async () => null),
		about: () => about,
	};
	const call = vi.fn(async () => ({ ok: true }));
	const drop = dropOnDisks({
		disks: () => disks as unknown as DataDisks,
		helper: { call } as never,
		clock: () => now.at,
		mockRoot: root,
	});
	return { now, about, disks, call, drop };
};

describe("Drop's folder on a data disk", () => {
	test("is made by the helper by its name, and not asked for again before every file", async () => {
		const t = rig();
		expect(await t.drop.ready(ON)).toEqual({
			name: "Photos",
			mount: join(root, "srv/disks/disk1"),
			folder: join(root, "srv/disks/disk1/neod/drop"),
			encrypted: true,
			since: "disk1:5",
		});
		await t.drop.ready(ON);
		expect(t.call.mock.calls).toEqual([
			["datadisk.folder", { slot: "disk1", folder: "drop" }],
		]);
		t.now.at = 10_000;
		await t.drop.ready(ON);
		expect(t.call).toHaveBeenCalledTimes(2);
	});

	test("a disk that is known to be away is refused at once, with its sentence, and nothing is made", async () => {
		const t = rig();
		t.about.state = "missing";
		await expect(t.drop.ready(ON)).rejects.toThrow(
			"The disk Photos is not connected",
		);
		expect(t.call).not.toHaveBeenCalled();
		expect(existsSync(join(root, "srv"))).toBe(false);
	});

	test("another disk that got its place is not Drop's: nothing is made on it until the owner chooses it", async () => {
		const t = rig();
		await t.drop.ready(ON);
		expect(dropAway({ kind: "disk", ...ON }, t.disks as never)).toBe(false);
		t.call.mockClear();
		// forgotten, and a new disk set up at the same place: connected, and perhaps not encrypted
		Object.assign(t.about, { diskId: B, name: "New", encrypted: false });
		await expect(t.drop.ready(ON)).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("Choose another place"),
		});
		expect(t.call).not.toHaveBeenCalled();
		expect(dropAway({ kind: "disk", ...ON }, t.disks as never)).toBe(true);
		expect(await t.drop.ready({ disk: "disk1", diskId: B })).toMatchObject({
			name: "New",
		});
		expect(t.call).toHaveBeenCalledTimes(1);
	});

	test("nor one that got it while Drop waited for the disk", async () => {
		const t = rig();
		t.disks.ensureMounted.mockImplementationOnce(async () => {
			t.about.diskId = B;
			return "/srv/disks/disk1";
		});
		await expect(t.drop.ready(ON)).rejects.toThrow("Choose another place");
		expect(t.call).not.toHaveBeenCalled();
	});
});

test("only the disk Drop is on is in use by it, and Drop lets go of that one", async () => {
	let target: DropSettings["target"] = {
		kind: "disk",
		disk: "disk2",
		diskId: A,
	};
	let diskId = A;
	const letGo = vi.fn(async () => {});
	const use = dropDiskUse({
		target: () => target,
		disks: () => ({ about: () => ({ diskId }) }) as never,
		letGo,
	});
	expect(await use.usedBy("disk2")).toEqual(["Drop"]);
	expect(await use.usedBy("disk1")).toEqual([]);
	// another disk at its place is free of Drop
	diskId = B;
	expect(await use.usedBy("disk2")).toEqual([]);
	await use.letGo?.("disk1");
	expect(letGo).not.toHaveBeenCalled();
	await use.letGo?.("disk2");
	expect(letGo).toHaveBeenCalledTimes(1);
	target = { kind: "local" };
	expect(await use.usedBy("disk2")).toEqual([]);
	await use.letGo?.("disk2");
	expect(letGo).toHaveBeenCalledTimes(2);
});
