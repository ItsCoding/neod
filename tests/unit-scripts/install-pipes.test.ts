import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// Under `pipefail` a reader that stops at its first match (`grep -q`, `head`, `awk '{ exit }'`) fails the whole pipeline once the writer still has
// something to say: "found" reads as "not found". Each function below gets a stand-in that says the answer first and then a lot more, so the old
// form fails every time and not now and then. (The same pattern in the preboot CLI and the in-place tools is in their own test files.)

const REPO = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "neo-pipes-"));
const fill = join(dir, "fill");
writeFileSync(
	fill,
	Array.from({ length: 60_000 }, (_, i) => `zz-filler-${i}`).join("\n"),
);
mkdirSync(join(dir, "root/sys/firmware/efi"), { recursive: true });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Sources the files, defines the stand-ins, runs the snippet, all under `set -euo pipefail`. */
function run(files: string[], snippet: string) {
	const script = [
		"set -euo pipefail",
		...files.map((f) => `. "${join(REPO, f)}"`),
		`more() { cat "${fill}"; }`,
		`mp() { printf '%s%s' "${join(dir, "root")}" "$1"; }`,
		snippet,
	].join("\n");
	const r = spawnSync(TEST_BASH, ["-c", script], {
		encoding: "utf8",
		env: { PATH: "/usr/bin:/bin", NEO_CONV_POLL_SECONDS: "1" },
		maxBuffer: 16 * 1024 * 1024,
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

const COMMON = "install/tools/state-lock/common.sh";
const CHECKS = "install/tools/system-move/checks.sh";

describe("state-lock/common.sh", () => {
	const tune2fs =
		'tune2fs() { echo "Filesystem features: has_journal orphan_file"; more; }';

	test("a journal and a feature that are there are found", () => {
		const r = run(
			[COMMON],
			`${tune2fs}\nconv_has_journal /dev/x && echo journal\nconv_has_feature /dev/x orphan_file && echo feature`,
		);
		expect(r.out, r.err).toBe("journal\nfeature\n");
	});

	test("a VM that still runs is not started a second time", () => {
		const r = run(
			[COMMON],
			[
				"conv_running_vms() { echo vm-one; more; }",
				'virsh() { echo "virsh $*"; }',
				"CONV_SERVICES_STOPPED=1; CONV_STOPPED_UNITS=(); CONV_STOPPED_VMS=(vm-one)",
				"conv_restart_services",
			].join("\n"),
		);
		expect(r.status, r.err).toBe(0);
		expect(r.out).not.toContain("virsh start");
		expect(r.err).toContain("was still shutting down");
	});
});

describe("system-move", () => {
	test("finish sees the VM and the stack that run", () => {
		const env = join(dir, "running.env");
		writeFileSync(env, "VMS=vm-one\nPROJECTS=web\n");
		const r = run(
			[COMMON, "install/tools/system-move/after.sh"],
			[
				"conv_running_vms() { echo vm-one; more; }",
				"docker() { echo web; more; }",
				`echo "missing=[$(move_not_running "${env}")]"`,
			].join("\n"),
		);
		expect(r.out, r.err).toBe("missing=[]\n");
	});

	test("check reads what is on the new disk", () => {
		const r = run(
			[COMMON, CHECKS],
			[
				'blkid() { echo "TYPE=ext4"; echo "PTTYPE=gpt"; more; }',
				"lsblk() { echo nvme0n1; }",
				"MOVE_RECORD=/no-record",
				"chk_target_state /dev/sda /dev/nvme0n1 plain check",
			].join("\n"),
		);
		expect(r.status, r.err).toBe(0);
		expect(r.out).toContain("a gpt partition table ext4 signature");
	});

	test("check sees the Windows entry of the firmware", () => {
		const r = run(
			[COMMON, CHECKS],
			[
				"efibootmgr() {",
				"  echo 'BootCurrent: 0001'",
				"  printf 'Boot0001* debian\\tHD(1,GPT,aaaaaaaa-0000-4000-8000-000000000001,0x800,0x100000)/File(x)\\n'",
				"  echo 'Boot0000* Windows Boot Manager'",
				"  more",
				"}",
				"findmnt() { echo /dev/sda1; }",
				"conv_lsfield() { echo aaaaaaaa-0000-4000-8000-000000000001; }",
				"chk_uefi",
			].join("\n"),
		);
		expect(r.out, r.err).toContain("Windows Boot Manager is left alone");
	});

	test("a healthy disk is healthy, and a running self-test is waited for", () => {
		const polls = join(dir, "polls");
		writeFileSync(polls, "");
		const r = run(
			[COMMON, CHECKS],
			[
				"sleep() { :; }",
				"smartctl() {",
				'  case "$1" in',
				`  -c) echo x >>"${polls}"; if [ "$(wc -l <"${polls}")" -lt 3 ]; then echo 'in progress'; more; else echo done; fi ;;`,
				"  -t) : ;;",
				`  *) echo '{"smart_status":{"passed":true}}'; more ;;`,
				"  esac",
				"}",
				"chk_smart /dev/sda /dev/nvme0n1 1",
				`echo "polls=$(wc -l <"${polls}" | tr -d ' ')"`,
			].join("\n"),
		);
		expect(r.status, r.err).toBe(0);
		expect(r.out).not.toContain("problem:");
		expect(r.out).toContain("polls=3");
	});
});
