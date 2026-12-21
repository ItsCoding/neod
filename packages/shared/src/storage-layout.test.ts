import { describe, expect, test } from "vitest";
import {
	boxFolderFromHostname,
	EMPTY_STORAGE_LAYOUT,
	HOME_FOLDERS,
	KEEP_DEPLOYS,
	KEEP_LOG_DAYS,
	KEEP_OLD_DAYS,
	neoFolder,
	OLD_PREFIX,
	StorageLayout,
	shareLabel,
	UsedFolder,
} from "./storage-layout.js";

const layout = (over: Record<string, unknown> = {}) => ({
	...EMPTY_STORAGE_LAYOUT,
	...over,
});

describe("StorageLayout", () => {
	test("the empty layout is valid and has no roles", () => {
		const parsed = StorageLayout.parse(EMPTY_STORAGE_LAYOUT);
		expect(parsed.neoShare).toBeNull();
		expect(parsed.homeShare).toBeNull();
		expect(parsed.labels).toEqual({});
	});

	test("labels are trimmed and 1 to 40 characters", () => {
		const ok = StorageLayout.parse(layout({ labels: { nas: "  neo  " } }));
		expect(ok.labels.nas).toBe("neo");
		for (const label of ["", "   ", "x".repeat(41), "a\nb"])
			expect(
				StorageLayout.safeParse(layout({ labels: { nas: label } })).success,
			).toBe(false);
		expect(
			StorageLayout.safeParse(layout({ labels: { "Not A Mount": "x" } }))
				.success,
		).toBe(false);
	});

	test("one share cannot be both roles", () => {
		expect(
			StorageLayout.safeParse(layout({ neoShare: "nas", homeShare: "nas" }))
				.success,
		).toBe(false);
		expect(
			StorageLayout.safeParse(layout({ neoShare: "nas", homeShare: "private" }))
				.success,
		).toBe(true);
		expect(
			StorageLayout.safeParse(layout({ neoShare: null, homeShare: "nas" }))
				.success,
		).toBe(true);
	});

	test("box folders are plain slugs, one per box, never shared", () => {
		expect(
			StorageLayout.safeParse(
				layout({ boxFolders: { local: "neo-host", "box-0a1b2c3d": "second" } }),
			).success,
		).toBe(true);
		for (const folder of ["", "Neo", "-x", "a/b", "x".repeat(32), ".."])
			expect(
				StorageLayout.safeParse(layout({ boxFolders: { local: folder } }))
					.success,
			).toBe(false);
		expect(
			StorageLayout.safeParse(layout({ boxFolders: { "not-a-box": "x" } }))
				.success,
		).toBe(false);
		expect(
			StorageLayout.safeParse(
				layout({ boxFolders: { local: "same", "box-0a1b2c3d": "same" } }),
			).success,
		).toBe(false);
	});

	test("extra keys and another version are refused", () => {
		expect(StorageLayout.safeParse(layout({ other: 1 })).success).toBe(false);
		expect(StorageLayout.safeParse(layout({ v: 2 })).success).toBe(false);
	});
});

describe("boxFolderFromHostname", () => {
	test("makes a slug", () => {
		expect(boxFolderFromHostname("Neo-Host.local")).toBe("neo-host-local");
		expect(boxFolderFromHostname("neo_host  2")).toBe("neo-host-2");
		expect(boxFolderFromHostname("--x--")).toBe("x");
	});
	test("nothing usable is box", () => {
		expect(boxFolderFromHostname("")).toBe("box");
		expect(boxFolderFromHostname("...___")).toBe("box");
		expect(boxFolderFromHostname("äöü")).toBe("box");
	});
	test("at most 31 characters and no dash at the end", () => {
		const long = boxFolderFromHostname(`${"a".repeat(30)}.b.c`);
		expect(long.length).toBeLessThanOrEqual(31);
		expect(long).toBe(`${"a".repeat(30)}`);
		expect(boxFolderFromHostname("x".repeat(80))).toHaveLength(31);
		expect(
			StorageLayout.safeParse(layout({ boxFolders: { local: long } })).success,
		).toBe(true);
	});
});

describe("neoFolder", () => {
	const l = StorageLayout.parse(
		layout({
			neoShare: "nas",
			boxFolders: { local: "neo-host", "box-0a1b2c3d": "second" },
		}),
	);
	test("builds the folder of a part for this box and another one", () => {
		expect(neoFolder(l, "local", "backups", "vms")).toEqual({
			share: "nas",
			folder: "neo-host/backups/vms",
		});
		expect(neoFolder(l, "box-0a1b2c3d", "docker", "app")).toEqual({
			share: "nas",
			folder: "second/docker/app",
		});
		expect(neoFolder(l, "local", "machines")).toEqual({
			share: "nas",
			folder: "neo-host/machines",
		});
	});
	test("is null without a neo share or a box folder", () => {
		expect(neoFolder(EMPTY_STORAGE_LAYOUT, "local", "backups")).toBeNull();
		expect(neoFolder({ ...l, neoShare: null }, "local", "backups")).toBeNull();
		expect(neoFolder(l, "box-ffffffff", "backups")).toBeNull();
	});
	test("a box id that is a property of every object is no box", () => {
		for (const box of [
			"constructor",
			"__proto__",
			"toString",
			"hasOwnProperty",
		])
			expect(neoFolder(l, box, "backups")).toBeNull();
	});
	test("refuses a segment that is not a plain name", () => {
		for (const bad of ["", ".", "..", "a/b", "a\\b"])
			expect(() => neoFolder(l, "local", "docker", bad)).toThrow(RangeError);
	});
});

describe("shareLabel and constants", () => {
	test("label or mount name", () => {
		const l = StorageLayout.parse(layout({ labels: { nas: "neo" } }));
		expect(shareLabel(l, "nas")).toBe("neo");
		expect(shareLabel(l, "private")).toBe("private");
	});
	test("the fixed values of the rule", () => {
		expect(HOME_FOLDERS).toEqual(["Documents", "Downloads", "Pictures"]);
		expect(OLD_PREFIX).toBe("_old-");
		expect([KEEP_OLD_DAYS, KEEP_DEPLOYS, KEEP_LOG_DAYS]).toEqual([14, 3, 30]);
	});
});

describe("UsedFolder", () => {
	test("parses a folder with a user and a reference", () => {
		const folder = UsedFolder.parse({
			path: "/mnt/neo/nas/neo-backups/vms",
			kind: "neod",
			purpose: "VM backups",
			users: [
				{
					type: "backup",
					name: "VM backups",
					refs: [
						{
							where: "setting",
							key: "backup.defaults",
							field: "target.folder",
							value: "/mnt/neo/nas/neo-backups/vms",
						},
					],
				},
			],
			backedUp: "unknown",
			sizeBytes: null,
			sizeAt: null,
			fixed: false,
		});
		expect(folder.users[0]?.refs).toHaveLength(1);
	});
});
