import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// Review m-5: libvirt's own look at a volume opens a character device that a qcow2-looking first block names (seen on the dev target),
// and a guest or box 1 writes such a block. /dev/watchdog would arm the hardware watchdog and reset the box. Stage 65 adds a deny rule
// for host watchdogs to the local part of libvirtd's AppArmor profile (`libvirtd_deny_watchdog` in lib.sh).
const INSTALL = join(import.meta.dirname, "..", "..", "install");
const lib = join(INSTALL, "lib.sh");

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function deny(file: string): number | null {
	return spawnSync(
		TEST_BASH,
		["-c", `. '${lib}'; libvirtd_deny_watchdog "$1"`, "bash", file],
		{ encoding: "utf8" },
	).status;
}

describe("libvirtd_deny_watchdog", () => {
	test("adds one deny rule for every host watchdog, once, after what the file already has", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-aa-"));
		dirs.push(dir);
		const file = join(dir, "usr.sbin.libvirtd");
		writeFileSync(file, "  # the owner's own line\n");
		expect(deny(file)).toBe(0);
		const once = readFileSync(file, "utf8");
		expect(once.startsWith("  # the owner's own line\n")).toBe(true);
		expect(once.split("\n")).toContain("  deny /dev/watchdog* rw,");
		// a second run changes nothing and says so
		expect(deny(file)).toBe(1);
		expect(readFileSync(file, "utf8")).toBe(once);
	});

	test("a missing local file is made with the rule", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-aa-"));
		dirs.push(dir);
		const file = join(dir, "usr.sbin.libvirtd");
		expect(deny(file)).toBe(0);
		expect(readFileSync(file, "utf8")).toContain("deny /dev/watchdog* rw,");
	});
});

describe("stage 65", () => {
	const stage = readFileSync(
		join(INSTALL, "stages", "65-virtualization.sh"),
		"utf8",
	);
	test("writes the rule into the local include of libvirtd's profile and reloads it, never inside a container", () => {
		expect(stage).toContain(
			"libvirtd_deny_watchdog /etc/apparmor.d/local/usr.sbin.libvirtd",
		);
		expect(stage).toContain(
			"apparmor_parser -r /etc/apparmor.d/usr.sbin.libvirtd",
		);
		expect(stage).toContain("! systemd-detect-virt --container --quiet");
	});
});
