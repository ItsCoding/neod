import { describe, expect, test } from "vitest";
import {
	DiskCompareInput,
	DiskNodeInput,
	DiskOwnersInput,
	DiskRootInput,
	DiskScanStartInput,
	diskGrowthHref,
	diskHref,
} from "./disk.js";

// The inputs of the Disk app's router and the addresses Home's warnings link to.

describe("the inputs", () => {
	test("a root, a node, a comparison, owners and a scan start parse", () => {
		expect(DiskRootInput.safeParse({ root: "/" }).success).toBe(true);
		expect(DiskNodeInput.safeParse({ scanId: 3, path: "/srv/a" }).success).toBe(
			true,
		);
		expect(
			DiskCompareInput.safeParse({
				root: "/srv",
				fromScanId: 1,
				toScanId: 2,
				path: "/srv",
			}).success,
		).toBe(true);
		expect(
			DiskOwnersInput.safeParse({ paths: ["/srv", "/var/lib"] }).success,
		).toBe(true);
		expect(DiskScanStartInput.safeParse({}).success).toBe(true);
		expect(
			DiskScanStartInput.safeParse({ root: "/mnt/neo/media" }).success,
		).toBe(true);
	});

	test.each([
		["a relative root", () => DiskRootInput.safeParse({ root: "srv" })],
		["a root with ..", () => DiskRootInput.safeParse({ root: "/a/../b" })],
		["a scan id of 0", () => DiskNodeInput.safeParse({ scanId: 0, path: "/" })],
		[
			"a fractional scan id",
			() => DiskNodeInput.safeParse({ scanId: 1.5, path: "/" }),
		],
		[
			"a node path with ..",
			() => DiskNodeInput.safeParse({ scanId: 1, path: "/a/.." }),
		],
		[
			"an extra key on a node",
			() => DiskNodeInput.safeParse({ scanId: 1, path: "/", x: 1 }),
		],
		[
			"a node depth of 5",
			() => DiskNodeInput.safeParse({ scanId: 1, path: "/", depth: 5 }),
		],
		[
			"a node depth of 0",
			() => DiskNodeInput.safeParse({ scanId: 1, path: "/", depth: 0 }),
		],
		["no paths", () => DiskOwnersInput.safeParse({ paths: [] })],
		[
			"101 paths",
			() =>
				DiskOwnersInput.safeParse({
					paths: Array.from({ length: 101 }, (_, i) => `/p${i}`),
				}),
		],
		[
			"a relative path in owners",
			() => DiskOwnersInput.safeParse({ paths: ["a"] }),
		],
		[
			"a relative root on start",
			() => DiskScanStartInput.safeParse({ root: "x" }),
		],
		[
			"a compare without a path",
			() =>
				DiskCompareInput.safeParse({ root: "/", fromScanId: 1, toScanId: 2 }),
		],
	])("%s is refused", (_label, run) => {
		expect(run().success).toBe(false);
	});
});

describe("addresses of the Disk app", () => {
	const OK = /^\/(?!\/)[A-Za-z0-9/_.~%-]*$/;

	test("the Overview is /disk, and a folder of a root is a path made of percent-encoded segments", () => {
		expect(diskHref()).toBe("/disk");
		expect(diskHref(undefined, undefined, "local")).toBe("/disk");
		expect(diskHref(undefined, undefined, "box-0a1b2c3d")).toBe(
			"/disk?box=box-0a1b2c3d",
		);
		expect(diskHref("/", undefined, "box-0a1b2c3d")).toBe(
			"/disk/space/%2F?box=box-0a1b2c3d",
		);
		expect(diskHref("/", "/var/lib/docker")).toBe(
			"/disk/space/%2F/%2Fvar%2Flib%2Fdocker",
		);
		expect(diskHref("/mnt/neo/media")).toBe("/disk/space/%2Fmnt%2Fneo%2Fmedia");
	});

	test.each([
		"/srv/it's (a) *folder!",
		"/srv/with space",
		"/srv/ü/ß",
		"/srv/a%b",
		`/srv/${"x".repeat(300)}`,
	])("%s gives an address that passes the attention link rule", (path) => {
		expect(OK.test(diskHref("/", path))).toBe(true);
		expect(OK.test(diskGrowthHref("/", path))).toBe(true);
	});

	test("the growth address is the folder's, and decodes back to it", () => {
		const href = diskGrowthHref("/", "/srv/it's (a) folder");
		const [, , , root, path] = href.split("/");
		expect(decodeURIComponent(root as string)).toBe("/");
		expect(decodeURIComponent(path as string)).toBe("/srv/it's (a) folder");
	});
});
