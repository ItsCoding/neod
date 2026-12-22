import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// Review m-5: libvirt's own look at a volume opens a character device that a qcow2-looking first block names (seen on the dev target),
// and a guest or box 1 writes such a block. /dev/watchdog would arm the hardware watchdog and reset the box. Stage 65 adds a deny rule
// for host watchdogs to the local part of libvirtd's AppArmor profile (`libvirtd_deny_watchdog` in lib.sh). Review I-A: where the rule
// does not hold (no profile, AppArmor off, profile not enforced) the installer and verify.sh say so (`libvirtd_watchdog_state`).
const INSTALL = join(import.meta.dirname, "..", "..", "install");
const lib = join(INSTALL, "lib.sh");
const RULE = "  deny /dev/watchdog* rw,";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
	const dir = mkdtempSync(join(tmpdir(), "neo-aa-"));
	dirs.push(dir);
	return dir;
};

function bash(script: string, ...args: string[]) {
	return spawnSync(
		TEST_BASH,
		["-c", `. '${lib}'; ${script}`, "bash", ...args],
		{
			encoding: "utf8",
		},
	);
}
const deny = (file: string) => bash('libvirtd_deny_watchdog "$1"', file).status;

describe("libvirtd_deny_watchdog", () => {
	test("adds one deny rule for every host watchdog, once, after what the file already has", () => {
		const file = join(tmp(), "usr.sbin.libvirtd");
		writeFileSync(file, "  # the owner's own line\n");
		expect(deny(file)).toBe(0);
		const once = readFileSync(file, "utf8");
		expect(once.startsWith("  # the owner's own line\n")).toBe(true);
		expect(once.split("\n")).toContain(RULE);
		// a second run changes nothing and says so
		expect(deny(file)).toBe(1);
		expect(readFileSync(file, "utf8")).toBe(once);
	});

	test("a missing local file is made with the rule", () => {
		const file = join(tmp(), "usr.sbin.libvirtd");
		expect(deny(file)).toBe(0);
		expect(readFileSync(file, "utf8")).toContain("deny /dev/watchdog* rw,");
	});

	test("a last line without a newline is not glued to the rule (m-N)", () => {
		const file = join(tmp(), "usr.sbin.libvirtd");
		writeFileSync(file, "  /srv/x r,");
		expect(deny(file)).toBe(0);
		expect(readFileSync(file, "utf8").split("\n")).toEqual([
			"  /srv/x r,",
			"  # neod: no host watchdog (an image header that libvirt probes could name one)",
			RULE,
			"",
		]);
	});
});

/** An /etc/apparmor.d and a /sys/kernel/security/apparmor as a host can have them. */
function host(o: {
	profile?: boolean;
	/** The profile includes its local part (as Debian ships it). */
	include?: boolean;
	rule?: boolean;
	disabled?: boolean;
	apparmor?: boolean;
	loaded?: string;
	/** The label of the running libvirtd; absent: libvirtd is not running. */
	running?: string;
}) {
	const root = tmp();
	const etc = join(root, "etc");
	const sec = join(root, "sec");
	let label = "none";
	if (o.running !== undefined) {
		label = join(root, "attr-current");
		writeFileSync(label, `${o.running}\n`);
	}
	mkdirSync(join(etc, "local"), { recursive: true });
	mkdirSync(join(etc, "disable"), { recursive: true });
	mkdirSync(sec);
	if (o.profile !== false)
		writeFileSync(
			join(etc, "usr.sbin.libvirtd"),
			`#include <tunables/global>\n\nprofile libvirtd /usr/sbin/libvirtd flags=(attach_disconnected) {\n  profile qemu_bridge_helper {\n  }\n${o.include === false ? "" : "  include if exists <local/usr.sbin.libvirtd>\n"}}\n`,
		);
	if (o.rule !== false)
		writeFileSync(join(etc, "local", "usr.sbin.libvirtd"), `${RULE}\n`);
	if (o.disabled) writeFileSync(join(etc, "disable", "usr.sbin.libvirtd"), "");
	if (o.apparmor !== false)
		writeFileSync(
			join(sec, "profiles"),
			o.loaded ??
				"libvirtd (enforce)\nlibvirtd//qemu_bridge_helper (enforce)\n",
		);
	return { etc, sec, label };
}
type Host = ReturnType<typeof host>;
const state = (h: Host) =>
	bash(
		'libvirtd_watchdog_state "$1" "$2" "$3"',
		h.etc,
		h.sec,
		h.label,
	).stdout.trim();

describe("libvirtd_watchdog_state", () => {
	test("enforced only with the profile, the rule, AppArmor running and libvirtd's profile in enforce mode", () => {
		expect(state(host({}))).toBe("enforced");
		// a running libvirtd under the profile (the kernel ends the label with a NUL byte or a newline)
		expect(state(host({ running: "libvirtd (enforce)" }))).toBe("enforced");
	});

	test("a libvirtd that started before its profile was loaded is not protected", () => {
		expect(state(host({ running: "unconfined" }))).toBe("not-confined");
	});

	test("says which part is missing", () => {
		expect(state(host({ profile: false }))).toBe("no-profile");
		expect(state(host({ rule: false }))).toBe("rule-missing");
		// a profile edited by hand that no longer includes its local part does not have the rule (m-N)
		expect(state(host({ include: false }))).toBe("no-include");
		expect(state(host({ disabled: true }))).toBe("disabled");
		expect(state(host({ apparmor: false }))).toBe("apparmor-off");
		expect(state(host({ loaded: "libvirtd (complain)\n" }))).toBe(
			"not-enforced",
		);
		// only the nested profile, or another program's, does not count
		expect(
			state(
				host({
					loaded:
						"libvirtd//qemu_bridge_helper (enforce)\n/usr/sbin/tcpdump (enforce)\n",
				}),
			),
		).toBe("not-enforced");
	});

	test("every state has a sentence for the owner", () => {
		for (const s of [
			"no-profile",
			"rule-missing",
			"no-include",
			"disabled",
			"apparmor-off",
			"not-enforced",
			"not-confined",
		]) {
			const why = bash('libvirtd_watchdog_why "$1"', s).stdout.trim();
			expect(why).not.toBe(s);
			expect(why.length).toBeGreaterThan(20);
		}
	});

	test("without the package apparmor the sentence says to install it, not to run its tools (m-N)", () => {
		// a PATH with bash's own tools but no apparmor_parser
		const why = spawnSync(
			TEST_BASH,
			[
				"-c",
				`. '${lib}'; PATH=/nonexistent; libvirtd_watchdog_why not-enforced`,
			],
			{ encoding: "utf8" },
		).stdout.trim();
		expect(why).toMatch(/^the package apparmor is not installed/);
		expect(why).not.toContain("apparmor_parser");
	});
});

describe("verify.sh: libvirtd_watchdog_verify", () => {
	const verify = readFileSync(join(INSTALL, "verify.sh"), "utf8");
	function fn(name: string): string {
		const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(
			verify,
		);
		if (!m) throw new Error(`${name} is not in verify.sh`);
		return m[0];
	}
	function run(h: Host) {
		const out = bash(
			[
				"PASSED=0 FAILED=0",
				fn("pass"),
				fn("fail"),
				fn("warn_check"),
				fn("libvirtd_watchdog_verify"),
				'libvirtd_watchdog_verify "$1" "$2" "$3"',
				'echo "failed=$FAILED"',
			].join("\n"),
			h.etc,
			h.sec,
			h.label,
		);
		expect(out.stderr).toBe("");
		return out.stdout.split("\n").filter(Boolean);
	}

	test("passes when enforced, fails when the installer left the rule out, warns (and does not fail) where AppArmor does not confine libvirtd", () => {
		expect(run(host({}))).toEqual([
			expect.stringMatching(/^PASS .*host watchdog/),
			"failed=0",
		]);
		expect(run(host({ rule: false }))).toEqual([
			expect.stringMatching(/^FAIL .*host watchdog: .*deny rule is missing/),
			"failed=1",
		]);
		expect(run(host({ profile: false }))).toEqual([
			expect.stringMatching(/^WARN .*may open a host watchdog.*apparmor/),
			"failed=0",
		]);
		expect(run(host({ apparmor: false }))).toEqual([
			expect.stringMatching(/^WARN .*AppArmor is not running/),
			"failed=0",
		]);
	});

	test("both the box 1 checks and the box 2 (worker) checks run it", () => {
		expect(verify.match(/^\s*libvirtd_watchdog_verify$/gm)).toHaveLength(2);
	});
});

describe("stage 65", () => {
	const stage = readFileSync(
		join(INSTALL, "stages", "65-virtualization.sh"),
		"utf8",
	);
	test("writes the rule, reloads the profile on every run (not only when the rule was added), never inside a container, and warns where the rule does not hold", () => {
		expect(stage).toContain(
			"libvirtd_deny_watchdog /etc/apparmor.d/local/usr.sbin.libvirtd",
		);
		const reload = stage.indexOf(
			"apparmor_parser -r /etc/apparmor.d/usr.sbin.libvirtd",
		);
		expect(reload).toBeGreaterThan(0);
		// the reload is not inside the branch of a rule that was just added
		const added = stage.indexOf(
			"if libvirtd_deny_watchdog /etc/apparmor.d/local/usr.sbin.libvirtd; then",
		);
		const addedEnd = stage.indexOf("\tfi\n", added);
		expect(reload > addedEnd).toBe(true);
		expect(stage).toContain('[ "$virt_in_container" -eq 0 ]');
		// a libvirtd that runs without its profile is said, not restarted (an update never restarts libvirt)
		expect(stage).not.toMatch(/systemctl\s+\S*restart\s+libvirtd/);
		expect(stage).toContain(
			'warn "libvirtd may open a host watchdog that a disk image\'s header names (a box reset): $(libvirtd_watchdog_why "$virt_watchdog")"',
		);
	});
});
