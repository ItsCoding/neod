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
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// verify.sh's unit_is_up (the Drop units: "enabled and running") on a host with the state lock: neo-drop-files.service and
// neo-drop-public.service are wanted by neo-unlocked.target, not multi-user.target, so `systemctl is-enabled` says "disabled" for them
// (units.list). The function runs here for real, cut out of verify.sh, with a systemctl stub that behaves like that.
const verify = readFileSync(
	join(import.meta.dirname, "..", "..", "install", "verify.sh"),
	"utf8",
);
function fn(name: string): string {
	const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(
		verify,
	);
	if (!m) throw new Error(`${name} is not in verify.sh`);
	return m[0];
}

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function up(opts: { locked: boolean; wanted: boolean; active: boolean }) {
	const dir = mkdtempSync(join(tmpdir(), "neo-unit-up-"));
	dirs.push(dir);
	const wants = join(dir, "neo-unlocked.target.wants");
	mkdirSync(wants);
	if (opts.wanted)
		writeFileSync(join(wants, "neo-drop-files.service"), "link\n");
	const script = [
		`NEO_SYSTEMD_DIR='${dir}'`,
		`state_lock_configured() { ${opts.locked ? "true" : "false"}; }`,
		// is-enabled: only a unit in multi-user.target is enabled; the unlocked target's link does not count (as on a real host)
		`systemctl() { case "$1" in is-enabled) return 1 ;; is-active) return ${opts.active ? 0 : 3} ;; esac; }`,
		"seq() { echo 1; }",
		"sleep() { :; }",
		fn("unit_enabled"),
		fn("unit_is_up"),
		"if unit_is_up neo-drop-files.service; then echo up; else echo down; fi",
	].join("\n");
	return String(
		spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" }).stdout,
	).trim();
}

describe("unit_is_up of verify.sh with the state lock (the Drop units)", () => {
	test("a unit wanted by neo-unlocked.target and running is up", () => {
		expect(up({ locked: true, wanted: true, active: true })).toBe("up");
	});
	test("a unit that is running but wanted by nothing is not up (a host with the lock, not wired)", () => {
		expect(up({ locked: true, wanted: false, active: true })).toBe("down");
	});
	test("a wired unit that is not running is not up", () => {
		expect(up({ locked: true, wanted: true, active: false })).toBe("down");
	});
	test("without the state lock the unit must be enabled the normal way (the unlocked target's link does not count)", () => {
		expect(up({ locked: false, wanted: true, active: true })).toBe("down");
	});
});

// verify.sh's state_lock_drop_socket_wanted_by_neo (final review M1): a locked host keeps neo-drop-public.socket's link in neo.service.wants, which
// a plain `systemctl start neo` follows after PartOf=neo.service stopped the socket. Run for real, cut out of verify.sh.
describe("state_lock_drop_socket_wanted_by_neo of verify.sh", () => {
	function run(opts: { installed: boolean; link: boolean }) {
		const dir = mkdtempSync(join(tmpdir(), "neo-drop-wanted-"));
		dirs.push(dir);
		if (opts.link) {
			mkdirSync(join(dir, "neo.service.wants"));
			writeFileSync(
				join(dir, "neo.service.wants", "neo-drop-public.socket"),
				"link\n",
			);
		}
		const script = [
			`NEO_SYSTEMD_DIR='${dir}'`,
			`state_lock_unit_installed() { ${opts.installed ? "true" : "false"}; }`,
			fn("state_lock_drop_socket_wanted_by_neo"),
			"if state_lock_drop_socket_wanted_by_neo; then echo ok; else echo bad; fi",
		].join("\n");
		return String(
			spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" }).stdout,
		).trim();
	}
	test("the link is there", () => {
		expect(run({ installed: true, link: true })).toBe("ok");
	});
	test("the socket is installed and nothing wants it from neo.service", () => {
		expect(run({ installed: true, link: false })).toBe("bad");
	});
	test("a host without the Drop socket has nothing to check", () => {
		expect(run({ installed: false, link: false })).toBe("ok");
	});
	test("verify.sh runs it while the lock is configured", () => {
		expect(verify).toContain(
			'state_lock_drop_socket_wanted_by_neo\n\tcheck_output "no other unit',
		);
	});
});

// The same for the socket of the sign-in from outside: WantedBy=sockets.target neo.service and put back by rewire.sh, as Drop's.
describe("state_lock_signin_socket_wanted_by_neo of verify.sh", () => {
	function run(opts: { installed: boolean; link: boolean }) {
		const dir = mkdtempSync(join(tmpdir(), "neo-signin-wanted-"));
		dirs.push(dir);
		mkdirSync(join(dir, "neo.service.wants"));
		// Drop's link says nothing about the sign-in's
		writeFileSync(
			join(dir, "neo.service.wants", "neo-drop-public.socket"),
			"link\n",
		);
		if (opts.link)
			writeFileSync(
				join(dir, "neo.service.wants", "neo-signin-public.socket"),
				"link\n",
			);
		const script = [
			`NEO_SYSTEMD_DIR='${dir}'`,
			`state_lock_unit_installed() { [ "$1" = neo-signin-public.socket ] && ${opts.installed ? "true" : "false"}; }`,
			fn("state_lock_signin_socket_wanted_by_neo"),
			"if state_lock_signin_socket_wanted_by_neo; then echo ok; else echo bad; fi",
		].join("\n");
		return String(
			spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" }).stdout,
		).trim();
	}
	test("the link is there", () => {
		expect(run({ installed: true, link: true })).toBe("ok");
	});
	test("the socket is installed and nothing wants it from neo.service", () => {
		expect(run({ installed: true, link: false })).toBe("bad");
	});
	test("a host without the sign-in's socket has nothing to check", () => {
		expect(run({ installed: false, link: false })).toBe("ok");
	});
	test("verify.sh runs it while the lock is configured", () => {
		expect(verify).toMatch(
			/if state_lock_configured; then\n[\s\S]*?check_output "neo-signin-public\.socket is wanted by neo\.service[^\n]*" state_lock_signin_socket_wanted_by_neo\n/,
		);
	});
});

// verify.sh's drop_files_has_no_run_or_state:`ls -A` of two folders prints their names ("a:"), so a check that listed /var/lib and /var/log in one call
// could never see "empty": it failed on every host, with the unit healthy (E3c, the installer's verify in QEMU, twice). Run for real on a fake /proc.
describe("drop_files_has_no_run_or_state of verify.sh", () => {
	function run(files: { run: string[]; lib: string[]; log: string[] }) {
		const dir = mkdtempSync(join(tmpdir(), "neo-norun-"));
		dirs.push(dir);
		const root = join(dir, "proc/77/root");
		for (const [name, entries] of Object.entries(files)) {
			const base = name === "run" ? "run" : `var/${name}`;
			mkdirSync(join(root, base), { recursive: true });
			for (const e of entries) mkdirSync(join(root, base, e));
		}
		const text = fn("drop_files_has_no_run_or_state").replaceAll(
			'"/proc/',
			`"${dir}/proc/`,
		);
		const script = [
			"drop_files_main_pid() { printf 77; }",
			text,
			"if drop_files_has_no_run_or_state; then echo ok; else echo bad; fi",
		].join("\n");
		return String(
			spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" }).stdout,
		).trim();
	}
	test("an empty /var/lib and /var/log and only systemd in /run is what the unit should see", () => {
		expect(run({ run: ["systemd"], lib: [], log: [] })).toBe("ok");
	});
	test("a file in /var/lib, in /var/log or in /run is found", () => {
		expect(run({ run: ["systemd"], lib: ["docker"], log: [] })).toBe("bad");
		expect(run({ run: ["systemd"], lib: [], log: ["journal"] })).toBe("bad");
		expect(run({ run: ["systemd", "docker.sock"], lib: [], log: [] })).toBe(
			"bad",
		);
	});
});

// verify.sh's drop_files_main_pid: right after a start systemd reports a short-lived helper (the host's mount namespace, or already gone) as MainPID of
// neo-drop-files.service, and the three checks that look into /proc/<pid>/root failed on it in the installer's own verify (E3c). The function runs here for
// real, cut out of verify.sh, on a fake /proc and a systemctl that names the pids in turn.
describe("drop_files_main_pid of verify.sh", () => {
	function run(
		pids: string[],
		nsOf: Record<string, string>,
		rootRun: string[],
	) {
		const dir = mkdtempSync(join(tmpdir(), "neo-mainpid-"));
		dirs.push(dir);
		const proc = join(dir, "proc");
		mkdirSync(join(proc, "1/ns"), { recursive: true });
		writeFileSync(join(proc, "1/ns/mnt"), "mnt:[1]");
		for (const [pid, ns] of Object.entries(nsOf)) {
			mkdirSync(join(proc, pid, "ns"), { recursive: true });
			writeFileSync(join(proc, pid, "ns/mnt"), ns);
		}
		for (const pid of rootRun)
			mkdirSync(join(proc, pid, "root/run"), { recursive: true });
		writeFileSync(join(dir, "pids"), `${pids.join("\n")}\n`);
		writeFileSync(join(dir, "n"), "0");
		const text = fn("drop_files_main_pid")
			.replaceAll('"/proc/', `"${proc}/`)
			.replace("/proc/1/ns/mnt", `${proc}/1/ns/mnt`)
			// readlink of a plain file stands for the link: print its content
			.replaceAll("readlink ", "cat ");
		const script = [
			// the n-th call of `systemctl show` names the n-th pid (the last one stays)
			`systemctl() { n=$(( $(cat '${dir}/n') + 1 )); echo $n > '${dir}/n'; p=$(sed -n "\${n}p" '${dir}/pids'); [ -n "$p" ] || p=$(tail -n 1 '${dir}/pids'); echo "$p"; }`,
			"sleep() { :; }",
			text,
			'out="$(drop_files_main_pid)"; echo "rc=$? pid=$out"',
		].join("\n");
		return String(
			spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" }).stdout,
		).trim();
	}
	test("skips a helper that is gone and one that still has the host's mount namespace, and returns the pid whose namespace is the unit's", () => {
		expect(
			run(["0", "100", "150", "200"], { "150": "mnt:[1]", "200": "mnt:[2]" }, [
				"150",
				"200",
			]),
		).toBe("rc=0 pid=200");
	});
	test("a pid that has its own namespace at once is returned at once", () => {
		expect(run(["300"], { "300": "mnt:[3]" }, ["300"])).toBe("rc=0 pid=300");
	});
	test("a unit that never gets its own namespace is a failure, not the host's /run", () => {
		expect(run(["150"], { "150": "mnt:[1]" }, ["150"])).toBe("rc=1 pid=");
	});
});
