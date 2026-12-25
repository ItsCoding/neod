import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Stage 74 (the public sign-in for apps): the units are the security surface, the stage runs here against stand-in commands in a
// temporary directory, and the verify, update, uninstall and release scripts are looked at as text.

const INSTALL = fileURLToPath(new URL("../../install/", import.meta.url));
const read = (path: string) => readFileSync(join(INSTALL, path), "utf8");

/** The values of a key in a unit file (comment lines do not count). */
function directives(text: string, key: string): string[] {
	return text
		.split("\n")
		.filter((line) => !line.startsWith("#") && line.startsWith(`${key}=`))
		.map((line) => line.slice(key.length + 1));
}
const one = (text: string, key: string) => directives(text, key).at(-1);

let root: string;
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "neo-signin-stage-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("neo-signin-public.service", () => {
	const unit = () => read("units/neo-signin-public.service");

	test("is a throwaway user whose only group is neo-signin, started by a connection and part of neod", () => {
		expect(one(unit(), "DynamicUser")).toBe("yes");
		expect(one(unit(), "SupplementaryGroups")).toBe("neo-signin");
		expect(directives(unit(), "User")).toEqual([]);
		expect(one(unit(), "After")).toBe("neo.service neo-signin-public.socket");
		// nothing a visitor can trigger may start neo
		expect(directives(unit(), "Wants")).toEqual([]);
		expect(one(unit(), "Requires")).toBe("neo-signin-public.socket");
		expect(one(unit(), "PartOf")).toBe("neo.service");
		expect(unit()).not.toContain("[Install]");
		expect(one(unit(), "ExecStart")).toBe(
			"/opt/neo/node/bin/node /opt/neo/current/app/dist/signin-public/main.js",
		);
		expect(directives(unit(), "Environment")).toEqual([
			"NEO_SIGNIN_API_SOCKET=/run/neo-signin/api.sock",
		]);
		expect(one(unit(), "Restart")).toBe("on-failure");
	});

	test("is sandboxed: no capability, no privilege, a read-only file system, no IP address at all", () => {
		const want: Record<string, string> = {
			ProtectSystem: "strict",
			ProtectHome: "yes",
			PrivateTmp: "yes",
			PrivateDevices: "yes",
			ProtectKernelTunables: "yes",
			ProtectKernelModules: "yes",
			ProtectKernelLogs: "yes",
			ProtectControlGroups: "yes",
			ProtectProc: "invisible",
			NoNewPrivileges: "yes",
			CapabilityBoundingSet: "",
			RestrictAddressFamilies: "AF_UNIX",
			IPAddressDeny: "any",
			PrivateNetwork: "yes",
			SystemCallArchitectures: "native",
			MemoryMax: "384M",
		};
		for (const [key, value] of Object.entries(want)) {
			expect(one(unit(), key), key).toBe(value);
		}
		expect(directives(unit(), "SystemCallFilter")).toEqual([
			"@system-service",
			"~@privileged @resources",
		]);
		expect(directives(unit(), "IPAddressAllow")).toEqual([]);
		expect(unit().replace(/^#.*$/gm, "")).not.toMatch(
			/NEO_SIGNIN_PUBLIC_PORT|AF_INET|localhost|127\.0\.0\.1/,
		);
	});

	test("sees nothing under /run but neod's socket folder, and nothing of the owner's", () => {
		const hidden = (one(unit(), "TemporaryFileSystem") ?? "").split(" ");
		for (const path of [
			"/run",
			"/dev/shm",
			"/mnt",
			"/srv",
			"/media",
			"/var/lib",
			"/var/log",
		]) {
			expect(hidden, path).toContain(`${path}:ro`);
		}
		for (const entry of hidden) expect(entry, entry).toMatch(/:ro$/);
		expect(directives(unit(), "BindReadOnlyPaths")).toEqual([
			"/run/neo-signin",
		]);
		expect(directives(unit(), "BindPaths")).toEqual([]);
	});

	test("owns no file: no state, no writable path, no secret", () => {
		for (const key of [
			"StateDirectory",
			"RuntimeDirectory",
			"ReadWritePaths",
			"EnvironmentFile",
			"LoadCredential",
		]) {
			expect(directives(unit(), key), key).toEqual([]);
		}
		expect(unit().replace(/^#.*$/gm, "")).not.toMatch(
			/\/var\/lib\/neo|\/etc\/neo|secret|neo\.db/,
		);
	});
});

describe("the socket, the folder and neo.service", () => {
	test("the socket is the one Caddy dials: owned by neo-caddy, mode 0600", () => {
		const socket = read("units/neo-signin-public.socket");
		expect(directives(socket, "ListenStream")).toEqual([
			"/run/neo-signin-public.sock",
		]);
		expect(one(socket, "SocketUser")).toBe("neo-caddy");
		expect(one(socket, "SocketMode")).toBe("0600");
		expect(one(socket, "PartOf")).toBe("neo.service");
		expect(one(socket, "WantedBy")).toBe("sockets.target neo.service");
	});

	test("only neod writes the folder of its socket, the group neo-signin only passes through", () => {
		const entries = read("tmpfiles/neo-signin.conf")
			.split("\n")
			.filter((line) => line !== "" && !line.startsWith("#"));
		expect(entries).toEqual(["d /run/neo-signin 2710 neo neo-signin -"]);
		expect(one(read("units/neo.service"), "ReadWritePaths")).toContain(
			"-/run/neo-signin",
		);
	});
});

/**
 * Runs stages of the installer against stand-ins (like install.sh: `set -e`, each stage sourced); the folders are in `dir`, the
 * commands that need root are recorded in calls.log. `active` says whether systemd reports the units as running.
 */
function stage(dir: string, stages = ["74-signin.sh"], active = false) {
	const sys = join(dir, "systemd");
	mkdirSync(sys, { recursive: true });
	const calls = join(dir, "calls.log");
	const script = [
		"set -euo pipefail",
		'. "$INSTALL/lib.sh"',
		'HERE="$INSTALL"',
		`NEO_SYSTEMD_DIR='${sys}'`,
		'NEO_UNIT="$NEO_SYSTEMD_DIR/neo.service"',
		`NEO_DROP_TMPFILES='${join(dir, "tmpfiles.d", "neo-drop.conf")}'`,
		`NEO_SIGNIN_TMPFILES='${join(dir, "tmpfiles.d", "neo-signin.conf")}'`,
		`NEO_STATE='${join(dir, "var-lib-neo")}'`,
		`CALLS='${calls}'`,
		'mkdir -p "$NEO_STATE"',
		'log() { echo "log: $*"; }',
		'warn() { echo "warn: $*"; }',
		'die() { echo "die: $*" >&2; exit 99; }',
		// install without -o/-g (the test does not run as root)
		'install() { local a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; command install "${a[@]}"; }',
		`systemctl() { echo "systemctl $*" >>"$CALLS"; case "$1" in is-active) return ${active ? 0 : 3} ;; esac; return 0; }`,
		`groupadd() { echo "groupadd $*" >>"$CALLS"; touch '${dir}'/"group-\${!#}"; }`,
		'systemd-tmpfiles() { echo "systemd-tmpfiles $*" >>"$CALLS"; }',
		`useradd() { echo "useradd $*" >>"$CALLS"; touch '${dir}'/"user-\${!#}"; }`,
		`getent() { case "$1" in group) [ -e '${dir}'/"group-$2" ] ;; passwd) [ -e '${dir}'/"user-$2" ] ;; *) return 1 ;; esac; }`,
		...stages.map((name) => `. "$INSTALL/stages/${name}"`),
		"echo STAGE_DONE",
	].join("\n");
	const r = spawnSync("bash", ["-c", script], {
		encoding: "utf8",
		env: { ...process.env, INSTALL: INSTALL.replace(/\/$/, "") },
	});
	const log = () => readFileSync(calls, "utf8").split("\n");
	return { ...r, sys, dir, log };
}

const UNITS = ["neo-signin-public.service", "neo-signin-public.socket"];

describe("stage 74, the sign-in", () => {
	test("makes the group and the folder, installs both units, enables the socket and starts nothing", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		const calls = r.log();
		const file = join(dir, "tmpfiles.d", "neo-signin.conf");
		expect(readFileSync(file, "utf8")).toBe(read("tmpfiles/neo-signin.conf"));
		const group = calls.indexOf("groupadd --system neo-signin");
		const create = calls.indexOf(`systemd-tmpfiles --create ${file}`);
		expect(group).toBeGreaterThan(-1);
		expect(create).toBeGreaterThan(group);
		// the owner of the socket Caddy dials exists before the socket unit can start
		expect(calls.join("\n")).toContain("useradd --system --gid neo-caddy");
		for (const unit of UNITS) {
			expect(readFileSync(join(r.sys, unit), "utf8")).toBe(
				read(`units/${unit}`),
			);
			expect(statSync(join(r.sys, unit)).mode & 0o777).toBe(0o644);
		}
		expect(calls).toContain(
			"systemctl enable --quiet neo-signin-public.socket",
		);
		// a connection starts the service: it is neither enabled nor started, and the socket waits for stage 90
		expect(
			calls.filter((line) =>
				/^systemctl .*\b(start|restart|try-restart)\b.*neo-signin/.test(line),
			),
		).toEqual([]);
		expect(
			calls.filter((line) =>
				/^systemctl enable.*neo-signin-public\.service/.test(line),
			),
		).toEqual([]);
	});

	test("a second run changes nothing and says so", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		stage(dir, undefined, true);
		const again = stage(dir, undefined, true);
		expect(again.status, again.stderr).toBe(0);
		expect(again.stdout).toContain("sign-in: no change");
		const calls = again.log();
		expect(
			calls.filter((line) => line.startsWith("groupadd --system neo-signin")),
		).toHaveLength(1);
		expect(
			calls.filter((line) => line === "systemctl daemon-reload"),
		).toHaveLength(1);
		// the first run's (the stand-in says the units are running), none of the second
		expect(calls.filter((line) => line.includes("restart"))).toHaveLength(2);
	});

	test("a changed unit is installed again and what was running is restarted without waiting", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const first = stage(dir, undefined, true);
		const unit = join(first.sys, "neo-signin-public.service");
		writeFileSync(unit, "[Service]\n");
		const again = stage(dir, undefined, true);
		expect(again.status, again.stderr).toBe(0);
		expect(readFileSync(unit, "utf8")).toBe(
			read("units/neo-signin-public.service"),
		);
		const calls = again.log();
		expect(calls).toContain(
			"systemctl try-restart --no-block neo-signin-public.socket",
		);
		expect(calls).toContain(
			"systemctl restart --no-block neo-signin-public.service",
		);
	});

	test("stage 50 makes the folder before neo.service is installed", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir, ["50-service.sh"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		const calls = r.log();
		const file = join(dir, "tmpfiles.d", "neo-signin.conf");
		const create = calls.indexOf(`systemd-tmpfiles --create ${file}`);
		expect(create).toBeGreaterThan(-1);
		expect(calls.indexOf("systemctl daemon-reload")).toBeGreaterThan(create);
	});
});

describe("the rest of the installer", () => {
	test("the first run, an update, a rollback and the state lock start the socket, never the service by itself", () => {
		for (const script of [
			"stages/90-first-run.sh",
			"update/run.sh",
			"update/rollback.sh",
		]) {
			expect(read(script), script).toContain("neo-signin-public.socket");
			expect(read(script), script).not.toContain("neo-signin-public.service");
		}
		const units = read("state-lock/units.list").split("\n");
		expect(units).toContain("neo-signin-public.socket");
		expect(units).toContain("neo-signin-public.service ondemand");
		expect(read("state-lock/rewire.sh")).toContain("neo-signin-public.socket");
	});

	test("uninstall removes the units, the tmpfiles entry and the runtime folder", () => {
		const text = read("uninstall.sh");
		for (const part of [
			"neo-signin-public.service",
			"neo-signin-public.socket",
			"NEO_SIGNIN_TMPFILES",
			"NEO_SIGNIN_RUN",
		]) {
			expect(text, part).toContain(part);
		}
	});

	test("verify.sh checks the sandbox, the socket and that no test switch is set", () => {
		const text = read("verify.sh");
		for (const part of [
			"neo-signin-public.socket",
			"neo-signin-public.service",
			"signin_ip_filter_is_deny_all",
			"signin_has_no_test_switch",
			"NEO_SIGNIN_PUBLIC_PORT",
		]) {
			expect(text, part).toContain(part);
		}
	});

	test("the release check wants the compiled service, the units and a confined bundle", () => {
		const text = read("release/verify-tarball.sh");
		for (const path of [
			"app/dist/signin-public/main.js",
			"app/dist/signin-public/server.js",
			"app/dist/signin-public/provider.js",
			"app/dist/signin-public/adapter.js",
			"app/dist/signin-public/api-client.js",
			"app/dist/signin-public/limits.js",
			"app/dist/signin-public/pages.js",
			"app/dist/signin-public/script.js",
			"install/stages/74-signin.sh",
			"install/units/neo-signin-public.service",
			"install/units/neo-signin-public.socket",
			"install/tmpfiles/neo-signin.conf",
		]) {
			expect(text, path).toContain(path);
		}
		expect(text).toContain(
			"find \"$signin_public_dir\" -type f -name '*.js' ! -name 'test-support.js'",
		);
		expect(text).toContain(
			"the sign-in public service imports code from outside its folder that is not checked",
		);
	});
});
