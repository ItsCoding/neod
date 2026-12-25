import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// The helpers of the two-disk scenarios (install/tools/system-move/qemu/guest) that failed in a QEMU run for a reason of their own. They run in QEMU guests;
// here each one runs against stand-ins that behave like the real program in the point that mattered.

const QEMU = join(
	import.meta.dirname,
	"..",
	"..",
	"install",
	"tools",
	"system-move",
	"qemu",
);
const readMove = (rel: string) => readFileSync(join(QEMU, rel), "utf8");
const CHECKLIB = readFileSync(
	join(QEMU, "..", "..", "state-lock", "qemu", "guest", "checklib.sh"),
	"utf8",
);
const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function folder(name: string): string {
	const dir = mkdtempSync(join(tmpdir(), `neo-${name}-`));
	dirs.push(dir);
	return dir;
}
function program(dir: string, name: string, body: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(dir, name), 0o755);
}
/** A guest script behind checklib.sh, as vmssh.sh puts it there. */
function guest(script: string, args: string[], bin: string) {
	return spawnSync(
		TEST_BASH,
		["-c", `${CHECKLIB}\n${script}`, "guest", ...args],
		{
			encoding: "utf8",
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		},
	);
}

describe("efi-hold.sh passes every call on to the efibootmgr that is there (P5, P7: the shim named a path that does not exist)", () => {
	test("Debian 13 has it in /usr/bin: the shim finds it and hands the arguments on", () => {
		const dir = folder("efihold");
		const shim = join(dir, "shim");
		const real = join(dir, "usr-bin");
		mkdirSync(shim);
		program(real, "efibootmgr", 'printf "real:%s\\n" "$*"');
		const flag = join(dir, "flag");
		const install = spawnSync(
			TEST_BASH,
			[join(QEMU, "guest", "efi-hold.sh"), "P5", "n"],
			{
				encoding: "utf8",
				env: {
					...process.env,
					M5_SHIM_DIR: shim,
					M5_EFI_PATH: `${join(dir, "usr-sbin")}:${real}`,
					M5_HOLD_FILE: flag,
				},
			},
		);
		expect(install.status, install.stderr).toBe(0);
		// without the flag nothing is held
		rmSync(flag);
		const call = spawnSync(join(shim, "efibootmgr"), ["-n", "0001"], {
			encoding: "utf8",
		});
		expect(call.stderr).toBe("");
		expect(call.stdout).toBe("real:-n 0001\n");
	});
});

describe("d10-check.sh tries the passwords as they are typed (D10: the harness's password files end in a newline)", () => {
	test("the newline of the file is not part of the password", () => {
		const dir = folder("d10");
		const bin = join(dir, "bin");
		const home = join(dir, "home");
		mkdirSync(home);
		writeFileSync(join(home, "m5-oldpw"), "the old password\n");
		writeFileSync(join(home, "m5-newpw"), "the new password\n");
		// like cryptsetup: the whole key file is the key, byte for byte
		program(
			bin,
			"cryptsetup",
			`case "$1" in
status) printf '  device:  /dev/null\\n' ;;
open)
	f=""
	for a in "$@"; do case "$a" in --key-file=*) f="\${a#--key-file=}" ;; esac; done
	[ "$f" != - ] || f=/dev/stdin
	[ "$(cat "$f"; echo .)" = "the old password." ] ;;
esac`,
		);
		// the device test `[ -b ]` cannot be met here
		const script = readMove("guest/d10-check.sh")
			.replace('[ -b "$dev" ]', '[ -n "$dev" ]')
			.replaceAll("/home/user", home);
		const r = guest(script, ["D10", "before"], bin);
		expect(r.stdout).toContain(
			"CHECK PASS D10 before: the old password opens the volume",
		);
		expect(r.stdout).not.toContain("CHECK FAIL");
	});
});

describe("plant-reserve.sh plants what the leak check looks for (G5: it planted a token of its own, and then nothing at all)", () => {
	// like GNU dd on a disk: O_DIRECT with a block of one byte is refused; `refuse` makes every write fail
	function plant(refuse = false, onlyCached = false) {
		const dir = folder("reserve");
		const bin = join(dir, "bin");
		const canary = join(dir, "canary");
		writeFileSync(canary, "neo-move-canary-0123456789abcdef\n");
		const written = join(dir, "written");
		program(
			bin,
			"sfdisk",
			"echo '/dev/nvme0n1p3 : start= 2048, size= 2048, type=x'",
		);
		program(bin, "blockdev", "echo 1000000");
		program(
			bin,
			"dd",
			`case " $* " in
*" of="*)
	case " $* " in *direct*) echo "dd: error writing: Invalid argument" >&2; exit 1 ;; esac
	${refuse ? "exit 1" : `cat >"${written}"`} ;;
*iflag=direct*) ${onlyCached ? "exit 0" : `cat "${written}" 2>/dev/null`} ;;
*) cat "${written}" 2>/dev/null ;;
esac`,
		);
		program(bin, "sync", "exit 0");
		const r = guest(
			readMove("guest/plant-reserve.sh"),
			["G5", `@${canary}`],
			bin,
		);
		return { r, written };
	}

	test("a write that fails is a FAIL, never a planted token", () => {
		const { r } = plant(true);
		expect(r.stdout).toContain("CHECK FAIL reserve");
		expect(r.stdout).not.toContain("CHECK PASS");
	});

	test("a token that is only in the page cache is a FAIL: the leak check's read would be proven against nothing", () => {
		const { r } = plant(false, true);
		expect(r.stdout).toContain("CHECK FAIL reserve");
		expect(r.stdout).toContain("not on /dev/nvme0n1 itself");
		expect(r.stdout).not.toContain("CHECK PASS");
	});

	test("with a token file it writes the file's token, the move's own canary, and prints it nowhere", () => {
		const { r, written } = plant();
		expect(r.stdout).toContain("CHECK PASS reserve");
		expect(readFileSync(written, "utf8")).toContain(
			"neo-move-canary-0123456789abcdef",
		);
		expect(r.stdout + r.stderr).not.toContain("0123456789abcdef");
		expect(readMove("gates.sh")).toContain(
			'plant-reserve.sh" G5 @/var/lib/neo-move/canary',
		);
	});
});

describe("a guest script confirms the sign-in before a step that needs it (G13: the rebuild was refused)", () => {
	test("every script that mutates a critical procedure calls auth.confirm before it", () => {
		for (const [script, proc] of [
			["guest/g13.sh", "encryption.refresh"],
			["guest/g14.sh", "disk.systemMove.erase"],
		] as const) {
			const code = readMove(script)
				.split("\n")
				.filter((l) => !l.trim().startsWith("#"))
				.join("\n");
			const confirm = code.indexOf("mutate auth.confirm");
			expect(confirm, script).toBeGreaterThan(-1);
			expect(confirm, script).toBeLessThan(code.indexOf(`mutate ${proc}`));
		}
	});
});

// The expect helpers talk to a stand-in ssh: the prompts as the real programs write them, on a pseudo-terminal.
const hasExpect = spawnSync("expect", ["-v"]).status === 0;

describe.skipIf(!hasExpect)(
	"the expect helpers of the encrypted scenarios",
	() => {
		function fakeSsh(body: string) {
			const dir = folder("expect");
			program(dir, "ssh", body);
			writeFileSync(join(dir, "pw"), "current password one\n");
			writeFileSync(join(dir, "newpw"), "new password two\n");
			writeFileSync(join(dir, "key"), "");
			const run = (script: string, args: string[]) => {
				const t0 = Date.now();
				const r = spawnSync(
					"expect",
					["-f", join(QEMU, "guest", script), ...args],
					{
						encoding: "utf8",
						timeout: 90_000,
						env: {
							...process.env,
							PATH: `${dir}:${process.env.PATH}`,
							M5_NEWPW_FILE: join(dir, "newpw"),
						},
					},
				);
				return { status: r.status, out: r.stdout, ms: Date.now() - t0 };
			};
			return { dir, run };
		}

		test("user-tty.exp answers neo-unlock passwd, whose first prompt is 'Current password: ' (D10)", () => {
			const { dir, run } = fakeSsh(
				[
					"ask() { printf '%s' \"$1\"; IFS= read -r a; printf '\\r\\n'; }",
					'ask "Current password: "; [ "$a" = "current password one" ] || exit 1',
					'ask "New password: "; [ "$a" = "new password two" ] || exit 1',
					'ask "Type it again: "; [ "$a" = "new password two" ] || exit 1',
					"echo changed",
				].join("\n"),
			);
			const r = run("user-tty.exp", [
				"2222",
				join(dir, "key"),
				join(dir, "pw"),
				"15",
				"sudo neo-unlock passwd",
			]);
			expect(r.out).toContain("changed");
			expect(r.status).toBe(0);
		}, 100_000);

		test("ssh-tries.exp stops at the refusal, says each answer as it comes and does not wait for a session that outlives it (E6)", () => {
			// like the client in the proof: the menu goes on asking, and the program does not end when its terminal closes
			const { dir, run } = fakeSsh(
				[
					"trap '' HUP INT TERM",
					"printf 'neod is locked. Password or recovery key: '",
					"i=0",
					"while IFS= read -r line; do",
					"	i=$((i + 1))",
					'	if [ "$i" -ge 3 ]; then a="Too many wrong tries from the network. Wait 900 seconds."; else a="Wrong password or recovery key."; fi',
					"	printf '\\r\\n%s\\r\\nneod is locked. Password or recovery key: ' \"$a\"",
					"done",
					"sleep 40",
				].join("\n"),
			);
			const r = run("ssh-tries.exp", [
				"2224",
				"root",
				"40",
				join(dir, "pw"),
				join(dir, "key"),
			]);
			expect(r.out).toContain("SSH: try 1 (");
			expect(r.out).toContain("SSH: network refused after 3 tries");
			expect(r.status).toBe(0);
			expect(r.ms).toBeLessThan(25_000);
		}, 100_000);
	},
);

describe("prep-runbook.sh ends the base build when the VM gets no system (the download failed, and the base was cached with an empty disk)", () => {
	test("the download is tried again, and a failure is not a finished preparation", () => {
		const bin = folder("prep");
		const calls = join(bin, "calls");
		program(bin, "apt-get", "exit 0");
		program(bin, "su", "exit 0");
		program(bin, "virsh", `echo "virsh $*" >>"${calls}"; echo "shut off"`);
		program(bin, "curl", `echo "curl $*" >>"${calls}"; exit 7`);
		const r = guest(readMove("guest/prep-runbook.sh"), [], bin);
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("CHECK FAIL prep CirrOS could not be fetched");
		const log = readFileSync(calls, "utf8");
		expect(log).toMatch(/curl .*--retry [1-9]/);
		expect(log).not.toContain("virsh start");
		// both sources were tried, the releases on GitHub first (the site did not answer the runners twice in a row)
		const urls = [...log.matchAll(/^curl .* (https:\S+)$/gm)].map((m) => m[1]);
		expect(urls).toEqual([
			"https://github.com/cirros-dev/cirros/releases/download/0.6.2/cirros-0.6.2-x86_64-disk.img",
			"https://download.cirros-cloud.net/0.6.2/cirros-0.6.2-x86_64-disk.img",
		]);
	});

	test("the second source is taken when the first fails, with the same pinned sha256", () => {
		const bin = folder("prep2");
		const calls = join(bin, "calls");
		program(bin, "apt-get", "exit 0");
		program(bin, "su", "exit 0");
		program(bin, "virsh", 'echo "shut off"');
		program(bin, "curl", 'case "$*" in *github.com*) exit 22 ;; esac; exit 0');
		program(bin, "sha256sum", `cat >>"${calls}"; exit 0`);
		// the disk of the VM is not there to be written
		const script = readMove("guest/prep-runbook.sh")
			.replaceAll("/var/tmp/cirros.img", join(bin, "cirros.img"))
			.replace(
				"/var/lib/libvirt/images/neo-vms/secretvm-disk0.qcow2",
				join(bin, "disk"),
			);
		writeFileSync(join(bin, "cirros.img"), "image\n");
		const r = guest(script, [], bin);
		expect(r.stdout).toContain(
			"CHECK INFO prep CirrOS came from https://download.cirros-cloud.net/",
		);
		expect(r.stdout).toContain(
			"CHECK PASS prep the disk of secretvm is CirrOS",
		);
		expect(readFileSync(calls, "utf8")).toContain(
			"07e44a73e54c94d988028515403c1ed762055e01b83a767edf3c2b387f78ce00",
		);
	});
});

describe("scenarios.sh stage: a cut-over that refused leaves no checkpoint of a cut host (e6 then waited 30 minutes for its lock page)", () => {
	test.each(["enc-cut", "plain-cut"])("%s", (name) => {
		const stage = /^cmd_stage\(\) \{\n[\s\S]*?^\}$/m.exec(
			readMove("scenarios.sh"),
		)?.[0];
		expect(stage).toBeDefined();
		const script = [
			"set -euo pipefail",
			"start_log() { :; }; stage_if_missing() { :; }; cmd_restore() { :; }",
			"flow_cutover() { return 1; }",
			'cmd_checkpoint() { echo "saved $1"; }',
			stage as string,
			// the scenarios call a stage where set -e does not reach into it
			`cmd_stage ${name} || echo "failed"`,
		].join("\n");
		const r = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
		expect(r.stdout, r.stderr).toBe("failed\n");
	});
});
