import { spawnSync } from "node:child_process";
import {
	existsSync,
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

// Stage 74 (neo Drop's two services): the units are the security surface, the stage runs here against stand-in commands in a
// temporary directory, and the verify, uninstall and release checks are looked at as text.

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
	root = mkdtempSync(join(tmpdir(), "neo-drop-stage-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("neo-drop-public.service", () => {
	const unit = read("units/neo-drop-public.service");

	test("is a throwaway user whose only group is neo-drop, started by and part of neod", () => {
		expect(one(unit, "DynamicUser")).toBe("yes");
		expect(one(unit, "SupplementaryGroups")).toBe("neo-drop");
		expect(directives(unit, "User")).toEqual([]);
		expect(one(unit, "After")).toBe("neo.service neo-drop-public.socket");
		// H-I1: nothing a guest can trigger may start neo (it is stopped on purpose during an update's database copy)
		expect(directives(unit, "Wants")).toEqual([]);
		expect(one(unit, "Requires")).toBe("neo-drop-public.socket");
		expect(one(unit, "PartOf")).toBe("neo.service");
		expect(one(unit, "ExecStart")).toBe(
			"/opt/neo/node/bin/node /opt/neo/current/app/dist/drop/public/main.js",
		);
		// no port, no hostname, none of the test switches: it listens on the socket systemd passes it
		expect(one(unit, "Environment")).toBe(
			"NEO_DROP_API_SOCKET=/run/neo-drop/api.sock",
		);
		expect(one(unit, "Restart")).toBe("on-failure");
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
			NoNewPrivileges: "yes",
			CapabilityBoundingSet: "",
			RestrictAddressFamilies: "AF_UNIX",
			IPAddressDeny: "any",
			PrivateNetwork: "yes",
			SystemCallArchitectures: "native",
			MemoryMax: "256M",
		};
		for (const [key, value] of Object.entries(want)) {
			expect(one(unit, key), key).toBe(value);
		}
		expect(directives(unit, "SystemCallFilter")).toEqual([
			"@system-service",
			"~@privileged @resources",
		]);
	});

	// F-m1 of the final review: an RCE here must not reach neo at 127.0.0.1:8080 (a made-up X-Forwarded-For lifts the per-address
	// limits there) or the sockets of the host under /run.
	test("has no IP address (none allowed, not even loopback, only AF_UNIX) and no test switch", () => {
		expect(directives(unit, "IPAddressAllow")).toEqual([]);
		expect(one(unit, "RestrictAddressFamilies")).toBe("AF_UNIX");
		const text = unit.replace(/^#.*$/gm, "");
		expect(text).not.toMatch(
			/NEO_DROP_PUBLIC_PORT|NEO_DROP_ORIGIN_HTTP|NEO_DROP_PUBLIC_CHUNK_BYTES|AF_INET|localhost|127\.0\.0\.1/,
		);
	});

	test("sees nothing under /run but neod's folder, bound read-only (api.sock is in it)", () => {
		const hidden = (one(unit, "TemporaryFileSystem") ?? "").split(" ");
		expect(hidden).toContain("/run:ro");
		expect(directives(unit, "BindReadOnlyPaths")).toEqual(["/run/neo-drop"]);
		expect(directives(unit, "BindPaths")).toEqual([]);
	});

	// m-2 of review-5: a throwaway user still reads what is world-readable (shares under /mnt are often 0755).
	test("hides the places where the owner's data lives, read-only (a bug in the internet-facing process finds nothing there)", () => {
		const hidden = (one(unit, "TemporaryFileSystem") ?? "").split(" ");
		for (const path of [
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
	});

	test("owns no file: no state, no data folder, no writable path, no secret", () => {
		for (const key of [
			"StateDirectory",
			"ReadWritePaths",
			"BindPaths",
			"EnvironmentFile",
			"LoadCredential",
		]) {
			expect(directives(unit, key), key).toEqual([]);
		}
		// it never names the Drop data, the database or the state folder
		expect(unit.replace(/^#.*$/gm, "")).not.toMatch(
			/\/var\/lib\/neo|\/etc\/neo|neo\.db|\/drop\/(root|staging|id|sock)/,
		);
	});
});

describe("neo-drop-public.socket", () => {
	const socket = read("units/neo-drop-public.socket");
	const unit = read("units/neo-drop-public.service");

	test("is the socket Caddy dials: /run/neo-drop-public.sock, owned by the user of Caddy, mode 0600, one service", () => {
		expect(directives(socket, "ListenStream")).toEqual([
			"/run/neo-drop-public.sock",
		]);
		expect(one(socket, "SocketUser")).toBe("neo-caddy");
		expect(one(socket, "SocketGroup")).toBe("neo-caddy");
		expect(one(socket, "SocketMode")).toBe("0600");
		expect(one(socket, "Accept")).toBe("no");
		expect(one(socket, "WantedBy")).toBe("sockets.target neo.service");
	});

	test("the service takes it from systemd: it needs the socket, and makes no socket of its own", () => {
		expect(one(unit, "Requires")).toBe("neo-drop-public.socket");
		const caddy = readFileSync(
			fileURLToPath(
				new URL(
					"../../apps/server/src/drop/internal-protocol.ts",
					import.meta.url,
				),
			),
			"utf8",
		);
		expect(caddy).toContain('DROP_PUBLIC_SOCKET = "/run/neo-drop-public.sock"');
		const main = readFileSync(
			fileURLToPath(
				new URL("../../apps/server/src/drop/public/main.ts", import.meta.url),
			),
			"utf8",
		);
		expect(main).toContain("listenTargetOf");
	});

	// H-I1 of the hardening review: the socket kept listening while neo was stopped, and a guest request started the service,
	// which pulled neo up again in the middle of stage 40's database copy and release swap.
	test("stops with neod (PartOf) and nothing in the Drop units can pull neo.service up", () => {
		expect(one(socket, "PartOf")).toBe("neo.service");
		for (const file of [
			"units/neo-drop-public.socket",
			"units/neo-drop-public.service",
			"units/neo-drop-files.service",
		]) {
			const text = read(file);
			for (const key of [
				"Wants",
				"Requires",
				"Requisite",
				"BindsTo",
				"Upholds",
			]) {
				for (const value of directives(text, key)) {
					expect(value.split(/\s+/), `${file} ${key}`).not.toContain(
						"neo.service",
					);
				}
			}
		}
		// neo.service itself names no Drop unit (the socket's WantedBy=neo.service only links it into neo.service.wants)
		const neo = read("units/neo.service");
		expect(neo.replace(/^#.*$/gm, "")).not.toMatch(/neo-drop-/);
	});

	test("removes the socket file when it stops (an uninstall leaves no dead /run/neo-drop-public.sock)", () => {
		expect(one(socket, "RemoveOnStop")).toBe("yes");
	});

	test("the update's failure path and the rollback start the Drop socket again after they start neod", () => {
		for (const script of ["update/run.sh", "update/rollback.sh"]) {
			const text = read(script).replace(/^\s*#.*$/gm, "");
			expect(text, script).toContain(
				"systemctl start --no-block neo-drop-files.service neo-drop-public.socket",
			);
			expect(text.indexOf("systemctl start neo.service"), script).toBeLessThan(
				text.indexOf("neo-drop-public.socket"),
			);
		}
	});

	test("the Caddy gateway user is not a group of the public service (that would open Caddy's admin socket)", () => {
		expect(one(unit, "SupplementaryGroups")).toBe("neo-drop");
		expect(unit.replace(/^#.*$/gm, "")).not.toContain("neo-caddy");
	});
});

describe("neo.service and the Drop runtime folder", () => {
	const unit = read("units/neo.service");
	const tmpfiles = read("tmpfiles/neo-drop.conf")
		.split("\n")
		.filter((line) => line.trim() !== "" && !line.startsWith("#"));

	test("/run/neo-drop is made by tmpfiles.d (neo:neo-drop, 2710, never cleaned up), not by the unit", () => {
		expect(tmpfiles).toEqual(["d /run/neo-drop 2710 neo neo-drop -"]);
	});

	// systemd (exec-invoke.c, setup_exec_directory) sets the mode and owner of every RuntimeDirectory again at the start of every
	// command of the unit, the "+" ExecStartPre= lines included: the first fix (chgrp and chmod in ExecStartPre=) ended as neo:neo
	// 0711 without the setgid bit, which made api.sock group neo and unreachable for the public service.
	test("neo.service does not know /run/neo-drop as a RuntimeDirectory and does not chgrp or chmod it", () => {
		expect(one(unit, "RuntimeDirectory")).toBe("neo");
		expect(directives(unit, "ExecStartPre")).toEqual([]);
		expect(unit.replace(/^#.*$/gm, "")).not.toMatch(/chgrp|chmod/);
	});

	test("neo.service may write /run/neo-drop (ProtectSystem=strict makes /run read-only otherwise)", () => {
		expect(one(unit, "ProtectSystem")).toBe("strict");
		expect(one(unit, "ReadWritePaths")?.split(" ")).toContain("-/run/neo-drop");
	});

	// I-3 of review-6: a path in ReadWritePaths= that is missing fails the unit with 226/NAMESPACE, and neo.service has to start on
	// a host where a later stage (or a feature) has not made its folder yet: the update's failure path and the rollback start it.
	test("every ReadWritePaths= path of neo.service that may not exist yet has the '-' (only the state folder, made by stage 20, has none)", () => {
		const paths = (one(unit, "ReadWritePaths") ?? "").split(" ");
		expect(paths).toContain("/var/lib/neo");
		for (const path of paths.filter((entry) => entry !== "/var/lib/neo")) {
			expect(path, path).toMatch(/^-\//);
		}
		// the same for every other path the unit needs at start
		expect(directives(unit, "BindPaths")).toEqual([]);
		expect(directives(unit, "BindReadOnlyPaths")).toEqual([]);
		expect(directives(unit, "InaccessiblePaths")).toEqual([]);
	});

	test("the Drop units' bind sources and read-write paths are only Drop's: a missing one fails Drop's own start, never neo.service", () => {
		const files = read("units/neo-drop-files.service");
		const sources = [
			...(one(files, "BindPaths") ?? "").split(" "),
			...(one(files, "BindReadOnlyPaths") ?? "").split(" "),
		].map((pair) => pair.split(":")[0] ?? "");
		for (const source of sources) expect(source).toMatch(/^\/run\/neo-drop\//);
		expect(one(files, "InaccessiblePaths")?.split(" ")).toEqual([
			"-/etc/neo",
			"-/var/lib/neo-gateway",
			"-/var/lib/neonotesnas",
		]);
		expect(one(files, "ReadWritePaths")).toBe(
			"/drop/root /drop/staging /drop/sock",
		);
		expect(
			directives(read("units/neo-drop-public.service"), "ReadWritePaths"),
		).toEqual([]);
	});

	// The installer order: neo.service is installed by stage 50, started by an update's failure path from then on.
	test("stage 50 makes the group and /run/neo-drop before it installs neo.service; stage 74 still does it again", () => {
		const stage50 = read("stages/50-service.sh").replace(/^#.*$/gm, "");
		expect(stage50).toContain("ensure_drop_runtime_folder");
		expect(stage50.indexOf("ensure_drop_runtime_folder")).toBeLessThan(
			stage50.indexOf(
				'install -m 0644 -o root -g root "$HERE/units/neo.service"',
			),
		);
		expect("20-user-dirs.sh" < "50-service.sh").toBe(true);
		expect(read("stages/74-drop.sh")).toContain("ensure_drop_runtime_folder");
		const lib = read("lib.sh");
		const body = lib.slice(lib.indexOf("ensure_drop_runtime_folder() {"));
		expect(body.indexOf("groupadd --system")).toBeLessThan(
			body.indexOf("systemd-tmpfiles --create"),
		);
	});

	test("the file process's socket folder is neod's alone (mode 0700): the group reaches api.sock and nothing else", () => {
		const target = readFileSync(
			join(
				fileURLToPath(
					new URL("../../apps/server/src/drop/files/", import.meta.url),
				),
				"target.ts",
			),
			"utf8",
		);
		expect(target).toContain(
			"mkdir(socketDir, { recursive: true, mode: 0o700 })",
		);
		expect(target).toContain("mkdir(idDir, { recursive: true, mode: 0o700 })");
	});
});

describe("neo-drop-files.service: no way to neod (same uid) from inside", () => {
	const unit = read("units/neo-drop-files.service");

	test("its own PID namespace, IPC namespace, keyring, /proc with pids only and other users' /proc entries hidden", () => {
		const want: Record<string, string> = {
			PrivatePIDs: "yes",
			PrivateIPC: "yes",
			KeyringMode: "private",
			ProcSubset: "pid",
			ProtectProc: "invisible",
			PrivateNetwork: "yes",
			RestrictAddressFamilies: "AF_UNIX",
			NoNewPrivileges: "yes",
			CapabilityBoundingSet: "",
		};
		for (const [key, value] of Object.entries(want)) {
			expect(one(unit, key), key).toBe(value);
		}
	});

	test("hides /run (the sockets of neod, the helper, Docker, D-Bus) and every place where state or shares live, read-only", () => {
		const hidden = (one(unit, "TemporaryFileSystem") ?? "").split(" ");
		for (const path of [
			"/dev/shm",
			"/run",
			"/var/lib",
			"/var/log",
			"/var/cache",
			"/var/spool",
			"/var/backups",
			"/var/mail",
			"/srv",
			"/mnt",
			"/media",
			"/home",
			"/root",
		]) {
			expect(hidden, path).toContain(`${path}:ro`);
		}
		// every entry is read-only: nothing can be written (or filled up in memory) in the hidden places
		for (const entry of hidden) expect(entry, entry).toMatch(/:ro$/);
	});

	test("the Drop folders are bound from places that sort before the places that are hidden (systemd mounts by destination)", () => {
		const binds = [
			...(one(unit, "BindPaths") ?? "").split(" "),
			...(one(unit, "BindReadOnlyPaths") ?? "").split(" "),
		].map((pair) => pair.split(":")[1] ?? "");
		const hidden = (one(unit, "TemporaryFileSystem") ?? "")
			.split(" ")
			.map((entry) => entry.split(":")[0] ?? "")
			// /dev/shm (PrivateDevices leaves the host's) holds no bind source and sorts before /drop on its own
			.filter((path) => path !== "/dev/shm");
		expect(binds.length).toBe(4);
		for (const bind of binds) {
			for (const hide of hidden) {
				expect(bind < hide, `${bind} before ${hide}`).toBe(true);
			}
		}
	});

	test("the process is PID 1 of its namespace: it handles SIGTERM and SIGINT and starts no other process", () => {
		const dir = fileURLToPath(
			new URL("../../apps/server/src/drop/files/", import.meta.url),
		);
		const main = readFileSync(join(dir, "main.ts"), "utf8");
		expect(main).toContain('process.on("SIGTERM"');
		expect(main).toContain('process.on("SIGINT"');
		// m-10 of review-6: as PID 1 the process ignores SIGTERM until a handler exists, so the handlers come before the start-up
		// checks and `listen`
		const code = main.replace(/^\s*\/\/.*$/gm, "");
		for (const signal of ["SIGTERM", "SIGINT"]) {
			const handler = code.indexOf(`process.on("${signal}"`);
			expect(handler, signal).toBeGreaterThan(-1);
			expect(handler, signal).toBeLessThan(
				code.indexOf("await checkStartupIds"),
			);
			expect(handler, signal).toBeLessThan(code.indexOf("await server.listen"));
		}
		for (const file of ["main.ts", "server.ts", "startup.ts", "protocol.ts"]) {
			expect(readFileSync(join(dir, file), "utf8"), file).not.toMatch(
				/child_process|worker_threads/,
			);
		}
	});

	// m-13 of review-6, checked with `systemd-analyze syscall-filter` on systemd 257: @system-service includes @keyring (keyctl,
	// add_key, request_key) and @ipc (process_vm_readv, process_vm_writev); ptrace and pidfd_getfd are @debug and not in it.
	test("the syscall filter takes out the keyring calls and process_vm_readv/writev, which @system-service allows", () => {
		expect(directives(unit, "SystemCallFilter")).toEqual([
			"@system-service",
			"~@privileged @resources",
			"~@keyring process_vm_readv process_vm_writev",
		]);
		expect(unit).not.toMatch(/has no keyctl|has no ptrace, process_vm_readv/);
	});

	test("the comment of the unit says what else was looked at (groups of the user, sockets, shared memory, keys)", () => {
		for (const word of [
			"initgroups",
			"PrivatePIDs",
			"PrivateIPC",
			"KeyringMode",
			"Abstract unix sockets",
		]) {
			expect(unit, word).toContain(word);
		}
	});
});

describe("the other places that know the units", () => {
	test("neod may restart the file process and may not control the public service", () => {
		const rules = read("polkit/51-neo-gateway.rules");
		expect(rules).toContain("neo-drop-files.service");
		expect(rules).not.toContain("neo-drop-public");
	});

	test("stage 90 starts both once neod answers; stage 74 comes before the gateway's", () => {
		const last = read("stages/90-first-run.sh");
		expect(last).toContain(
			"systemctl start --no-block neo-drop-files.service neo-drop-public.socket neo-drop-public.service",
		);
		expect(last.indexOf("healthz")).toBeLessThan(
			last.indexOf("neo-drop-files.service"),
		);
		expect("74-drop.sh" < "75-gateway.sh").toBe(true);
		// the restart hint names the real unit
		expect(last).toContain("then \\`systemctl restart neo\\`");
	});

	test("verify checks both units, the socket's mode and group, the folders and the sandbox", () => {
		const verify = read("verify.sh");
		for (const needle of [
			"neo-drop-public: DynamicUser=yes",
			"neo-drop-public: CapabilityBoundingSet is empty",
			"neo-drop-public: IPAddressDeny=any and no IPAddressAllow",
			"neo-drop-public: RestrictAddressFamilies=AF_UNIX",
			"neo-drop-public: PrivateNetwork=yes",
			"none of the test switches (NEO_DROP_ORIGIN_HTTP, NEO_DROP_PUBLIC_PORT, NEO_DROP_PUBLIC_CHUNK_BYTES)",
			"/run inside the unit holds only neo-drop and systemd",
			"neo-drop-public.socket is enabled and listening",
			'mode_is "$NEO_DROP_PUBLIC_SOCKET" 600 "$NEO_CADDY_USER:$NEO_CADDY_USER"',
			'is 0660 $NEO_USER:$NEO_DROP_GROUP"',
			'"$NEO_DROP_DIR is 0700 neo:neo"',
			// /run/neo-drop is 2710 neo:neo-drop and neo.service is not its RuntimeDirectory
			'"$NEO_DROP_RUN is 2710 $NEO_USER:$NEO_DROP_GROUP"',
			'mode_is "$NEO_DROP_RUN" 2710 "$NEO_USER:$NEO_DROP_GROUP"',
			'cmp -s "$HERE/tmpfiles/neo-drop.conf" "$NEO_DROP_TMPFILES"',
			// the file process's socket is neo's alone
			"files.sock has no bit for group or others",
			// the same-uid routes to neo are closed, as systemd applies them
			'"PrivatePIDs yes"',
			'"PrivateIPC yes"',
			'"ProcSubset pid"',
			'"ProtectProc invisible"',
			'"KeyringMode private"',
			'"PrivateNetwork yes"',
			"sees only its own process in /proc",
		]) {
			expect(verify, needle).toContain(needle);
		}
		// the whole line: the unit's RuntimeDirectory is exactly `neo` (a longer name would also start with these words)
		expect(
			verify
				.split("\n")
				.some((l) =>
					/^check "unit: RuntimeDirectory=neo \(.*\)" ".*" prop_is RuntimeDirectory neo$/.test(
						l,
					),
				),
		).toBe(true);
		expect(verify).not.toContain("RuntimeDirectory=neo neo-drop");
		// the old check (loopback allowed) is gone
		expect(verify).not.toContain("only loopback allowed");
	});

	test("the uninstaller removes both units, the tmpfiles file, the runtime folder and the empty mount points", () => {
		const text = read("uninstall.sh");
		expect(text).toContain(
			"systemctl disable --now neo-drop-files.service neo-drop-public.service",
		);
		expect(text).toContain("systemctl disable --now neo-drop-public.socket");
		expect(text).toContain("neo-drop-public.socket");
		expect(text).toContain('"$NEO_DROP_TMPFILES"');
		expect(text).toContain('rm -rf "${NEO_DROP_RUN:?}"');
		expect(text).toContain("rmdir $NEO_DROP_MOUNTS");
	});

	test("the release check looks for the compiled entries, the units and a public bundle with no database or file system", () => {
		const text = read("release/verify-tarball.sh");
		for (const path of [
			"app/dist/drop/public/main.js",
			"app/dist/listen-fd.js",
			"app/dist/drop/public/assets.js",
			"app/dist/drop/public/assets-direct.js",
			"app/dist/drop/public/assets-room.js",
			"app/dist/drop/public/room-socket.js",
			"app/dist/drop/files/main.js",
			"install/stages/74-drop.sh",
			"install/units/neo-drop-public.service",
			"install/units/neo-drop-public.socket",
			"install/tmpfiles/neo-drop.conf",
		]) {
			expect(text, path).toContain(path);
		}
		// the public unit may not allow an IP address or set a test switch, and the socket is the one Caddy dials
		expect(text).toContain("IPAddressDeny=any");
		expect(text).toContain("RestrictAddressFamilies=AF_UNIX");
		expect(text).toContain("SocketUser=neo-caddy");
		expect(text).toContain("imports the database, the file system");
	});

	// m-1 of review-5: the first version looked one folder deep and did not follow imports.
	test("the release check scans the public folder at any depth, plus the two modules it imports from outside, and refuses a new import", () => {
		const text = read("release/verify-tarball.sh");
		expect(text).toContain("find \"$drop_public_dir\" -type f -name '*.js'");
		expect(text).not.toContain('"$NEO"/app/dist/drop/public/*.js');
		expect(text).toContain("$NEO/app/dist/drop/internal-protocol.js");
		expect(text).toContain("$NEO/app/dist/auth/ratelimit.js");
		expect(text).toContain("$NEO/app/dist/listen-fd.js");
		expect(text).toContain(
			"imports code from outside its folder that is not checked",
		);
	});
});

/**
 * Runs stages of the installer, in the given order, against stand-ins (like install.sh: `set -e`, each stage sourced); the folders
 * are in `dir`, the commands that need root are recorded in calls.log. A stage name `fail` stands for a stage that fails.
 */
function stage(dir: string, stages: string[] = ["74-drop.sh"]) {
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
		'NEO_DROP_DIR="$NEO_STATE/drop"',
		'NEO_DROP_STAGING="$NEO_STATE/drop-staging"',
		`NEO_DROP_MOUNT_ROOT='${join(dir, "drop")}'`,
		'NEO_DROP_MOUNTS="$NEO_DROP_MOUNT_ROOT/root $NEO_DROP_MOUNT_ROOT/staging $NEO_DROP_MOUNT_ROOT/id $NEO_DROP_MOUNT_ROOT/sock"',
		`CALLS='${calls}'`,
		'mkdir -p "$NEO_STATE"',
		'log() { echo "log: $*"; }',
		'warn() { echo "warn: $*"; }',
		'die() { echo "die: $*" >&2; exit 99; }',
		// install without -o/-g (the test does not run as root)
		'install() { local a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; command install "${a[@]}"; }',
		'systemctl() { echo "systemctl $*" >>"$CALLS"; case "$1" in is-active) return 0 ;; esac; return 0; }',
		`groupadd() { echo "groupadd $*" >>"$CALLS"; touch '${join(dir, "group-made")}'; }`,
		'systemd-tmpfiles() { echo "systemd-tmpfiles $*" >>"$CALLS"; }',
		`useradd() { echo "useradd $*" >>"$CALLS"; touch '${join(dir, "user-made")}'; }`,
		`getent() { case "$1" in group) [ -e '${join(dir, "group-made")}' ] ;; passwd) [ -e '${join(dir, "user-made")}' ] ;; *) return 1 ;; esac; }`,
		...stages.map((name) =>
			name === "fail"
				? 'echo "stage fails" >>"$CALLS"; false'
				: `. "$INSTALL/stages/${name}"`,
		),
		"echo STAGE_DONE",
	].join("\n");
	const r = spawnSync("bash", ["-c", script], {
		encoding: "utf8",
		env: { ...process.env, INSTALL: INSTALL.replace(/\/$/, "") },
	});
	return { ...r, sys, calls, dir };
}

describe("stage 74", () => {
	test("makes the group, the Drop folders (0700), the mount points (0755) and installs and enables both units", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(r.stdout).toContain("STAGE_DONE");
		const calls = readFileSync(r.calls, "utf8");
		expect(calls).toContain("groupadd --system neo-drop");
		expect(calls).toContain(
			"systemctl enable --quiet neo-drop-files.service neo-drop-public.service neo-drop-public.socket",
		);
		// the owner of the socket Caddy dials exists before the socket unit can start (stage 75 comes later)
		expect(calls).toContain("useradd --system --gid neo-caddy");
		expect(calls.match(/daemon-reload/g)).toHaveLength(1);
		for (const folder of ["var-lib-neo/drop", "var-lib-neo/drop-staging"]) {
			expect(statSync(join(dir, folder)).mode & 0o777, folder).toBe(0o700);
		}
		for (const mount of [
			"drop",
			"drop/root",
			"drop/staging",
			"drop/id",
			"drop/sock",
		]) {
			expect(statSync(join(dir, mount)).mode & 0o777, mount).toBe(0o755);
		}
		for (const unit of [
			"neo-drop-files.service",
			"neo-drop-public.service",
			"neo-drop-public.socket",
		]) {
			expect(readFileSync(join(r.sys, unit), "utf8")).toBe(
				read(`units/${unit}`),
			);
			expect(statSync(join(r.sys, unit)).mode & 0o777).toBe(0o644);
		}
	});

	test("a second run changes nothing: no new group, no reload, no restart, and it says so", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		stage(dir);
		const again = stage(dir);
		expect(again.status, again.stderr).toBe(0);
		expect(again.stdout).toContain("drop: no change");
		const calls = readFileSync(again.calls, "utf8");
		expect(calls.match(/groupadd/g)).toHaveLength(1);
		expect(calls.match(/daemon-reload/g)).toHaveLength(1);
		// the two restarts are the first run's (the stand-in says both units are running); the second run adds none
		expect(calls.match(/try-restart/g)).toHaveLength(2);
	});

	test("a changed unit is installed again and the running service is restarted without waiting", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const first = stage(dir);
		const unit = join(first.sys, "neo-drop-public.service");
		rmSync(unit);
		expect(existsSync(unit)).toBe(false);
		const again = stage(dir);
		expect(again.status, again.stderr).toBe(0);
		expect(readFileSync(unit, "utf8")).toBe(
			read("units/neo-drop-public.service"),
		);
		const calls = readFileSync(again.calls, "utf8");
		expect(calls.match(/daemon-reload/g)).toHaveLength(2);
		// the public service needs the socket: a restart of the socket stops it, so it is started again explicitly
		expect(calls).toContain("restart --no-block neo-drop-public.service");
		expect(calls).toContain("try-restart --no-block neo-drop-public.socket");
		expect(calls).toContain("try-restart --no-block neo-drop-files.service");
	});

	test("installs the tmpfiles.d file and creates /run/neo-drop from it, after the group exists", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		const file = join(dir, "tmpfiles.d", "neo-drop.conf");
		expect(readFileSync(file, "utf8")).toBe(read("tmpfiles/neo-drop.conf"));
		expect(statSync(file).mode & 0o777).toBe(0o644);
		const calls = readFileSync(r.calls, "utf8").split("\n");
		const create = calls.indexOf(`systemd-tmpfiles --create ${file}`);
		expect(create, calls.join("\n")).toBeGreaterThan(-1);
		// the entry names the group neo-drop: it has to exist when the folder is made
		expect(calls.indexOf("groupadd --system neo-drop")).toBeLessThan(create);
	});

	test("makes the folder on every run (a removed folder or one an earlier build left at neo:neo 0711 is repaired), and a changed file is replaced", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		stage(dir);
		const file = join(dir, "tmpfiles.d", "neo-drop.conf");
		writeFileSync(file, "d /run/neo-drop 0711 neo neo -\n");
		const again = stage(dir);
		expect(again.status, again.stderr).toBe(0);
		expect(readFileSync(file, "utf8")).toBe(read("tmpfiles/neo-drop.conf"));
		const creates = readFileSync(again.calls, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("systemd-tmpfiles --create"));
		expect(creates).toHaveLength(2);
	});

	test("an existing Drop folder keeps its files", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		mkdirSync(join(dir, "var-lib-neo/drop/items"), { recursive: true });
		const r = stage(dir);
		expect(r.status, r.stderr).toBe(0);
		expect(existsSync(join(dir, "var-lib-neo/drop/items"))).toBe(true);
	});
});

// I-3 of review-6: neo.service must be startable as soon as stage 50 has installed it, because the update's failure path
// (install/update/run.sh) and the rollback start it, and stage 74 may never have run (a stage from 55 to 73 failed).
describe("stage 50 and an update that fails before stage 74", () => {
	/** What a start of the installed neo.service needs from the Drop parts, read from the unit and the recorded commands. */
	function neoCanStart(r: ReturnType<typeof stage>) {
		const unit = readFileSync(join(r.sys, "neo.service"), "utf8");
		const rw = (one(unit, "ReadWritePaths") ?? "").split(" ");
		const calls = readFileSync(r.calls, "utf8").split("\n");
		return {
			unit,
			rw,
			calls,
			// a ReadWritePaths= entry without "-" has to exist when the unit starts (226/NAMESPACE otherwise)
			missingRequired: rw.filter(
				(path) => !path.startsWith("-") && path !== "/var/lib/neo",
			),
		};
	}

	test("makes the group, installs the tmpfiles file and creates /run/neo-drop before neo.service is installed (the reload comes after the unit is written)", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		const r = stage(dir, ["50-service.sh"]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		const file = join(dir, "tmpfiles.d", "neo-drop.conf");
		expect(readFileSync(file, "utf8")).toBe(read("tmpfiles/neo-drop.conf"));
		const calls = readFileSync(r.calls, "utf8").split("\n");
		const group = calls.indexOf("groupadd --system neo-drop");
		const create = calls.indexOf(`systemd-tmpfiles --create ${file}`);
		const reload = calls.indexOf("systemctl daemon-reload");
		expect(group).toBeGreaterThan(-1);
		expect(create).toBeGreaterThan(group);
		expect(reload).toBeGreaterThan(create);
		expect(readFileSync(join(r.sys, "neo.service"), "utf8")).toBe(
			read("units/neo.service"),
		);
	});

	test("an update that fails in a stage between 55 and 73: stage 74 never ran, and the unit that run.sh starts finds everything it needs", () => {
		const dir = mkdtempSync(join(root, "stage-"));
		// stages 50 and 55..73 in install.sh order; the failure is the first of them after 50 (apt, docker, network: any)
		const r = stage(dir, ["50-service.sh", "fail", "74-drop.sh"]);
		expect(r.status).not.toBe(0);
		expect(r.stdout).not.toContain("STAGE_DONE");
		const start = neoCanStart(r);
		// stage 74 did not run: no Drop unit, no mount points, no Drop folders
		expect(existsSync(join(r.sys, "neo-drop-files.service"))).toBe(false);
		expect(existsSync(join(dir, "drop"))).toBe(false);
		// ... and the group and the tmpfiles file are there, the folder was made from it
		expect(start.calls).toContain("groupadd --system neo-drop");
		expect(start.calls).toContain(
			`systemd-tmpfiles --create ${join(dir, "tmpfiles.d", "neo-drop.conf")}`,
		);
		expect(existsSync(join(dir, "tmpfiles.d", "neo-drop.conf"))).toBe(true);
		// the unit would start even if the folder were missing: its path has the "-", and nothing else it needs comes from stage 74
		expect(start.rw).toContain("-/run/neo-drop");
		expect(start.missingRequired).toEqual([]);
	});

	test("a host where neo.service is installed and stage 74 never ran (an old build, a stage that failed): the unit has no hard dependency on Drop", () => {
		const unit = read("units/neo.service").replace(/^#.*$/gm, "");
		// nothing in the unit names the group, the Drop folders or the Drop mount points
		expect(unit).not.toMatch(
			/neo-drop[^\s]*\.service|SupplementaryGroups|\/drop\//,
		);
		expect(directives(unit, "Requires")).toEqual([]);
		expect(directives(unit, "BindsTo")).toEqual([]);
		expect(one(unit, "ReadWritePaths")).toContain(" -/run/neo-drop");
	});

	test("rollback.sh and run.sh start neo.service as it is: neither touches the unit or the folder, so the unit alone has to be startable", () => {
		for (const script of ["update/run.sh", "update/rollback.sh"]) {
			const text = read(script).replace(/^\s*#.*$/gm, "");
			expect(text, script).toContain("systemctl start neo.service");
			expect(text, script).not.toMatch(
				/neo\.service["' ]*\$|install -m .*neo\.service|\/run\/neo-drop/,
			);
		}
	});
});
