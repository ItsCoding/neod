import { describe, expect, test } from "vitest";
import {
	MountName,
	MountPurpose,
	NfsExport,
	NfsMountSpec,
	NfsMountStatus,
	NfsServer,
	ShareRelPath,
	StorageAddInput,
	StorageTestInput,
	StorageUpdateInput,
} from "./storage.js";

const HOSTILE = [
	"a,b",
	"x=y",
	"a b",
	"a\nb",
	"a\tb",
	"../x",
	"-o",
	"server:/x",
	"ünï.local",
	"x{file./etc/shadow}",
	"x$(id)",
	"x`id`",
	"a;b",
	"a'b",
	'a"b',
	"a\\b",
	"a%b",
	"a".repeat(201),
	"",
];

describe("MountName", () => {
	test.each(["nas", "a", "share1", "a".repeat(31)])("accepts %j", (name) => {
		expect(MountName.safeParse(name).success).toBe(true);
	});
	test.each([
		...HOSTILE,
		"1nas",
		"Nas",
		"my-nas",
		"my_nas",
		"a".repeat(32),
		"nas.x",
	])("refuses %j", (name) => {
		expect(MountName.safeParse(name).success).toBe(false);
	});
});

describe("NfsServer", () => {
	test.each([
		"192.168.1.20",
		"10.0.0.1",
		"nas",
		"nas.lan",
		"my-nas.home.example.com",
		"a1",
	])("accepts %j", (server) => {
		expect(NfsServer.safeParse(server).success).toBe(true);
	});
	test.each([
		...HOSTILE.filter((h) => h !== ""),
		"",
		"NAS",
		"nas_1",
		"-nas",
		"nas-",
		".nas",
		"nas.",
		"a..b",
		"300.1.1.1",
		"1.2.3",
		"1.2.3.4.5",
		"01.2.3.4",
		"[::1]",
		"fe80::1",
		"nas:2049",
		"nas/x",
		"a".repeat(201),
	])("refuses %j", (server) => {
		expect(NfsServer.safeParse(server).success).toBe(false);
	});
});

describe("NfsExport", () => {
	test.each(["/volume1/neo", "/neo", "/a.b/c_d-e", "/volume1/neo/"])(
		"accepts %j",
		(path) => {
			expect(NfsExport.safeParse(path).success).toBe(true);
		},
	);
	test.each([
		...HOSTILE,
		"volume1/neo",
		"/",
		"/a/../b",
		"/..",
		"/a/./b",
		"//a",
		"/a//b",
		"/a b",
		"/a,b",
		"/a=b",
		"/a:b",
		"/ä",
		`/${"a".repeat(201)}`,
	])("refuses %j", (path) => {
		expect(NfsExport.safeParse(path).success).toBe(false);
	});
});

describe("NfsMountSpec", () => {
	const ok = {
		name: "nas",
		server: "192.168.1.20",
		export: "/volume1/neo",
		readOnly: false,
	};
	test("the version defaults to 3 (many NAS devices speak v3 only)", () => {
		expect(NfsMountSpec.parse(ok).version).toBe("3");
	});
	test.each(["4.2", "4.1", "4", "3"])("version %s is accepted", (version) => {
		expect(NfsMountSpec.parse({ ...ok, version }).version).toBe(version);
	});
	test.each(["2", "4.0", "3.0", "v3", "", "4.3"])(
		"version %j is refused",
		(version) => {
			expect(NfsMountSpec.safeParse({ ...ok, version }).success).toBe(false);
		},
	);
	test("options cannot be passed in", () => {
		expect(NfsMountSpec.safeParse({ ...ok, options: "rw,suid" }).success).toBe(
			false,
		);
		expect(NfsMountSpec.safeParse({ ...ok, extra: 1 }).success).toBe(false);
	});
});

describe("ShareRelPath", () => {
	test.each(["", "isos", "isos/linux", "My ISOs/2026", "a.b/c-d_e"])(
		"accepts %j",
		(rel) => {
			expect(ShareRelPath.safeParse(rel).success).toBe(true);
		},
	);
	test.each([
		"/",
		"/isos",
		"isos/",
		"a//b",
		"..",
		"a/../b",
		"./a",
		"a/./b",
		"a\\b",
		"a\nb",
		"a\0b",
		"a:b",
		"a$b",
		"ä",
		"x{file./etc/shadow}",
		"a".repeat(201),
	])("refuses %j", (rel) => {
		expect(ShareRelPath.safeParse(rel).success).toBe(false);
	});
});

describe("storage inputs", () => {
	test("a purpose is not repeated and docker is accepted", () => {
		expect(
			StorageAddInput.safeParse({
				spec: { name: "nas", server: "nas.lan", export: "/x", readOnly: false },
				purposes: ["iso", "docker"],
			}).success,
		).toBe(true);
		expect(
			StorageAddInput.safeParse({
				spec: { name: "nas", server: "nas.lan", export: "/x", readOnly: false },
				purposes: ["iso", "iso"],
			}).success,
		).toBe(false);
	});
	test("the test input defaults to v3 and refuses extra fields", () => {
		expect(
			StorageTestInput.parse({ server: "nas.lan", export: "/x" }).version,
		).toBe("3");
		expect(
			StorageTestInput.safeParse({
				server: "nas.lan",
				export: "/x",
				options: "suid",
			}).success,
		).toBe(false);
	});
	test("an update patch takes the same checked fields", () => {
		expect(
			StorageUpdateInput.safeParse({ name: "nas", patch: { server: "a,b" } })
				.success,
		).toBe(false);
		expect(
			StorageUpdateInput.safeParse({ name: "nas", patch: { readOnly: true } })
				.success,
		).toBe(true);
	});
});

describe("NfsMountStatus and MountPurpose", () => {
	test("a status has a state, a time, a message and sizes", () => {
		expect(
			NfsMountStatus.safeParse({
				name: "nas",
				state: "stalled",
				since: 1,
				message: null,
				freeBytes: null,
				sizeBytes: null,
			}).success,
		).toBe(true);
		expect(
			NfsMountStatus.safeParse({
				name: "nas",
				state: "weird",
				since: null,
				message: null,
				freeBytes: null,
				sizeBytes: null,
			}).success,
		).toBe(false);
	});
	test("purposes are iso, backups and docker", () => {
		expect(MountPurpose.options).toEqual(["iso", "backups", "docker"]);
	});
});
