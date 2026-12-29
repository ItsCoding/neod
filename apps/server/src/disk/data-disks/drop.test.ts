import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DropSettings, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { dropDiskUse, dropOnDisks } from "./drop.js";
import type { DataDisks } from "./service.js";

// Drop on a data disk: when the helper is asked, and when Drop holds a disk or lets go of it.

let root = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-drop-disk-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rig = () => {
	const now = { at: 0 };
	const about = {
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
		expect(await t.drop.ready("disk1")).toEqual({
			name: "Photos",
			mount: join(root, "srv/disks/disk1"),
			folder: join(root, "srv/disks/disk1/neod/drop"),
			encrypted: true,
			since: "disk1:5",
		});
		await t.drop.ready("disk1");
		expect(t.call.mock.calls).toEqual([
			["datadisk.folder", { slot: "disk1", folder: "drop" }],
		]);
		t.now.at = 10_000;
		await t.drop.ready("disk1");
		expect(t.call).toHaveBeenCalledTimes(2);
	});

	test("a disk that is known to be away is refused at once, with its sentence, and nothing is made", async () => {
		const t = rig();
		t.about.state = "missing";
		await expect(t.drop.ready("disk1")).rejects.toThrow(
			"The disk Photos is not connected",
		);
		expect(t.call).not.toHaveBeenCalled();
		expect(existsSync(join(root, "srv"))).toBe(false);
	});
});

test("only the disk Drop is on is in use by it, and Drop lets go of that one", async () => {
	let target: DropSettings["target"] = { kind: "disk", disk: "disk2" };
	const letGo = vi.fn(async () => {});
	const use = dropDiskUse({ target: () => target, letGo });
	expect(await use.usedBy("disk2")).toEqual(["Drop"]);
	expect(await use.usedBy("disk1")).toEqual([]);
	await use.letGo?.("disk1");
	expect(letGo).not.toHaveBeenCalled();
	await use.letGo?.("disk2");
	expect(letGo).toHaveBeenCalledTimes(1);
	target = { kind: "local" };
	expect(await use.usedBy("disk2")).toEqual([]);
	await use.letGo?.("disk2");
	expect(letGo).toHaveBeenCalledTimes(2);
});
