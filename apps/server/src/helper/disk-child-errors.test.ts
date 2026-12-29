import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type * as Files from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A disk whose file system had an error answers a read with an error of its own. The files here are real; the error is put in their way.

const fault = vi.hoisted(() => ({
	at: null as "lstat" | "open" | "read" | null,
	errno: 0,
	code: "",
}));
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof Files>();
	const fail = (at: typeof fault.at, path: unknown) => {
		if (fault.at === at && String(path).endsWith("/.neod-disk"))
			throw Object.assign(new Error(`${fault.code}: ${at}`), {
				errno: fault.errno,
				code: fault.code,
			});
	};
	return {
		...real,
		lstat: async (path: string) => {
			fail("lstat", path);
			return real.lstat(path);
		},
		open: async (path: string, ...more: []) => {
			fail("open", path);
			const handle = await real.open(path, ...more);
			if (fault.at === "read" && path.endsWith("/.neod-disk"))
				handle.read = (async () => fail("read", path)) as never;
			return handle;
		},
	};
});
const { runDiskChild } = await import("./disk-child.js");

const MARKER = {
	format: "neod-disk",
	v: 1,
	diskId: "a".repeat(32),
	slot: "disk1",
	fsUuid: "0f0e0d0c-1111-2222-3333-444455556666",
	createdAt: 1,
};
let disk = "";
beforeEach(() => {
	disk = mkdtempSync(join(tmpdir(), "neo-disk-errors-"));
	fault.at = null;
});
afterEach(() => rmSync(disk, { recursive: true, force: true }));

const look = async () => {
	const never = async () => {
		throw new Error("not expected");
	};
	const answer = await runDiskChild(
		{ action: "status", slots: [{ slot: "disk1", path: disk }] },
		{
			rootUid: process.getuid?.() ?? 1000,
			setOwner: never,
			mount: never,
			umount: never,
			space: async () => ({ total: 1000, free: 400 }),
			mountState: async () => ({
				mounted: true,
				readOnly: false,
				stale: false,
				device: "8:17",
			}),
			statDevice: async () => "8:17",
			tmp: disk,
		},
	);
	if (!answer.ok || !("slots" in answer)) throw new Error("no answer");
	return answer.slots[0];
};
const write = (text: string) => writeFileSync(join(disk, ".neod-disk"), text);

describe("the marker of a mounted disk", () => {
	it.each([
		["lstat", "EIO", -5],
		["open", "EIO", -5],
		["read", "EIO", -5],
		// Node has no name for these two
		["open", "Unknown system error -117", -117],
		["read", "Unknown system error -74", -74],
	] as const)(
		"could not be read (%s: %s): that is said",
		async (at, code, errno) => {
			write(JSON.stringify(MARKER));
			Object.assign(fault, { at, code, errno });
			expect(await look()).toMatchObject({
				mounted: true,
				markerDiskId: null,
				markerFor: null,
				markerUnread: true,
			});
		},
	);

	it("is another one, damaged, missing or no file: nothing of an error is said", async () => {
		expect(await look()).not.toHaveProperty("markerUnread");
		write(JSON.stringify({ ...MARKER, diskId: "b".repeat(32) }));
		const other = await look();
		expect(other).toMatchObject({ markerDiskId: "b".repeat(32) });
		expect(other).not.toHaveProperty("markerUnread");
		write("no marker");
		expect(await look()).not.toHaveProperty("markerUnread");
		rmSync(join(disk, ".neod-disk"));
		mkdirSync(join(disk, ".neod-disk"));
		expect(await look()).not.toHaveProperty("markerUnread");
	});

	it("could not be read for another reason: that is no error of the disk", async () => {
		write(JSON.stringify(MARKER));
		Object.assign(fault, { at: "open", code: "EACCES", errno: -13 });
		const found = await look();
		expect(found).toMatchObject({ markerDiskId: null });
		expect(found).not.toHaveProperty("markerUnread");
	});
});
