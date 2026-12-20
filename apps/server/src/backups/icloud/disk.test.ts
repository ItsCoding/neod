import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { icloudReserve } from "@neo/shared";
import { afterEach, describe, expect, it } from "vitest";
import { diskOf } from "./paths.js";

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the disk of a local archive", () => {
	const roots = { local: "/x", shares: "/y" };
	it("keeps much free where neod's own folders are on the same disk", async () => {
		dir = mkdtempSync(join(tmpdir(), "neo-icloud-disk-"));
		const disk = await diskOf({ roots, systemPaths: [dir] }, dir);
		expect(disk.withNeo).toBe(true);
		expect(disk.reserveBytes).toBe(icloudReserve(disk.totalBytes, true));
		expect(disk.freeBytes).toBeGreaterThan(0);
		expect(disk.totalBytes).toBeGreaterThanOrEqual(disk.freeBytes);
	});
	it("keeps little free on a disk of its own", async () => {
		dir = mkdtempSync(join(tmpdir(), "neo-icloud-disk-"));
		const disk = await diskOf({ roots, systemPaths: [join(dir, "gone")] }, dir);
		expect(disk.withNeo).toBe(false);
		expect(disk.reserveBytes).toBe(256 * 2 ** 20);
	});
});
