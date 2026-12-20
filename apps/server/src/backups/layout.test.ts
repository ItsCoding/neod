import { describe, expect, test } from "vitest";
import {
	backupDirName,
	backupRel,
	machineDirName,
	parseBackupDirName,
	splitBackupRel,
	targetFolder,
} from "./layout.js";

const UUID = "6f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02";

describe("backup layout", () => {
	test("the machine folder is made of safe characters only, whatever the machine is called", () => {
		for (const name of [
			"../../etc",
			"a b",
			"x\"';$(id)`",
			"日本語",
			"new\nline",
			"-rf",
			"a".repeat(200),
			"{env.HOME}",
			"..",
		]) {
			const dir = machineDirName(name, UUID);
			expect(dir, name).toMatch(/^[a-z0-9-]{1,61}-6f1d1c52$/);
			expect(dir).not.toContain("..");
			expect(dir).not.toContain("/");
		}
		expect(machineDirName("Win 11", UUID)).toBe("win-11-6f1d1c52");
		expect(machineDirName("日本語", UUID)).toBe("machine-6f1d1c52");
	});

	test("two machines with one name get different folders", () => {
		expect(machineDirName("vm", UUID)).not.toBe(
			machineDirName("vm", "7f1d1c52-0f0b-4c35-8f0e-4d7d2f6a0a02"),
		);
	});

	test("the backup folder is the UTC time and round-trips", () => {
		const ms = Date.UTC(2026, 10, 5, 3, 30, 7);
		expect(backupDirName(ms)).toBe("20261105-033007");
		expect(parseBackupDirName("20261105-033007")).toBe(ms);
		expect(parseBackupDirName("2026-11-05")).toBeNull();
		expect(parseBackupDirName(".partial-abc")).toBeNull();
		expect(parseBackupDirName("20261345-033007")).toBeNull();
	});

	test("a target folder is a plain folder of the share", () => {
		for (const bad of [
			"",
			"../x",
			"/abs",
			"a/../b",
			"a//b",
			"x".repeat(201),
			"a;b",
		])
			expect(() => targetFolder(bad), bad).toThrow();
		expect(targetFolder("neo-backups/vms")).toBe("neo-backups/vms");
	});

	test("a stored path splits back, anything else does not", () => {
		const rel = backupRel(
			"neo-backups/vms",
			"vm",
			UUID,
			Date.UTC(2026, 0, 2, 3, 4, 5),
		);
		expect(splitBackupRel(rel)).toEqual({
			folder: "neo-backups/vms",
			machineDir: "vm-6f1d1c52",
			dir: "20260102-030405",
		});
		for (const bad of [
			"x",
			"a/b",
			"../vm-6f1d1c52/20260102-030405",
			"f/vm-6f1d1c52/latest",
			"f/VM/20260102-030405",
		])
			expect(splitBackupRel(bad), bad).toBeNull();
	});
});
