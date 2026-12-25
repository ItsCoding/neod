import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	chmodSync,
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
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import { createMockRemote } from "../mock/remote-server.js";
import { resolveCoolifyFolders } from "./coolify.js";
import {
	parseBrowse,
	parseDisks,
	parseProjects,
	parseStandalone,
	parseTest,
} from "./parse.js";
import { createRealRemote, type SpawnFn } from "./real.js";
import {
	classifySshFailure,
	describeRsyncFailure,
	fingerprintOfBlob,
	makeSshFiles,
	parseKeyscan,
	parseRsyncVersion,
	RSYNC_MIN_VERSION,
	rsyncHost,
	rsyncPullArgs,
	rsyncPushArgs,
	rsyncShell,
	rsyncVersionOk,
	sshArgv,
	sshOptions,
} from "./ssh.js";
import {
	BROWSE_SCRIPT,
	COMMAND_SCRIPT,
	COMPOSE_SCRIPT,
	CONTAINER_SCRIPT,
	DF_SCRIPT,
	DIRS_SCRIPT,
	dockerExecCommand,
	MOVE_SCRIPT,
	PROJECTS_SCRIPT,
	STANDALONE_SCRIPT,
	scriptCommand,
} from "./templates.js";
import { RemoteError } from "./types.js";

const HOSTILE = [
	"plain",
	"",
	"with space",
	"it's",
	"'; rm -rf / #",
	'say "hi"',
	"line1\nline2",
	"$(touch pwned)",
	"`touch pwned`",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: a hostile value
	"${HOME}",
	"a;b&c|d>e<f",
	"-rf",
	"--help",
	"-",
	"*?[a-z]~",
	"x'".repeat(50),
];

const dirs: string[] = [];
const scratch = () => {
	const dir = mkdtempSync(join(tmpdir(), "neo-remote-test-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		try {
			chmodSync(dir, 0o700);
		} catch {}
		rmSync(dir, { recursive: true, force: true });
	}
});

/** Runs a script the way ssh does on the server: the command line goes to `sh -c`, the script on standard input. */
const onServer = (command: string, script: string, cwd?: string) =>
	spawnSync("sh", ["-c", command], {
		input: script,
		...(cwd ? { cwd } : {}),
	});

describe("remote commands are built from quoted words", () => {
	test.each(HOSTILE)(
		"a script's argument %j arrives as one literal word",
		(value) => {
			const run = onServer(scriptCommand([value]), 'printf %s "$1"');
			expect(run.stdout.toString()).toBe(value);
		},
	);

	test("every argument is quoted: several hostile words stay separate", () => {
		const run = onServer(
			scriptCommand(["a b", "$(id)", "-x"]),
			'printf "%s|" "$#" "$1" "$2" "$3"',
		);
		expect(run.stdout.toString()).toBe("3|a b|$(id)|-x|");
	});

	test.each(HOSTILE.filter((v) => v !== ""))(
		"docker exec words: %j stays inside its quotes",
		(value) => {
			const line = dockerExecCommand("abc123", ["sh", "-c", value], {
				sudo: false,
				interactive: false,
			});
			// the line, run by a shell with `docker` replaced by printf, prints the words it got
			const out = execFileSync(
				"sh",
				["-c", `docker() { printf '%s\\n' "$#" "$@"; }; ${line}`],
				{ encoding: "utf8" },
			);
			const words = out.split("\n");
			expect(words[0]).toBe("5");
			expect(out.endsWith(`${value}\n`)).toBe(true);
		},
	);

	test("a container name that is not one is refused", () => {
		for (const bad of [
			"",
			"-x",
			"a b",
			"a;b",
			"$(id)",
			"a\nb",
			"a/b",
			"x".repeat(200),
		])
			expect(() =>
				dockerExecCommand(bad, ["sh"], { sudo: false, interactive: false }),
			).toThrow();
	});

	test("sudo and -i are fixed words", () => {
		expect(
			dockerExecCommand("abc", ["sh", "-c", "x"], {
				sudo: true,
				interactive: true,
			}),
		).toBe("'sudo' '-n' 'docker' 'exec' '-i' 'abc' 'sh' '-c' 'x'");
	});
});

describe("the scripts on a server, run locally against hostile names", () => {
	test("the folder browser lists names as data and runs nothing", () => {
		const root = scratch();
		const names = [
			"a b",
			"x;touch pwned",
			"$(touch pwned)",
			"`touch pwned`",
			"-rf",
			".hidden",
			"it's",
			"new\nline",
		];
		for (const n of names) mkdirSync(join(root, n));
		mkdirSync(join(root, "locked"));
		chmodSync(join(root, "locked"), 0o000);
		writeFileSync(join(root, "a-file"), "x");
		const run = onServer(scriptCommand([root]), BROWSE_SCRIPT, root);
		expect(run.status).toBe(0);
		const listing = parseBrowse(run.stdout);
		const got = listing.folders.map((f) => f.name).sort();
		// a name with a line break cannot be used as a path of a backup: it is not listed
		expect(got).toEqual(
			[
				"a b",
				"x;touch pwned",
				"$(touch pwned)",
				"`touch pwned`",
				"-rf",
				".hidden",
				"it's",
				"locked",
			].sort(),
		);
		expect(listing.truncated).toBe(false);
		expect(listing.folders.find((f) => f.name === "locked")?.readable).toBe(
			false,
		);
		expect(listing.folders.find((f) => f.name === "a b")?.readable).toBe(true);
		expect(existsSync(join(root, "pwned"))).toBe(false);
		expect(existsSync(join(process.cwd(), "pwned"))).toBe(false);
		// the paths are what a folder pick sends back
		expect(listing.folders.find((f) => f.name === "a b")?.path).toBe(
			`${listing.path}/a b`,
		);
		expect(listing.parent).not.toBeNull();
		chmodSync(join(root, "locked"), 0o700);
	});

	test("a folder that cannot be opened is a failure with a reason", () => {
		const run = onServer(
			scriptCommand([join(scratch(), "missing")]),
			BROWSE_SCRIPT,
		);
		expect(run.status).toBe(3);
		expect(run.stderr.toString()).toContain("cannot open");
	});

	test("an empty argument means the home folder", () => {
		const home = scratch();
		const run = spawnSync("sh", ["-c", scriptCommand([""])], {
			input: BROWSE_SCRIPT,
			env: { PATH: "/usr/bin:/bin", HOME: home },
		});
		expect(parseBrowse(run.stdout).path).toBe(
			execFileSync("sh", ["-c", `cd ${JSON.stringify(home)} && pwd -P`], {
				encoding: "utf8",
			}).trim(),
		);
	});

	test("a before command is the argument of a second shell and nothing else", () => {
		const dir = scratch();
		const file = join(dir, "made by command");
		const run = onServer(
			scriptCommand([`echo hi > '${file}'`]),
			COMMAND_SCRIPT,
		);
		expect(run.status).toBe(0);
		expect(readFileSync(file, "utf8")).toBe("hi\n");
		// the exit code of the command is the call's
		expect(onServer(scriptCommand(["exit 7"]), COMMAND_SCRIPT).status).toBe(7);
		// a line that starts with a dash is a command line, not an option of the script's shell
		expect(onServer(scriptCommand(["-x"]), COMMAND_SCRIPT).status).not.toBe(0);
	});

	test("compose gets the project and services as words, and only stop or start", () => {
		const bin = scratch();
		writeFileSync(join(bin, "docker"), '#!/bin/sh\nprintf "%s|" "$@"\n', {
			mode: 0o755,
		});
		const compose = (...args: string[]) =>
			spawnSync("sh", ["-c", scriptCommand(args)], {
				input: COMPOSE_SCRIPT,
				env: { PATH: `${bin}:/usr/bin:/bin` },
			});
		const ok = compose("", "my app", "stop", "db", "$(id)");
		expect(ok.stdout.toString()).toBe("compose|-p|my app|stop|db|$(id)|");
		expect(compose("", "p", "down").status).toBe(64);
		expect(compose("", "p", "stop; reboot").status).toBe(64);
	});

	test("a container is stopped or started by its name as one word after --, and only stop or start", () => {
		const bin = scratch();
		writeFileSync(join(bin, "docker"), '#!/bin/sh\nprintf "%s|" "$@"\n', {
			mode: 0o755,
		});
		const run = (...args: string[]) =>
			spawnSync("sh", ["-c", scriptCommand(args)], {
				input: CONTAINER_SCRIPT,
				env: { PATH: `${bin}:/usr/bin:/bin` },
			});
		expect(run("", "my.db_1", "stop").stdout.toString()).toBe(
			"stop|--|my.db_1|",
		);
		expect(run("", "$(id)", "start").stdout.toString()).toBe("start|--|$(id)|");
		expect(run("", "x", "rm").status).toBe(64);
		expect(run("", "x", "stop; reboot").status).toBe(64);
		// a name that would be an option, or no name at all, never reaches docker
		expect(run("", "--all", "stop").status).toBe(64);
		expect(run("", "-f", "stop").status).toBe(64);
		expect(run("", "", "stop").status).toBe(64);
	});

	test("the containers script lists only the containers without a compose project, and inspects with the typed fields", () => {
		// the list is cut down by the compose label of `docker ps`; the inspect template then reads the same labels as the projects'
		expect(STANDALONE_SCRIPT).toContain(
			`ps -a --no-trunc --format '{{.ID}} {{.Label "com.docker.compose.project"}}'`,
		);
		expect(STANDALONE_SCRIPT).toContain("{{json .Name}}");
		expect(STANDALONE_SCRIPT.match(/index \.Config\.Labels "/g)).toHaveLength(
			8,
		);
		// docker runs a template on its typed answer first (`.ID`); `.Id` is the JSON key, it makes that run fail and docker then
		// quietly runs the template on the raw JSON, where a container without an exposed port has no `ExposedPorts` key
		for (const script of [STANDALONE_SCRIPT, PROJECTS_SCRIPT]) {
			expect(script).toContain("{{json .ID}}");
			expect(script).not.toMatch(/\.Id\b/);
			// one container for each inspect
			expect(script).toContain('inspect --format \'{"id"');
			expect(script).toContain(`"$id" 2>/dev/null`);
		}
	});

	describe("the scripts run against a docker that fails for single containers", () => {
		// ids: a1 reads fine, b1 cannot be inspected, c1 is gone by the time it is inspected, d1 is a compose container
		const fakeDocker = (bin: string, extra = "") =>
			writeFileSync(
				join(bin, "docker"),
				[
					"#!/bin/sh",
					'case "$1" in',
					"  compose) echo '[]' ;;",
					"  inspect)",
					'    for a in "$@"; do id=$a; done',
					'    case "$id" in',
					'      b1) echo "template parsing error: boom" >&2; exit 1 ;;',
					'      c1) echo "Error: No such object: c1" >&2; exit 1 ;;',
					"    esac",
					'    printf \'{"id":"%s","name":"/n-%s","project":"%s"}\\n\' "$id" "$id" "" ;;',
					"  ps)",
					'    case "$*" in',
					"      *--filter\\ id=*)",
					extra,
					'        for a in "$@"; do case "$a" in id=*) id=$(printf %s "$a" | cut -c4-) ;; esac; done',
					'        case "$id" in',
					"          c1) ;;",
					'          *) printf \'{"id":"%s","name":"n-%s","partial":true}\\n\' "$id" "$id" ;;',
					"        esac ;;",
					"      *--format*) printf 'a1 \\nb1 \\nc1 \\nd1 proj\\ng1\\n' ;;",
					"      *) printf 'a1\\nb1\\nc1\\nd1\\n' ;;",
					"    esac ;;",
					"esac",
					"",
				].join("\n"),
				{ mode: 0o755 },
			);
		const scan = (bin: string, script: string) =>
			spawnSync("sh", ["-c", scriptCommand([""])], {
				input: script,
				env: { PATH: `${bin}:/usr/bin:/bin` },
			});
		const lines = (stdout: Buffer) =>
			stdout
				.toString()
				.split("\n")
				.filter((l) => l.startsWith("{"))
				.map((l) => JSON.parse(l) as { id: string; partial?: boolean });

		test("one container that cannot be inspected is read with docker ps (partial), a gone one is left out, the scan does not fail", () => {
			const bin = scratch();
			fakeDocker(bin);
			const standalone = scan(bin, STANDALONE_SCRIPT);
			expect(standalone.status).toBe(0);
			// d1 has a compose project and is never inspected; g1 is not an id
			expect(lines(standalone.stdout)).toEqual([
				{ id: "a1", name: "/n-a1", project: "" },
				{ id: "b1", name: "n-b1", partial: true },
			]);
			const projects = scan(bin, PROJECTS_SCRIPT);
			expect(projects.status).toBe(0);
			expect(
				lines(projects.stdout).map((l) => [l.id, l.partial === true]),
			).toEqual([
				["a1", false],
				["b1", true],
				["d1", false],
			]);
			// what docker said about the one that could not be read is not the scan's failure
			expect(projects.stderr.toString()).toBe("");
		});

		test("the lines of the scripts are read back with the partial one marked", () => {
			const bin = scratch();
			fakeDocker(bin);
			const found = parseStandalone(
				scan(bin, STANDALONE_SCRIPT).stdout.toString(),
			);
			expect(found.map((c) => [c.name, c.partial])).toEqual([
				["n-a1", undefined],
				["n-b1", true],
			]);
		});

		test("a docker ps that fails is the failure, with its reason; so is a list that fails", () => {
			const bin = scratch();
			fakeDocker(
				bin,
				'        echo "Cannot connect to the Docker daemon" >&2; exit 1',
			);
			for (const script of [STANDALONE_SCRIPT, PROJECTS_SCRIPT]) {
				const run = scan(bin, script);
				expect(run.status).toBe(1);
				expect(run.stderr.toString()).toContain("Cannot connect");
			}
			writeFileSync(
				join(bin, "docker"),
				'#!/bin/sh\ncase "$1" in\n  compose) echo "[]" ;;\n  *) echo "permission denied" >&2; exit 1 ;;\nesac\n',
				{ mode: 0o755 },
			);
			for (const script of [STANDALONE_SCRIPT, PROJECTS_SCRIPT]) {
				const run = scan(bin, script);
				expect(run.status).toBe(1);
				expect(run.stderr.toString()).toContain("permission denied");
			}
		});

		test("a server without containers is not a failure", () => {
			const bin = scratch();
			writeFileSync(
				join(bin, "docker"),
				'#!/bin/sh\ncase "$1" in\n  compose) echo "[]" ;;\nesac\n',
				{ mode: 0o755 },
			);
			for (const script of [STANDALONE_SCRIPT, PROJECTS_SCRIPT])
				expect(scan(bin, script).status).toBe(0);
		});
	});

	test("move aside renames, refuses to replace, and is quiet when there is nothing to move", () => {
		const dir = scratch();
		writeFileSync(join(dir, "from $(x)"), "data");
		const move = (from: string, to: string) =>
			onServer(scriptCommand(["", from, to]), MOVE_SCRIPT);
		expect(move(join(dir, "from $(x)"), join(dir, "to; y")).status).toBe(0);
		expect(readFileSync(join(dir, "to; y"), "utf8")).toBe("data");
		expect(move(join(dir, "missing"), join(dir, "other")).status).toBe(0);
		writeFileSync(join(dir, "again"), "1");
		const refused = move(join(dir, "again"), join(dir, "to; y"));
		expect(refused.status).toBe(4);
		expect(readFileSync(join(dir, "to; y"), "utf8")).toBe("data");
		expect(existsSync(join(dir, "again"))).toBe(true);
	});
});

describe("ssh arguments", () => {
	const conn = {
		address: "example.org",
		port: 2222,
		user: "backup",
		hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHash",
	};
	const files = { keyFile: "/run/x/id", knownHostsFile: "/run/x/known_hosts" };
	const argv = sshArgv(conn, files, "'sh' '-s' '--'");

	test("no config file, no agent, no forwarding, no prompts, strict host key, one key", () => {
		const joined = argv.join(" ");
		for (const option of [
			"-F /dev/null",
			"-p 2222",
			"-i /run/x/id",
			"BatchMode=yes",
			"IdentitiesOnly=yes",
			"IdentityAgent=none",
			"PreferredAuthentications=publickey",
			"StrictHostKeyChecking=yes",
			"UserKnownHostsFile=/run/x/known_hosts",
			"GlobalKnownHostsFile=/dev/null",
			"UpdateHostKeys=no",
			"ForwardAgent=no",
			"ForwardX11=no",
			"ClearAllForwardings=yes",
			"PermitLocalCommand=no",
			"ConnectTimeout=10",
			"ServerAliveInterval=15",
			"ServerAliveCountMax=4",
			"HostKeyAlgorithms=ssh-ed25519",
		])
			expect(joined).toContain(option);
		expect(joined).not.toMatch(/StrictHostKeyChecking=(no|accept-new|ask)/);
		expect(joined).not.toContain("ForwardAgent=yes");
		expect(argv).toContain("-T");
	});

	test("the destination follows `--`, then the one remote command", () => {
		const at = argv.indexOf("--");
		expect(argv.slice(at)).toEqual(["--", "example.org", "'sh' '-s' '--'"]);
		expect(argv[at - 2]).toBe("-l");
		expect(argv[at - 1]).toBe("backup");
	});

	test("a hostile remote command stays one argument", () => {
		const hostile = "x'; reboot #";
		const a = sshArgv(conn, files, hostile);
		expect(a.at(-1)).toBe(hostile);
	});

	test("options alone carry no destination", () => {
		expect(sshOptions(conn, files)).not.toContain("example.org");
	});
});

describe("rsync arguments", () => {
	const conn = { address: "example.org", user: "backup" };
	const shell = rsyncShell(
		sshOptions(
			{ port: 22, hostKey: "ssh-ed25519 AAAA" },
			{ keyFile: "/run/x/id", knownHostsFile: "/run/x/known_hosts" },
		),
	);

	test("a pull: the options of the plan, wildcards left to the server's names only", () => {
		const args = rsyncPullArgs(conn, shell, {
			paths: ["/data/a b", "/etc/caddy"],
			excludes: ["*.tmp", "-rf"],
			dest: "/var/lib/neo/backups/mirror/x",
			elevate: false,
		});
		expect(args.slice(0, 5)).toEqual([
			"-aHAX",
			"--numeric-ids",
			"--delete",
			"--delete-excluded",
			"--fake-super",
		]);
		expect(args).toContain("-s");
		expect(args).toContain("--relative");
		expect(args).not.toContain("--rsync-path=sudo -n rsync");
		expect(args).toContain("--exclude=*.tmp");
		// a pattern that looks like an option stays attached to its flag
		expect(args).toContain("--exclude=-rf");
		expect(args.slice(-3)).toEqual([
			"backup@example.org:/data/a b",
			"backup@example.org:/etc/caddy",
			"/var/lib/neo/backups/mirror/x/",
		]);
	});

	test("a pull never copies SQLite's shared-memory files, whatever the owner excludes", () => {
		const args = (excludes: string[]) =>
			rsyncPullArgs(conn, shell, {
				paths: ["/data/a"],
				excludes,
				dest: "/d",
				elevate: false,
			});
		expect(args([])).toContain("--exclude=*-shm");
		const mine = args(["*.tmp"]);
		expect(mine).toContain("--exclude=*-shm");
		expect(mine).toContain("--exclude=*.tmp");
		// a dry run (the size of the copy) leaves them out too: it must count what the copy takes
		expect(
			rsyncPullArgs(conn, shell, {
				paths: ["/data/a"],
				excludes: [],
				dest: "/d",
				elevate: false,
				dryRun: true,
			}),
		).toContain("--exclude=*-shm");
		// the owner's own `*-shm` is not doubled
		expect(args(["*-shm"]).filter((a) => a === "--exclude=*-shm")).toHaveLength(
			1,
		);
	});

	test("with sudo the server's rsync runs as root", () => {
		const args = rsyncPullArgs(conn, shell, {
			paths: ["/x"],
			excludes: [],
			dest: "/d",
			elevate: true,
		});
		expect(args).toContain("--rsync-path=sudo -n rsync");
		const push = rsyncPushArgs(conn, shell, {
			source: "/s",
			isDir: true,
			target: "/x",
			elevate: true,
		});
		expect(push).toContain("--rsync-path=sudo -n rsync");
		expect(push).not.toContain("--delete");
		expect(push.slice(-2)).toEqual(["/s/", "backup@example.org:/x/"]);
	});

	test("a file is pushed as a file, an IPv6 address is bracketed", () => {
		const push = rsyncPushArgs({ address: "2001:db8::1", user: "u" }, shell, {
			source: "/s/f",
			isDir: false,
			target: "/x/f",
			elevate: false,
		});
		expect(push.slice(-2)).toEqual(["/s/f", "u@[2001:db8::1]:/x/f"]);
		expect(rsyncHost({ address: "example.org", user: "u" })).toBe(
			"u@example.org",
		);
	});

	test("the remote shell word list quotes anything that is not plain and refuses a quote", () => {
		expect(rsyncShell(["-i", "/tmp/with space/id"])).toBe(
			"ssh -i '/tmp/with space/id'",
		);
		expect(() => rsyncShell(["-i", "/tmp/it's/id"])).toThrow();
		expect(shell).toContain("StrictHostKeyChecking=yes");
		expect(shell).not.toContain("accept-new");
	});
});

describe("rsync against a server that may be compromised", () => {
	const conn = { address: "example.org", user: "backup" };
	const shell = rsyncShell(
		sshOptions(
			{ port: 22, hostKey: "ssh-ed25519 AAAA" },
			{ keyFile: "/run/x/id", knownHostsFile: "/run/x/known_hosts" },
		),
	);
	const pull = (over: Record<string, unknown> = {}) =>
		rsyncPullArgs(conn, shell, {
			paths: ["/data/a"],
			excludes: [],
			dest: "/var/lib/neo/backups/mirror/item-1",
			elevate: false,
			...over,
		});

	test("symlinks are munged where they are received and unmunged where they are sent, so a restore round-trips", () => {
		expect(pull()).toContain("--munge-links");
		const push = rsyncPushArgs(conn, shell, {
			source: "/s",
			isDir: true,
			target: "/x",
			elevate: false,
		});
		expect(push).toContain("--munge-links");
		// --safe-links on a receiver that munges would drop every symlink: it is not used
		expect(pull()).not.toContain("--safe-links");
		// the option stays on this side: it is not handed to the server with -M
		expect(pull().join(" ")).not.toContain("-M");
		expect(push.join(" ")).not.toContain("-M");
	});

	test("a pull writes only below its destination: the folder and the server's paths are checked", () => {
		for (const dest of ["", "/", "relative/dir", "/a/../b", "/a/b/..", "/a\nb"])
			expect(() => pull({ dest })).toThrow(/destination/);
		for (const path of [
			"",
			"relative",
			"/a/../etc",
			"/a/./b",
			"/a\u0000b",
			"/x/..",
		])
			expect(() => pull({ paths: [path] })).toThrow(/path/);
		expect(() => pull({ paths: [] })).toThrow(/path/);
		const ok = pull({ paths: ["/data/a b", "/etc/caddy"] });
		expect(ok.at(-1)).toBe("/var/lib/neo/backups/mirror/item-1/");
		// nothing but the one destination argument follows the sources
		expect(ok.filter((a) => a.startsWith("/var/lib/neo"))).toHaveLength(1);
	});

	test("a dry run changes nothing and says how big the copy is", () => {
		const args = pull({ dryRun: true });
		expect(args).toContain("--dry-run");
		expect(args).toContain("--stats");
		expect(pull()).not.toContain("--dry-run");
	});

	test("the rsync of this host must be a version that has the fixes of 2025 (3.4.0)", () => {
		expect(RSYNC_MIN_VERSION).toBe("3.4.0");
		expect(
			parseRsyncVersion("rsync  version 3.4.1  protocol version 32\n"),
		).toBe("3.4.1");
		expect(
			parseRsyncVersion("rsync  version v3.4.0  protocol version 32"),
		).toBe("3.4.0");
		expect(parseRsyncVersion("rsync  version 3.2.7  protocol version 31")).toBe(
			"3.2.7",
		);
		expect(parseRsyncVersion("openrsync: protocol version 29")).toBeNull();
		expect(parseRsyncVersion("")).toBeNull();
		for (const ok of ["3.4.0", "3.4.1", "3.10.0", "4.0.0"])
			expect(rsyncVersionOk(ok)).toBe(true);
		for (const old of ["3.3.0", "3.2.7", "3.1.3", "2.6.9", "3.3.99", null])
			expect(rsyncVersionOk(old)).toBe(false);
	});

	test("an RSA host key is checked with the SHA-2 signatures, not with SHA-1 only", () => {
		const options = sshOptions(
			{ port: 22, hostKey: "ssh-rsa AAAAB3NzaC1yc2E" },
			{ keyFile: "/k", knownHostsFile: "/h" },
		).join(" ");
		expect(options).toContain("HostKeyAlgorithms=rsa-sha2-512,rsa-sha2-256");
		expect(options).not.toContain("HostKeyAlgorithms=ssh-rsa");
	});
});

describe("ssh failures are told apart", () => {
	test.each([
		["backup@example.org: Permission denied (publickey).", "auth"],
		[
			"@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.",
			"host-key-changed",
		],
		["Host key verification failed.", "host-key-changed"],
		[
			"ssh: connect to host example.org port 22: Connection refused",
			"unreachable",
		],
		[
			"ssh: connect to host example.org port 22: Operation timed out",
			"unreachable",
		],
		[
			"ssh: Could not resolve hostname nope: Name or service not known",
			"unreachable",
		],
		["something else broke", "failed"],
	])("%j is %s", (text, kind) => {
		expect(classifySshFailure(text).kind).toBe(kind);
	});

	// long enough that a pattern which tries every start against the rest of the line does not end within the test's limit
	test("a long line made to hold up a pattern is read to its end", () => {
		const keys = "host key for ".repeat(80_000);
		expect(classifySshFailure(keys).kind).toBe("failed");
		expect(classifySshFailure(`${keys} has changed`).kind).toBe(
			"host-key-changed",
		);
		const ats = "a@".repeat(200_000);
		expect(classifySshFailure(ats).message).toBe(ats.slice(0, 200));
		expect(classifySshFailure(`backup@${ats}x: odd`).message).toBe("odd");
	});

	test("the auth message is the one the owner is told", () => {
		expect(
			classifySshFailure("x: Permission denied (publickey).").message,
		).toBe("Permission denied (publickey)");
		expect(
			classifySshFailure(
				"backup@example.org: Permission denied (publickey,password).",
			).message,
		).toBe("Permission denied (publickey,password)");
	});

	test("rsync's own Permission denied (13) on a file is not a refused login", () => {
		const text =
			'rsync: [sender] opendir "/mnt/share" failed: Permission denied (13)\nrsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1338) [generator=3.4.1]';
		expect(classifySshFailure(text).kind).toBe("failed");
	});
});

describe("what a failed rsync says", () => {
	const denied = [
		'rsync: [sender] opendir "/mnt/share" failed: Permission denied (13)',
		"rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1338) [generator=3.4.1]",
	];

	test("code 23 names the path and says why, with the hint for root", () => {
		const said = describeRsyncFailure(23, denied, { elevate: true });
		expect(said).toContain("Some files could not be read on the server");
		expect(said).toContain(
			'opendir "/mnt/share" failed: Permission denied (13)',
		);
		expect(said).toContain(
			"root cannot read it either: a network mount (sshfs/CIFS) needs allow_other or matching uid options",
		);
	});

	// the lines rsync prints for a live SQLite file on a network mount
	const mapping = [
		'rsync: [sender] read errors mapping "/mnt/share/app/data/000000.d/account.db-shm": Permission denied (13)',
		'rsync: [sender] read errors mapping "/mnt/share/app/data/000000.d/account.db-shm": Permission denied (13)',
		"ERROR: mnt/share/app/data/000000.d/account.db-shm failed verification -- update discarded.",
		"rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1956) [generator=3.5.0]",
	];

	test("read errors mapping a file blame the running program, not the mount options", () => {
		for (const elevate of [true, false]) {
			const said = describeRsyncFailure(23, mapping, { elevate });
			expect(said).toContain("Some files could not be read on the server");
			expect(said).toContain("running program");
			expect(said).toContain("account.db-shm");
			expect(said).not.toContain("allow_other");
			expect(said).not.toContain("network mount");
			expect(said).not.toContain("allow sudo for rsync");
		}
	});

	test("a plain Permission denied next to a mapping error keeps its hint", () => {
		const said = describeRsyncFailure(23, [mapping[0] as string, ...denied], {
			elevate: true,
		});
		expect(said).toContain("running program");
		expect(said).toContain("allow_other");
	});

	test("an unreadable file the mapping error does not name still gets the hint", () => {
		const said = describeRsyncFailure(
			23,
			[
				'rsync: [sender] send_files failed to open "/a/b": Permission denied (13)',
			],
			{ elevate: true },
		);
		expect(said).toContain("allow_other");
		expect(said).not.toContain("running program");
	});

	test("without root the hint is about sudo", () => {
		const said = describeRsyncFailure(23, denied, { elevate: false });
		expect(said).toContain("neod reads as the SSH user; allow sudo for rsync");
		expect(said).not.toContain("root cannot read it either");
	});

	test("no hint when the reason is not a permission", () => {
		const said = describeRsyncFailure(
			23,
			[
				'rsync: [sender] send_files failed to open "/a": No such file or directory (2)',
			],
			{ elevate: true },
		);
		expect(said).toContain("/a");
		expect(said).not.toContain("root cannot");
		expect(said).not.toContain("sudo");
	});

	const failed23 = "Some files could not be read on the server";
	const sshHint = "neod reads as the SSH user; allow sudo for rsync";

	// the last column: whether the reason at the end of the line asks for the hint about rights
	test.each([
		[
			'send_files failed to open "/srv/my "old" notes.txt": Permission denied (13)',
			true,
		],
		['opendir "/srv/a: b (copy) [2]" failed: Permission denied (13)', true],
		[
			'link_stat "/srv/Permission denied (13)" failed: No such file or directory (2)',
			false,
		],
		['change_dir "/srv/x" (in data) failed: Input/output error (5)', false],
	])("a complaint is read from %j", (what, rights) => {
		for (const side of ["[sender] ", ""])
			expect(
				describeRsyncFailure(23, [`rsync: ${side}${what}`], { elevate: false }),
			).toBe(
				[failed23, ...(rights ? [sshHint] : []), `rsync said: ${what}`].join(
					". ",
				),
			);
	});

	test("a path that is not ASCII is shown printable", () => {
		expect(
			describeRsyncFailure(
				23,
				[
					'rsync: [sender] opendir "/srv/Bücher" failed: Permission denied (13)',
				],
				{ elevate: false },
			),
		).toContain(
			'rsync said: opendir "/srv/B?cher" failed: Permission denied (13)',
		);
	});

	test("a path with replacement patterns in it is shown as it is", () => {
		const what = `opendir "/srv/a$&b$'c$$d" failed: Permission denied (13)`;
		expect(
			describeRsyncFailure(23, [`rsync: [sender] ${what}`], { elevate: false }),
		).toContain(`rsync said: ${what}`);
	});

	// no complaint: the line is repeated as the server said it, with its `rsync: ` in front
	test.each([
		'rsync: [sender] opendir "/srv/x" failed',
		'rsync: [sender] opendir "/srv/x" failed: Permission denied (13) again',
		'rsync: [sender] opendir "/srv/x" failed: Permission denied(13)',
		'rsync: [sender] opendir "/srv/x" failed: (13)',
		'rsync: [sender] opendir "" failed: Permission denied (13)',
		'rsync: [sender] opendir "/srv/x (13)',
		"rsync: [sender] opendir /srv/x failed: Permission denied (13)",
	])("no reason or no path, no complaint: %j", (line) => {
		expect(describeRsyncFailure(23, [line], { elevate: false })).toBe(
			`${failed23}. rsync said: ${line}`,
		);
	});

	// long enough that a pattern which tries every start against the rest of the line does not end within the test's limit
	test("a long line made to hold up a pattern is read to its end", () => {
		const long = "a ".repeat(100_000);
		const what = `opendir "/x" ${long}failed: Permission denied (13)`;
		expect(
			describeRsyncFailure(23, [`rsync: [sender] ${what}`], { elevate: false }),
		).toBe(`${failed23}. ${sshHint}. rsync said: ${what}`);
		const open = `rsync: [sender] opendir "/x" ${long}end`;
		expect(describeRsyncFailure(23, [open], { elevate: false })).toBe(
			`${failed23}. rsync said: ${open.slice(0, 200)}`,
		);
	});

	test("at most three paths, each cut to 200 characters, printable only", () => {
		const lines = [1, 2, 3, 4].map(
			(n) =>
				`rsync: [sender] opendir "/p${n}${"x".repeat(300)}\u001b[31m" failed: Permission denied (13)`,
		);
		const said = describeRsyncFailure(23, lines, { elevate: false });
		expect(said).toContain("/p1");
		expect(said).toContain("/p3");
		expect(said).not.toContain("/p4");
		expect(said).not.toContain("\u001b");
		expect(said).not.toContain("x".repeat(201));
	});

	const closed = [
		"rsync: connection unexpectedly closed (0 bytes received so far) [Receiver]",
		"rsync error: unexplained error (code 255) at io.c(232) [Receiver=3.4.1]",
	];

	test("sudo wanting a password is a rights problem, whatever the exit code", () => {
		const said = describeRsyncFailure(
			12,
			["sudo: a password is required", ...closed],
			{ elevate: true },
		);
		expect(said).toContain("sudo");
		expect(said).toContain("/usr/bin/rsync");
		expect(said).toContain("sudo: a password is required");
		expect(said).not.toMatch(/connection to the server broke/i);
	});

	test("sudo not allowing rsync is a rights problem too", () => {
		const said = describeRsyncFailure(
			255,
			[
				"sorry, user neod is not allowed to execute '/usr/bin/rsync --server' as root on nas",
				...closed,
			],
			{ elevate: true },
		);
		expect(said).toContain("allow sudo for rsync");
		expect(said).toContain("not allowed to execute");
	});

	test("rsync missing on the server", () => {
		expect(
			describeRsyncFailure(12, ["bash: rsync: command not found", ...closed], {
				elevate: false,
			}),
		).toBe("rsync is not installed on the server");
		expect(describeRsyncFailure(127, [], { elevate: false })).toBe(
			"rsync is not installed on the server",
		);
	});

	test("a harmless sudo warning plus a code 23 path complaint keeps the path wording", () => {
		for (const warning of [
			"sudo: setrlimit(RLIMIT_CORE): Operation not permitted",
			"sudo: unable to resolve host nas: Name or service not known",
		]) {
			const said = describeRsyncFailure(23, [warning, ...denied], {
				elevate: true,
			});
			expect(said).toContain("Some files could not be read on the server");
			expect(said).toContain(
				'opendir "/mnt/share" failed: Permission denied (13)',
			);
			expect(said).toContain("root cannot read it either");
			expect(said).not.toContain("sudo did not let neod");
		}
	});

	test("a harmless sudo warning never decides the wording of a timeout", () => {
		const said = describeRsyncFailure(
			30,
			["sudo: setrlimit(RLIMIT_CORE): Operation not permitted"],
			{ elevate: true },
		);
		expect(said).toContain("timed out while copying (rsync code 30)");
		expect(said).not.toContain("sudo did not let neod");
	});

	test("sudo refusals are worded as permissions, but only when rsync named no file", () => {
		for (const line of [
			"sudo: a terminal is required to read the password",
			"Sorry, user neod is not allowed to execute '/usr/bin/rsync --server' as root on nas.",
			"neod is not in the sudoers file.  This incident will be reported.",
		])
			expect(
				describeRsyncFailure(12, [line, ...closed], { elevate: true }),
			).toContain("sudo did not let neod run rsync");
		const said = describeRsyncFailure(
			23,
			["sudo: a password is required", ...denied],
			{ elevate: true },
		);
		expect(said).not.toContain("sudo did not let neod");
		expect(said).toContain("/mnt/share");
	});

	test("rsync missing behind sudo is not a sudoers problem", () => {
		for (const line of [
			"sudo: rsync: command not found",
			"sh: 1: rsync: not found",
			"bash: line 1: rsync: command not found",
		]) {
			expect(
				describeRsyncFailure(12, [line, ...closed], { elevate: true }),
			).toBe("rsync is not installed on the server");
		}
	});

	test("rsync missing is told when zsh or fish is the login shell there", () => {
		for (const line of [
			"zsh:1: command not found: rsync",
			"zsh: command not found: rsync",
			"fish: Unknown command: rsync",
			"fish: Unknown command 'rsync'",
		])
			expect(
				describeRsyncFailure(12, [line, ...closed], { elevate: false }),
			).toBe("rsync is not installed on the server");
		expect(
			describeRsyncFailure(
				12,
				["zsh:1: command not found: rsyncd", ...closed],
				{
					elevate: false,
				},
			),
		).not.toBe("rsync is not installed on the server");
	});

	test("a shell line about another command is not rsync missing", () => {
		const said = describeRsyncFailure(
			12,
			["bash: keychain: command not found", ...closed],
			{ elevate: false },
		);
		expect(said).not.toContain("not installed");
		expect(said).toContain("The connection to the server broke");
		expect(said).toContain("rsync said: bash: keychain: command not found");
	});

	test("rsync's statistics are not carried as what it said", () => {
		const said = describeRsyncFailure(
			23,
			[
				"some odd complaint about a very long path",
				"Number of files: 10 (reg: 9, dir: 1)",
				"Total file size: 1,234 bytes",
				"Total transferred file size: 100 bytes",
				"Literal data: 0 bytes",
				"Matched data: 0 bytes",
				"File list size: 0",
				"sent 1,234 bytes  received 56 bytes  2,580.00 bytes/sec",
				"total size is 1,234  speedup is 0.96",
			],
			{ elevate: false },
		);
		expect(said).toBe(
			"Some files could not be read on the server. rsync said: some odd complaint about a very long path",
		);
	});

	test("an unrecognised line is carried along, printable and cut, the boilerplate is not", () => {
		const said = describeRsyncFailure(
			255,
			[
				`ssh: something odd happened\u001b[31m ${"y".repeat(300)}`,
				"second odd line",
				...closed,
			],
			{ elevate: false },
		);
		expect(said).toContain("rsync failed (code 255)");
		expect(said).toContain("rsync said: ssh: something odd happened");
		expect(said).toContain("second odd line");
		expect(said).not.toContain("\u001b");
		expect(said).not.toContain("y".repeat(201));
		expect(said).not.toContain("unexpectedly closed");
		expect(said).not.toContain("rsync error:");
	});

	test("only the last two lines are carried", () => {
		const said = describeRsyncFailure(11, ["one", "two", "three"], {
			elevate: false,
		});
		expect(said).toBe("rsync failed (code 11). rsync said: two; three");
	});

	test("other codes", () => {
		expect(describeRsyncFailure(24, [], { elevate: false })).toContain(
			"Some files could not be read on the server",
		);
		for (const code of [12, 30, 35])
			expect(describeRsyncFailure(code, [], { elevate: false })).toMatch(
				/connection|timed out/i,
			);
		expect(describeRsyncFailure(11, [], { elevate: false })).toBe(
			"rsync failed (code 11)",
		);
	});
});

describe("parsing what a server prints", () => {
	test("the test", () => {
		const facts = parseTest(
			"uid=1000\nsystem=Debian GNU/Linux 12 (bookworm)\nrsync=1\ndocker=0\nsudo=1\ndockersudo=1\n",
		);
		expect(facts).toEqual({
			system: "Debian GNU/Linux 12 (bookworm)",
			rights: {
				rsync: true,
				docker: true,
				dockerSudo: true,
				root: false,
				sudo: true,
			},
		});
		expect(parseTest("uid=0\nrsync=0\n").rights).toMatchObject({
			root: true,
			rsync: false,
			docker: false,
		});
		expect(parseTest("system=a\u0007b\n").system).toBe("ab");
	});

	test("projects: names only, no value", () => {
		const secret = "hunter2";
		const text = [
			JSON.stringify([
				{ Name: "app", ConfigFiles: "/opt/app/compose.yaml" },
				{ Name: "gone", ConfigFiles: "/srv/gone/c.yml,/x" },
			]),
			"",
			JSON.stringify({
				id: "abc123",
				image: "postgres:16",
				running: true,
				project: "app",
				service: "db",
				workdir: "/opt/app",
				mounts: [
					{
						Type: "volume",
						Name: "app_db",
						Source: "/var/lib/docker/volumes/app_db/_data",
					},
					{ Type: "bind", Source: "/srv/media" },
					{ Type: "bind", Source: "relative/path" },
				],
				ports: { "5432/tcp": {} },
				envKeys: ["PATH", "POSTGRES_PASSWORD"],
			}),
			"not json",
		].join("\n");
		const projects = parseProjects(text);
		expect(projects.map((p) => p.project)).toEqual(["app", "gone"]);
		expect(projects[0]).toMatchObject({
			workingDir: "/opt/app",
			volumes: [
				{ name: "app_db", mountpoint: "/var/lib/docker/volumes/app_db/_data" },
			],
			bindMounts: [{ source: "/srv/media", service: "db" }],
		});
		expect(projects[0]?.containers[0]).toMatchObject({
			service: "db",
			ports: ["5432/tcp"],
			envKeys: ["PATH", "POSTGRES_PASSWORD"],
		});
		expect(projects[1]?.workingDir).toBe("/srv/gone");
		expect(JSON.stringify(projects)).not.toContain(secret);
	});

	test("projects: an entry with a name the panel would refuse is skipped, not the whole answer", () => {
		const line = (over: Record<string, unknown>) =>
			JSON.stringify({
				id: "c1",
				image: "x",
				running: true,
				project: "app",
				service: "web",
				workdir: "/opt/app",
				mounts: [],
				ports: {},
				envKeys: [],
				...over,
			});
		const text = [
			JSON.stringify([{ Name: "Bad Project!" }, { Name: "-dash" }]),
			line({ id: "c1" }),
			line({ id: "c2", project: "weird name", service: "web" }),
			line({ id: "c3", project: "app", service: "bad service!" }),
			line({
				id: "c4",
				mounts: [
					{ Type: "volume", Name: "ok_vol", Source: "/v/ok" },
					{ Type: "volume", Name: "bad vol!", Source: "/v/bad" },
					{ Type: "volume", Name: "-leading", Source: "/v/lead" },
				],
			}),
		].join("\n");
		const projects = parseProjects(text);
		expect(projects.map((p) => p.project)).toEqual(["app"]);
		const app = projects[0];
		expect(app?.containers.map((c) => [c.id, c.service])).toEqual([
			["c1", "web"],
			["c3", null],
			["c4", "web"],
		]);
		expect(app?.volumes.map((v) => v.name)).toEqual(["ok_vol"]);
	});

	test("projects: more entries than the panel shows are cut, they do not fail the call", () => {
		const mounts = Array.from({ length: 300 }, (_, i) => ({
			Type: "volume",
			Name: `vol_${i}`,
			Source: `/v/${i}`,
		}));
		const binds = Array.from({ length: 300 }, (_, i) => ({
			Type: "bind",
			Source: `/srv/${i}`,
		}));
		const rows = Array.from({ length: 300 }, (_, i) =>
			JSON.stringify({
				id: `c${i}`,
				running: true,
				project: "app",
				service: `s${i}`,
				mounts: i === 0 ? [...mounts, ...binds] : [],
			}),
		);
		const app = parseProjects(rows.join("\n"))[0];
		expect(app?.volumes).toHaveLength(200);
		expect(app?.bindMounts).toHaveLength(200);
		expect(app?.containers).toHaveLength(200);
	});

	describe("Coolify names", () => {
		const line = (over: Record<string, unknown>) =>
			JSON.stringify({
				id: "c1",
				name: "/web-1",
				image: "x",
				running: true,
				project: "k8s0wc",
				service: "web",
				workdir: "/data/coolify/applications/k8s0wc",
				mounts: [],
				ports: {},
				envKeys: [],
				coolifyManaged: "true",
				coolifyProject: "home",
				coolifyResource: "blog",
				coolifyEnvironment: "production",
				coolifyType: "application",
				...over,
			});

		test("an image with control, bidi or newline characters, spaces or too many characters is no image; the container stays", () => {
			for (const bad of [
				"app\nimage",
				"app\u0000",
				"ghcr.io/x‮gpj",
				"a b",
				"a​b",
				"x".repeat(301),
				"$(id)",
			]) {
				const [p] = parseProjects(line({ image: bad }));
				expect(p?.containers[0]?.image, JSON.stringify(bad)).toBeNull();
				expect(p?.containers).toHaveLength(1);
			}
			for (const ok of [
				"postgres:16-alpine",
				"ghcr.io/example/app:1.2_x+build",
				"nginx@sha256:0123abcd",
				"x".repeat(300),
			])
				expect(
					parseProjects(line({ image: ok }))[0]?.containers[0]?.image,
				).toBe(ok);
		});

		test("a project gets the names from the first container with valid labels", () => {
			const text = [
				line({ id: "c1", coolifyResource: "bad\u0007name" }),
				line({ id: "c2", coolifyResource: "blog" }),
				line({ id: "c3", coolifyResource: "other" }),
			].join("\n");
			const [p] = parseProjects(text);
			expect(p?.coolify).toEqual({
				resource: "blog",
				project: "home",
				environment: "production",
			});
			expect(p?.containers.map((c) => c.name)).toEqual([
				"web-1",
				"web-1",
				"web-1",
			]);
		});

		test("a project Coolify did not deploy has none", () => {
			const text = [
				line({ coolifyManaged: "", coolifyResource: "", coolifyProject: "" }),
				line({ id: "c2", coolifyManaged: "false" }),
			].join("\n");
			expect(parseProjects(text)[0]?.coolify).toBeNull();
		});

		test.each([
			["control characters", "a\u0000b"],
			["a newline", "a\nb"],
			["a bidi override", "a‮b"],
			["a line separator", "a b"],
			["longer than 100 characters", "x".repeat(101)],
			["the separator of item names", "a › b"],
			["space around it", " blog"],
			["nothing", ""],
		])("a label with %s is dropped, never passed on", (_what, value) => {
			for (const key of [
				"coolifyResource",
				"coolifyProject",
				"coolifyEnvironment",
			]) {
				const [p] = parseProjects(line({ [key]: value }));
				expect(p?.coolify).toBeNull();
			}
		});

		test("labels that are not strings, or a shell line in a label, never reach a command (they are only data)", () => {
			expect(
				parseProjects(line({ coolifyResource: 5 }))[0]?.coolify,
			).toBeNull();
			const [p] = parseProjects(line({ coolifyResource: "$(rm -rf /)" }));
			// printable text is kept as text; it is never put on a command line (items are named by it, nothing more)
			expect(p?.coolify?.resource).toBe("$(rm -rf /)");
		});

		test("a container name Docker would not take is left out of the entry", () => {
			const [p] = parseProjects(
				[
					line({ id: "c1", name: "/ok.name_1-x" }),
					line({ id: "c2", name: "/bad name; rm" }),
					line({ id: "c3", name: 7 }),
					line({ id: "c4", name: "" }),
				].join("\n"),
			);
			expect(p?.containers.map((c) => c.name)).toEqual([
				"ok.name_1-x",
				null,
				null,
				null,
			]);
		});

		test("a compose container docker could only list is kept in its project, marked partial", () => {
			const [p] = parseProjects(
				[
					JSON.stringify({
						id: "c1",
						name: "web-1",
						image: "nginx",
						running: true,
						partial: true,
						project: "web",
						service: "web",
						workdir: "/srv/web",
					}),
					JSON.stringify({
						id: "c2",
						name: "/web-db-1",
						image: "postgres:17",
						running: true,
						project: "web",
						service: "db",
						workdir: "/srv/web",
						mounts: [{ Type: "volume", Name: "web_db", Source: "/v/web_db" }],
						ports: {},
						envKeys: ["PATH"],
					}),
				].join("\n"),
			);
			expect(p?.workingDir).toBe("/srv/web");
			expect(
				p?.containers.map((c) => [c.name, c.service, c.partial === true]),
			).toEqual([
				["web-1", "web", true],
				["web-db-1", "db", false],
			]);
			expect(p?.volumes).toEqual([{ name: "web_db", mountpoint: "/v/web_db" }]);
		});

		test("the inspect template asks for the five Coolify labels and the name, and for no other label", () => {
			for (const label of [
				"coolify.managed",
				"coolify.projectName",
				"coolify.resourceName",
				"coolify.environmentName",
				"coolify.type",
			])
				expect(PROJECTS_SCRIPT).toContain(`index .Config.Labels "${label}"`);
			expect(PROJECTS_SCRIPT).toContain("{{json .Name}}");
			expect(PROJECTS_SCRIPT.match(/index \.Config\.Labels "/g)).toHaveLength(
				8,
			);
		});
	});

	describe("containers Compose did not start", () => {
		const line = (over: Record<string, unknown>) =>
			JSON.stringify({
				id: "abc123",
				name: "/plex",
				image: "plexinc/pms-docker:latest",
				running: true,
				project: "",
				service: "",
				workdir: "",
				mounts: [
					{
						Type: "volume",
						Name: "plex_config",
						Source: "/v/plex_config/_data",
					},
					{ Type: "bind", Source: "/srv/media" },
				],
				ports: { "32400/tcp": {} },
				envKeys: ["PATH", "PLEX_UID"],
				coolifyManaged: "",
				coolifyProject: "",
				coolifyResource: "",
				coolifyEnvironment: "",
				coolifyType: "",
				...over,
			});

		test("a container docker could only list is kept, marked partial, without mounts, ports or environment", () => {
			const [c] = parseStandalone(
				line({
					partial: true,
					mounts: undefined,
					ports: undefined,
					envKeys: undefined,
				}),
			);
			expect(c).toMatchObject({
				name: "plex",
				running: true,
				partial: true,
				ports: [],
				envKeys: [],
				volumes: [],
				bindMounts: [],
			});
			// a line without the mark is a whole one; anything but `true` is no mark
			expect(parseStandalone(line({}))[0]?.partial).toBeUndefined();
			expect(
				parseStandalone(line({ partial: "true" }))[0]?.partial,
			).toBeUndefined();
		});

		test("a container with a volume and a bind mount, names only", () => {
			const secret = "hunter2-the-value";
			const [c] = parseStandalone(line({ envKeys: ["PATH", `K=${secret}`] }));
			expect(c).toMatchObject({
				id: "abc123",
				name: "plex",
				image: "plexinc/pms-docker:latest",
				running: true,
				ports: ["32400/tcp"],
				volumes: [{ name: "plex_config", mountpoint: "/v/plex_config/_data" }],
				bindMounts: [{ source: "/srv/media" }],
				coolify: null,
			});
		});

		test("a container of a compose project is not one of these, whatever the script printed", () => {
			expect(
				parseStandalone(
					[
						line({ id: "c1", name: "/a", project: "app" }),
						line({ id: "c2", name: "/b" }),
					].join("\n"),
				).map((c) => c.name),
			).toEqual(["b"]);
		});

		test("the lines of the other containers (empty ones) and text that is no JSON are skipped", () => {
			expect(
				parseStandalone(
					["", "garbage", "{not json", line({ name: "/ok" }), ""].join("\n"),
				).map((c) => c.name),
			).toEqual(["ok"]);
		});

		test.each([
			["a space", "/bad name"],
			["a semicolon", "/a;rm"],
			["a command substitution", "/$(id)"],
			["a leading dash", "/-rf"],
			["no name", ""],
			["a number", 7],
			["a name over 128 characters", `/${"a".repeat(129)}`],
		])("a container with %s as its name is not offered", (_what, name) => {
			expect(parseStandalone(line({ name }))).toEqual([]);
		});

		test("containers come sorted by name, a name only once", () => {
			expect(
				parseStandalone(
					[
						line({ id: "1", name: "/zeta" }),
						line({ id: "2", name: "/alpha" }),
						line({ id: "3", name: "/alpha" }),
					].join("\n"),
				).map((c) => [c.name, c.id]),
			).toEqual([
				["alpha", "2"],
				["zeta", "1"],
			]);
		});

		test("a volume or path the panel would refuse is left out; the container stays", () => {
			const [c] = parseStandalone(
				line({
					mounts: [
						{ Type: "volume", Name: "bad name;", Source: "/v/x" },
						{ Type: "volume", Name: "ok_vol", Source: "relative/path" },
						{ Type: "bind", Source: "/a/../b" },
						{ Type: "bind", Source: "/ok/path" },
						{ Type: "bind", Source: "/ok/path" },
						{ Type: "tmpfs", Source: "/x" },
						null,
						"junk",
					],
				}),
			);
			expect(c?.volumes).toEqual([{ name: "ok_vol", mountpoint: null }]);
			expect(c?.bindMounts).toEqual([{ source: "/ok/path" }]);
		});

		test("more mounts than the panel shows are cut", () => {
			const mounts = Array.from({ length: 300 }, (_v, i) => ({
				Type: "bind",
				Source: `/data/${i}`,
			}));
			const [c] = parseStandalone(line({ mounts }));
			expect(c?.bindMounts).toHaveLength(200);
		});

		test("a hostile image reads as no image, and the container stays", () => {
			for (const bad of [
				"app\nimage",
				"app\u0000",
				"ghcr.io/x‮gpj",
				"a b",
				"x".repeat(301),
			]) {
				const [c] = parseStandalone(line({ image: bad }));
				expect(c?.name, JSON.stringify(bad)).toBe("plex");
				expect(c?.image).toBeNull();
			}
			expect(parseStandalone(line({ image: "postgres:16" }))[0]?.image).toBe(
				"postgres:16",
			);
		});

		test("Coolify's names count for these too, and a hostile label drops the set", () => {
			const labelled = {
				coolifyManaged: "true",
				coolifyProject: "home",
				coolifyResource: "analytics",
				coolifyEnvironment: "production",
			};
			expect(parseStandalone(line(labelled))[0]?.coolify).toEqual({
				resource: "analytics",
				project: "home",
				environment: "production",
			});
			for (const bad of ["a\u0000b", "a\nb", "a‮b", "x".repeat(101), "a › b"])
				expect(
					parseStandalone(line({ ...labelled, coolifyResource: bad }))[0]
						?.coolify,
				).toBeNull();
		});
	});

	test("host keys from ssh-keyscan", () => {
		const blob = Buffer.concat([
			Buffer.from([0, 0, 0, 11]),
			Buffer.from("ssh-ed25519"),
			Buffer.from([0, 0, 0, 32]),
			Buffer.alloc(32, 7),
		]);
		const line = `example.org ssh-ed25519 ${blob.toString("base64")}`;
		const keys = parseKeyscan(
			`# example.org:22 SSH-2.0-OpenSSH\n${line}\n${line}\nbroken line\nexample.org ssh-ed25519 AAAA\n`,
		);
		expect(keys).toHaveLength(1);
		expect(keys[0]?.fingerprint).toBe(fingerprintOfBlob(blob));
		expect(keys[0]?.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
	});
});

/** A child process that ends at once with what the handler says. */
function fakeSpawn(
	handler: (
		file: string,
		args: string[],
		opts: { env?: Record<string, string | undefined> },
	) => {
		code?: number;
		stdout?: string;
		stderr?: string;
	},
	seen: {
		file: string;
		args: string[];
		env: Record<string, string | undefined>;
	}[] = [],
): SpawnFn {
	return ((
		file: string,
		args: string[],
		opts: { env?: Record<string, string | undefined> },
	) => {
		seen.push({ file, args, env: opts.env ?? {} });
		const out = handler(file, args, opts);
		const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
		child.stdout = new PassThrough();
		child.stderr = new PassThrough();
		child.stdin = new PassThrough();
		child.kill = () => true;
		setImmediate(() => {
			(child.stdout as PassThrough).end(out.stdout ?? "");
			(child.stderr as PassThrough).end(out.stderr ?? "");
			setImmediate(() => child.emit("close", out.code ?? 0));
		});
		return child;
	}) as unknown as SpawnFn;
}

describe("the real driver", () => {
	const KEY =
		"-----BEGIN OPENSSH PRIVATE KEY-----\nSECRETKEYMATERIAL\n-----END OPENSSH PRIVATE KEY-----\n";
	const conn = {
		address: "example.org",
		port: 22,
		user: "backup",
		hostKey:
			"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		privateKey: KEY,
	};

	test("the key and known_hosts files are 0600 in a 0700 folder while ssh runs, and gone afterwards", async () => {
		const base = scratch();
		const seen: {
			file: string;
			args: string[];
			env: Record<string, string | undefined>;
		}[] = [];
		const held: {
			v?: {
				keyMode: number;
				knownMode: number;
				dirMode: number;
				key: string;
				known: string;
				keyFile: string;
				dir: string;
			};
		} = {};
		const remote = createRealRemote({
			baseDir: base,
			spawn: fakeSpawn((_file, args) => {
				const keyFile = args[args.indexOf("-i") + 1] as string;
				const known = args
					.find((a) => a.startsWith("UserKnownHostsFile="))
					?.split("=")[1] as string;
				const dir = join(keyFile, "..");
				held.v = {
					keyMode: statSync(keyFile).mode & 0o777,
					knownMode: statSync(known).mode & 0o777,
					dirMode: statSync(dir).mode & 0o777,
					key: readFileSync(keyFile, "utf8"),
					known: readFileSync(known, "utf8"),
					keyFile,
					dir,
				};
				return {
					stdout:
						"uid=1000\nsystem=Debian\nrsync=1\ndocker=1\nsudo=0\ndockersudo=0\n",
				};
			}, seen),
		});
		const facts = await remote.test(conn);
		expect(facts.rights.rsync).toBe(true);
		const d = held.v as NonNullable<typeof held.v>;
		expect(d.keyMode).toBe(0o600);
		expect(d.knownMode).toBe(0o600);
		expect(d.dirMode).toBe(0o700);
		expect(d.key).toBe(KEY);
		// only the trusted key is in known_hosts
		expect(d.known).toBe(`example.org ${conn.hostKey}\n`);
		expect(existsSync(d.dir)).toBe(false);
		// the key is in no argument and no environment, and the environment is only PATH and the locale
		const call = seen[0] as (typeof seen)[number];
		expect(call.file).toBe("ssh");
		expect(call.args.join("\n")).not.toContain("SECRETKEYMATERIAL");
		expect(Object.keys(call.env).sort()).toEqual(["LC_ALL", "PATH"]);
		expect(call.env.SSH_AUTH_SOCK).toBeUndefined();
	});

	test("the files are removed when ssh fails, too", async () => {
		const base = scratch();
		let dir = "";
		const remote = createRealRemote({
			baseDir: base,
			spawn: fakeSpawn((_f, args) => {
				dir = join(args[args.indexOf("-i") + 1] as string, "..");
				return {
					code: 255,
					stderr: "backup@example.org: Permission denied (publickey).\n",
				};
			}),
		});
		await expect(remote.test(conn)).rejects.toMatchObject({ kind: "auth" });
		expect(dir).not.toBe("");
		expect(existsSync(dir)).toBe(false);
	});

	test("a changed host key is refused and named", async () => {
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({
				code: 255,
				stderr:
					"@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.\n",
			})),
		});
		await expect(remote.test(conn)).rejects.toMatchObject({
			kind: "host-key-changed",
		});
	});

	test("the containers are listed from what docker prints; a name that is not one is never sent in a command", async () => {
		const seen: {
			file: string;
			args: string[];
			env: Record<string, string | undefined>;
		}[] = [];
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(
				() => ({
					stdout: `${JSON.stringify({
						id: "abc",
						name: "/plex",
						image: "x",
						running: true,
						project: "",
						mounts: [],
						ports: {},
						envKeys: [],
					})}\n`,
				}),
				seen,
			),
		});
		const found = await remote.standalone(conn, true);
		expect(found.map((c) => c.name)).toEqual(["plex"]);
		expect(seen).toHaveLength(1);
		seen.length = 0;
		for (const name of ["a b", "$(id)", "-x", "", "a;b"])
			await expect(
				remote.container(
					conn,
					{ name, action: "stop", sudo: false },
					new AbortController().signal,
				),
			).rejects.toMatchObject({ kind: "failed" });
		expect(seen).toHaveLength(0);
	});

	test("an error docker prints for each container is told once in the failure", async () => {
		const error =
			'template parsing error: template: :1:792: executing "" at <.Config.ExposedPorts>: map has no entry for key "ExposedPorts"';
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({
				code: 1,
				stderr: `${error}\n${error}\n`,
			})),
		});
		for (const ask of [remote.standalone, remote.projects])
			await expect(ask(conn, false)).rejects.toMatchObject({
				kind: "failed",
				message: `docker did not answer: ${error}`,
			});
		// two different lines both stay
		const two = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({ code: 1, stderr: "first\nsecond\n\n" })),
		});
		await expect(two.projects(conn, false)).rejects.toMatchObject({
			message: "docker did not answer: first; second",
		});
	});

	test("stop and start of a container run the fixed script with the name as a quoted word", async () => {
		const seen: {
			file: string;
			args: string[];
			env: Record<string, string | undefined>;
		}[] = [];
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({}), seen),
		});
		await remote.container(
			conn,
			{ name: "my.db-1", action: "stop", sudo: true },
			new AbortController().signal,
		);
		const call = seen[0] as (typeof seen)[number];
		expect(call.file).toBe("ssh");
		expect(call.args.at(-1)).toBe("'sh' '-s' '--' 'sudo' 'my.db-1' 'stop'");
		const failing = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({
				code: 1,
				stderr: "Error response from daemon: No such container: gone\n",
			})),
		});
		await expect(
			failing.container(
				conn,
				{ name: "gone", action: "start", sudo: false },
				new AbortController().signal,
			),
		).rejects.toMatchObject({
			kind: "failed",
			message: expect.stringContaining("No such container"),
		});
	});

	test("without a stored host key nothing is run", async () => {
		const seen: {
			file: string;
			args: string[];
			env: Record<string, string | undefined>;
		}[] = [];
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({}), seen),
		});
		await expect(remote.test({ ...conn, hostKey: null })).rejects.toMatchObject(
			{ kind: "host-key-unknown" },
		);
		expect(seen).toHaveLength(0);
	});

	test("rsync runs with the ssh options of the plan, the key file is not an argument value of rsync itself", async () => {
		const seen: {
			file: string;
			args: string[];
			env: Record<string, string | undefined>;
		}[] = [];
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({ stdout: "Number of files: 1\n" }), seen),
		});
		const lines: string[] = [];
		const done = await remote.pull(
			conn,
			{ paths: ["/data"], excludes: [], dest: "/mirror", elevate: true },
			{ onLine: (l) => lines.push(l), signal: new AbortController().signal },
		);
		expect(done.code).toBe(0);
		expect(lines).toContain("Number of files: 1");
		const call = seen[0] as (typeof seen)[number];
		expect(call.file).toBe("rsync");
		const shell = call.args[call.args.indexOf("-e") + 1] as string;
		expect(shell).toContain("StrictHostKeyChecking=yes");
		expect(shell).toContain("IdentityAgent=none");
		expect(call.args).toContain("--rsync-path=sudo -n rsync");
		expect(call.args.join("\n")).not.toContain("SECRETKEYMATERIAL");
	});

	test("a pull whose ssh was refused says why, not just a code", async () => {
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({
				code: 255,
				stderr: "backup@example.org: Permission denied (publickey).\n",
			})),
		});
		await expect(
			remote.pull(
				conn,
				{ paths: ["/d"], excludes: [], dest: "/m", elevate: false },
				{ onLine: () => {}, signal: new AbortController().signal },
			),
		).rejects.toMatchObject({ kind: "auth" });
	});

	test("rsync's own permission error (code 23) is a result of the pull, not a refused key", async () => {
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({
				code: 23,
				stderr:
					'rsync: [sender] opendir "/mnt/x" failed: Permission denied (13)\n',
			})),
		});
		await expect(
			remote.pull(
				conn,
				{ paths: ["/d"], excludes: [], dest: "/m", elevate: false },
				{ onLine: () => {}, signal: new AbortController().signal },
			),
		).resolves.toEqual({ code: 23 });
	});

	test("a live SQLite -shm file no longer fails the pull", async () => {
		const shm =
			'rsync: [sender] read errors mapping "/mnt/share/app/data/000000.d/account.db-shm": Permission denied (13)\n';
		// rsync as that server behaves: it fails for the -shm file unless the pull excluded it
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn((_file, args) =>
				args.includes("--exclude=*-shm")
					? { code: 0 }
					: {
							code: 23,
							stderr: `${shm}${shm}ERROR: mnt/share/app/data/000000.d/account.db-shm failed verification -- update discarded.\n`,
						},
			),
		});
		const lines: string[] = [];
		await expect(
			remote.pull(
				conn,
				{
					paths: ["/mnt/share/app"],
					excludes: ["*.log"],
					dest: "/m",
					elevate: true,
				},
				{ onLine: (l) => lines.push(l), signal: new AbortController().signal },
			),
		).resolves.toEqual({ code: 0 });
		expect(lines.join("\n")).not.toContain("account.db-shm");
	});

	test("a pull asks rsync for progress, a dry run does not", () => {
		const args = (dryRun: boolean) =>
			rsyncPullArgs({ address: "example.org", user: "backup" }, "ssh", {
				paths: ["/d"],
				excludes: [],
				dest: "/m",
				elevate: false,
				dryRun,
			});
		expect(args(false)).toContain("--info=progress2");
		expect(args(true)).not.toContain("--info=progress2");
	});

	test("this host's rsync counts only from 3.4.0 on", async () => {
		const answer = (stdout: string, code = 0) =>
			createRealRemote({
				baseDir: scratch(),
				spawn: fakeSpawn(() => ({ stdout, code })),
			});
		expect(
			await answer("rsync  version 3.4.1  protocol version 32\n").localRsync(),
		).toBe(true);
		expect(
			await answer("rsync  version 3.2.7  protocol version 31\n").localRsync(),
		).toBe(false);
		expect(await answer("rsync  version 3.4.1", 1).localRsync()).toBe(false);
		expect(await answer("something else\n").localRsync()).toBe(false);
	});

	test("a command that exits with 255 is its own result, not a failure of ssh", async () => {
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({
				code: 255,
				stderr: "my tool: nothing to do\n",
			})),
		});
		const done = await remote.command(
			conn,
			"mytool",
			new AbortController().signal,
		);
		expect(done.code).toBe(255);
		expect(done.output).toContain("nothing to do");
		// what ssh itself says is still a failure of ssh, of the kind it is
		for (const [stderr, kind] of [
			[
				"ssh: connect to host example.org port 22: Connection refused",
				"unreachable",
			],
			["backup@example.org: Permission denied (publickey).", "auth"],
			["ssh: something odd that ssh printed", "failed"],
		] as const) {
			const broken = createRealRemote({
				baseDir: scratch(),
				spawn: fakeSpawn(() => ({ code: 255, stderr: `${stderr}\n` })),
			});
			await expect(
				broken.command(conn, "mytool", new AbortController().signal),
			).rejects.toMatchObject({ kind });
		}
	});

	test("a dry run of a pull adds the flag", async () => {
		const seen: {
			file: string;
			args: string[];
			env: Record<string, string | undefined>;
		}[] = [];
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({ stdout: "Total file size: 12 bytes\n" }), seen),
		});
		await remote.pull(
			conn,
			{
				paths: ["/data"],
				excludes: [],
				dest: "/mirror",
				elevate: false,
				dryRun: true,
			},
			{ onLine: () => {}, signal: new AbortController().signal },
		);
		expect(seen[0]?.args).toContain("--dry-run");
		expect(seen[0]?.args).toContain("--munge-links");
	});

	describe("the host key scan", () => {
		const blob = Buffer.concat([
			Buffer.from([0, 0, 0, 11]),
			Buffer.from("ssh-ed25519"),
			Buffer.from([0, 0, 0, 32]),
			Buffer.alloc(32, 7),
		]);
		const answer = `example.org ssh-ed25519 ${blob.toString("base64")}\n`;
		const BANNER = "# example.org:22 SSH-2.0-OpenSSH_10.0\n";
		const typesAsked = (seen: { args: string[] }[]) =>
			seen.map((c) => c.args[c.args.indexOf("-t") + 1]);

		test("one connection when the server has an ed25519 key: sshd counts every connection that ends before a login", async () => {
			const seen: { file: string; args: string[] }[] = [];
			const remote = createRealRemote({
				spawn: fakeSpawn(
					() => ({ stdout: answer, stderr: BANNER }),
					seen as never,
				),
			});
			const keys = await remote.scanHostKeys("example.org", 22);
			expect(keys.map((k) => k.type)).toEqual(["ssh-ed25519"]);
			expect(typesAsked(seen)).toEqual(["ed25519"]);
		});

		test("a server without that key type is asked for the next one, still one at a time", async () => {
			const seen: { file: string; args: string[] }[] = [];
			const remote = createRealRemote({
				spawn: fakeSpawn(
					(_file, args) =>
						args.includes("ecdsa")
							? { stdout: answer, stderr: BANNER }
							: { code: 0, stderr: BANNER },
					seen as never,
				),
			});
			const keys = await remote.scanHostKeys("example.org", 22);
			expect(keys).toHaveLength(1);
			expect(typesAsked(seen)).toEqual(["ed25519", "ecdsa"]);
		});

		test("a port nobody answers on is one connection, not three, and says unreachable", async () => {
			const seen: { file: string; args: string[] }[] = [];
			const remote = createRealRemote({
				spawn: fakeSpawn(() => ({ code: 1 }), seen as never),
			});
			await expect(
				remote.scanHostKeys("example.org", 22),
			).rejects.toMatchObject({ kind: "unreachable" });
			expect(typesAsked(seen)).toEqual(["ed25519"]);
		});

		test("a server that speaks ssh but offers no known key type is tried with all three, then refused", async () => {
			const seen: { file: string; args: string[] }[] = [];
			const remote = createRealRemote({
				spawn: fakeSpawn(() => ({ stderr: BANNER }), seen as never),
			});
			await expect(
				remote.scanHostKeys("example.org", 22),
			).rejects.toMatchObject({ kind: "unreachable" });
			expect(typesAsked(seen)).toEqual(["ed25519", "ecdsa", "rsa"]);
		});
	});

	test("makeSshFiles never leaves a readable key behind when dispose is called twice", async () => {
		const files = await makeSshFiles(conn, scratch());
		await files.dispose();
		await files.dispose();
		expect(existsSync(files.keyFile)).toBe(false);
	});
});

describe("the mock server", () => {
	const key = async (m: ReturnType<typeof createMockRemote>, address: string) =>
		(await m.scanHostKeys(address, 22))[0] as NonNullable<
			Awaited<ReturnType<typeof m.scanHostKeys>>[0]
		>;
	const signal = () => new AbortController().signal;

	test("a key that was not trusted, or a key that changed, is refused; a flag fails the login", async () => {
		const m = createMockRemote({ root: scratch() });
		const base = {
			address: "example.org",
			port: 22,
			user: "backup",
			privateKey: "k",
		};
		await expect(m.test({ ...base, hostKey: null })).rejects.toMatchObject({
			kind: "host-key-unknown",
		});
		const offered = await key(m, "example.org");
		expect((await m.test({ ...base, hostKey: offered.key })).rights.rsync).toBe(
			true,
		);
		m.rotateHostKey("example.org");
		await expect(
			m.test({ ...base, hostKey: offered.key }),
		).rejects.toMatchObject({ kind: "host-key-changed" });
		m.failAuth = true;
		const fresh = await key(m, "example.org");
		await expect(m.test({ ...base, hostKey: fresh.key })).rejects.toMatchObject(
			{
				kind: "auth",
				message: "Permission denied (publickey)",
			},
		);
	});

	test("it runs Coolify and an app it deployed, unless told not to; the folders they use exist", async () => {
		const m = createMockRemote({ root: scratch() });
		const offered = await key(m, "example.org");
		const conn = {
			address: "example.org",
			port: 22,
			user: "backup",
			privateKey: "k",
			hostKey: offered.key,
		};
		const projects = await m.projects(conn, false, signal());
		expect(projects.map((p) => p.project)).toEqual([
			"authentik",
			"coolify",
			"m7x2r5vbt9d3f6h1j4n8p0qz",
		]);
		expect(projects[2]?.coolify).toEqual({
			resource: "blog",
			project: "home",
			environment: "production",
		});
		expect(projects[1]?.containers.map((c) => c.name)).toEqual([
			"coolify",
			"coolify-db",
			"coolify-redis",
			"coolify-realtime",
		]);
		for (const p of projects)
			expect(
				existsSync(join(m.root, p.workingDir ?? "/nowhere")),
				p.project,
			).toBe(true);
		m.coolify = false;
		expect(
			(await m.projects(conn, false, signal())).map((p) => p.project),
		).toEqual(["authentik"]);
		m.failProjects = "docker did not answer";
		await expect(m.projects(conn, false, signal())).rejects.toMatchObject({
			kind: "failed",
			message: "docker did not answer",
		});
	});

	test("browse, pull and push work on the folder", async () => {
		const m = createMockRemote({ root: scratch() });
		const offered = await key(m, "example.org");
		const conn = {
			address: "example.org",
			port: 22,
			user: "backup",
			privateKey: "k",
			hostKey: offered.key,
		};
		const home = await m.browse(conn, null);
		expect(home.path).toBe("/home/backup");
		expect(home.folders.map((f) => f.name)).toContain("documents");
		const top = await m.browse(conn, "/");
		expect(top.folders.find((f) => f.name === "root")?.readable).toBe(false);
		const dest = scratch();
		const io = { onLine: () => {}, signal: signal() };
		expect(
			(
				await m.pull(
					conn,
					{
						paths: ["/data/coolify"],
						excludes: ["*.nothing"],
						dest,
						elevate: false,
					},
					io,
				)
			).code,
		).toBe(0);
		expect(
			readFileSync(join(dest, "data/coolify/config.json"), "utf8"),
		).toContain("mock");
		writeFileSync(join(dest, "data/coolify/config.json"), "restored\n");
		await m.moveAside(
			conn,
			{ from: "/data/coolify", to: "/data/coolify.neo-before", sudo: false },
			signal(),
		);
		expect(existsSync(join(m.root, "data/coolify"))).toBe(false);
		expect(
			(
				await m.push(
					conn,
					{
						source: join(dest, "data/coolify"),
						isDir: true,
						target: "/data/coolify",
						elevate: false,
					},
					io,
				)
			).code,
		).toBe(0);
		expect(readFileSync(join(m.root, "data/coolify/config.json"), "utf8")).toBe(
			"restored\n",
		);
	});

	test("the project stops and starts", async () => {
		const m = createMockRemote({ root: scratch() });
		const offered = await key(m, "example.org");
		const conn = {
			address: "example.org",
			port: 22,
			user: "backup",
			privateKey: "k",
			hostKey: offered.key,
		};
		const [project] = await m.projects(conn, false);
		expect(project?.project).toBe("authentik");
		expect(project?.containers.every((c) => c.running)).toBe(true);
		await m.compose(
			conn,
			{ project: "authentik", action: "stop", sudo: false },
			signal(),
		);
		expect(
			(await m.projects(conn, false))[0]?.containers.some((c) => c.running),
		).toBe(false);
		await m.compose(
			conn,
			{ project: "authentik", action: "start", sudo: false },
			signal(),
		);
		expect(
			(await m.projects(conn, false))[0]?.containers.every((c) => c.running),
		).toBe(true);
	});

	test("it runs containers Compose did not start; they stop and start, and a gone one is told", async () => {
		const m = createMockRemote({ root: scratch() });
		const offered = await key(m, "example.org");
		const conn = {
			address: "example.org",
			port: 22,
			user: "backup",
			privateKey: "k",
			hostKey: offered.key,
		};
		const found = await m.standalone(conn, false, signal());
		expect(found.map((c) => c.name)).toEqual([
			"notes-db",
			"plex",
			"w6d3k9y2t5r8b1n4c7m0zxhq",
		]);
		expect(found[2]?.coolify?.resource).toBe("analytics-db");
		for (const c of found)
			for (const v of c.volumes)
				expect(
					existsSync(join(m.root, v.mountpoint ?? "/nowhere")),
					v.name,
				).toBe(true);
		await m.container(
			conn,
			{ name: "plex", action: "stop", sudo: false },
			signal(),
		);
		expect(
			(await m.standalone(conn, false)).find((c) => c.name === "plex")?.running,
		).toBe(false);
		await m.container(
			conn,
			{ name: "plex", action: "start", sudo: false },
			signal(),
		);
		expect(m.containerCalls.map((c) => c.action)).toEqual(["stop", "start"]);
		m.goneContainers.add("plex");
		expect((await m.standalone(conn, false)).map((c) => c.name)).not.toContain(
			"plex",
		);
		await expect(
			m.container(
				conn,
				{ name: "plex", action: "stop", sudo: false },
				signal(),
			),
		).rejects.toMatchObject({ message: expect.stringContaining("No such") });
		m.coolify = false;
		expect((await m.standalone(conn, false)).map((c) => c.name)).toEqual([
			"notes-db",
		]);
		m.failStandalone = "docker did not answer";
		await expect(m.standalone(conn, false)).rejects.toMatchObject({
			kind: "failed",
		});
	});

	test("RemoteError carries its kind", () => {
		expect(new RemoteError("auth", "x").kind).toBe("auth");
	});
});

describe("the disks of a server (df)", () => {
	const KEY =
		"-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n-----END OPENSSH PRIVATE KEY-----\n";
	const conn = {
		address: "example.org",
		port: 22,
		user: "backup",
		hostKey:
			"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		privateKey: KEY,
	};
	const header =
		"Filesystem     1024-blocks      Used Available Capacity Mounted on\n";

	test("the script only reads: it is df and nothing that writes, and paths are arguments", () => {
		expect(DF_SCRIPT).toContain("df -Pk");
		expect(DF_SCRIPT).not.toMatch(/\b(rm|mv|dd|tee|sudo|mkdir|touch|chmod)\b/);
		const dir = scratch();
		const run = onServer(
			scriptCommand([dir, join(dir, "$(touch pwned)")]),
			DF_SCRIPT,
		);
		expect(run.status).toBe(0);
		expect(existsSync(join(dir, "pwned"))).toBe(false);
		// the first path is real, so one line of numbers comes back (the second does not exist: skipped, not an error)
		expect(parseDisks(run.stdout.toString()).length).toBe(1);
	});

	test("without a path it looks at the home folder", () => {
		const run = onServer(scriptCommand([]), DF_SCRIPT);
		expect(run.status).toBe(0);
		expect(parseDisks(run.stdout.toString()).length).toBe(1);
	});

	test("numbers become bytes, a file system is listed once, and anything odd is dropped", () => {
		const out =
			`${header}` +
			"/dev/sda1       100000     40000     60000      40% /\n" +
			"/dev/sda1       100000     40000     60000      40% /\n" +
			"/dev/sdb1         2000       500      1500      25% /mnt/data disk\n" +
			"tmpfs                1         0         1       0% /run/with\tctrl\n" +
			"/dev/sdc1          abc       500      1500      25% /mnt/x\n" +
			"/dev/sdd1         2000       500      1500      25% relative\n" +
			"/dev/sde1         2000       500      1500      25% /a/../b\n" +
			`/dev/sdf1         2000       500      1500      25% /${"x".repeat(400)}\n` +
			"garbage\n" +
			"\x1b[31mred\n";
		expect(parseDisks(out)).toEqual([
			{
				mount: "/",
				totalBytes: 102_400_000,
				usedBytes: 40_960_000,
				freeBytes: 61_440_000,
			},
			{
				mount: "/mnt/data disk",
				totalBytes: 2_048_000,
				usedBytes: 512_000,
				freeBytes: 1_536_000,
			},
		]);
	});

	test("a number too big for a safe integer is dropped, and at most 20 file systems are kept", () => {
		const big = `/dev/a ${"9".repeat(30)} 1 1 1% /big\n`;
		expect(parseDisks(big)).toEqual([]);
		const many = Array.from(
			{ length: 30 },
			(_, i) => `/dev/d${i} 10 5 5 50% /m${i}`,
		).join("\n");
		expect(parseDisks(many)).toHaveLength(20);
	});

	test("the real driver sends the paths as quoted words and reads the answer", async () => {
		const seen: {
			file: string;
			args: string[];
			env: Record<string, string | undefined>;
		}[] = [];
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(
				() => ({ stdout: "/dev/sda1 100 40 60 40% /srv\n" }),
				seen,
			),
		});
		const disks = await remote.disks(conn, ["/srv/media", "/x y"]);
		expect(disks).toEqual([
			{
				mount: "/srv",
				totalBytes: 102_400,
				usedBytes: 40_960,
				freeBytes: 61_440,
			},
		]);
		const line = seen[0]?.args.at(-1) ?? "";
		expect(line).toBe("'sh' '-s' '--' '/srv/media' '/x y'");
		await expect(remote.disks(conn, ["not absolute"])).rejects.toMatchObject({
			kind: "failed",
		});
	});

	test("a server where df fails is told as a failure", async () => {
		const remote = createRealRemote({
			baseDir: scratch(),
			spawn: fakeSpawn(() => ({ code: 127, stderr: "df is missing\n" })),
		});
		await expect(remote.disks(conn, [])).rejects.toMatchObject({
			kind: "failed",
		});
	});

	test("the mock server answers with its disk", async () => {
		const m = createMockRemote({ root: scratch() });
		const offered = (await m.scanHostKeys("example.org", 22))[0];
		const disks = await m.disks({ ...conn, hostKey: offered?.key ?? null }, []);
		expect(disks.length).toBeGreaterThan(0);
		expect(disks[0]?.totalBytes).toBeGreaterThan(disks[0]?.usedBytes ?? 0);
	});
});

describe("a Coolify app's own folder", () => {
	const KEY =
		"-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n-----END OPENSSH PRIVATE KEY-----\n";
	const conn = {
		address: "example.org",
		port: 22,
		user: "backup",
		hostKey:
			"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		privateKey: KEY,
	};
	const signal = () => new AbortController().signal;
	/** The check ran as root (or through sudo): a folder it does not find is not there. */
	const TRUSTED = { sudo: false, trusted: true };
	const UUID = "g5b2n8zq1x4m7v3c9j6k0rfh";
	const deployed = (project: string, dir: string | null) => ({
		project,
		workingDir: dir,
		containers: [],
		volumes: [],
		bindMounts: [],
		coolify: { resource: "app", project: "p", environment: "e" },
	});

	test("the script only tests for folders: names are words, a missing or hostile one is just not listed", () => {
		expect(DIRS_SCRIPT).toContain("test -d");
		expect(DIRS_SCRIPT).not.toMatch(/\b(rm|mv|dd|tee|mkdir|touch|chmod|cp)\b/);
		const dir = scratch();
		mkdirSync(join(dir, "a b"));
		writeFileSync(join(dir, "file"), "x");
		const asked = [
			join(dir, "a b"),
			join(dir, "file"),
			join(dir, "missing"),
			join(dir, "$(touch pwned)"),
		];
		const run = onServer(scriptCommand(["", ...asked]), DIRS_SCRIPT);
		expect(run.status).toBe(0);
		expect(run.stdout.toString()).toBe(`${join(dir, "a b")}\n`);
		expect(existsSync(join(dir, "pwned"))).toBe(false);
	});

	test("the real driver sends sudo and the paths as quoted words and gives back only the paths it asked for", async () => {
		const seen: {
			file: string;
			args: string[];
			env: Record<string, string | undefined>;
		}[] = [];
		const remote = createRealRemote({
			baseDir: scratch(),
			// the server also prints a line nobody asked about: it is data, not an answer
			spawn: fakeSpawn(
				() => ({ stdout: "/data/a\n/etc/shadow\n/data/b c\n" }),
				seen,
			),
		});
		const found = await remote.directories(
			conn,
			["/data/a", "/data/b c", "/data/gone"],
			true,
			signal(),
		);
		expect(found).toEqual(["/data/a", "/data/b c"]);
		expect(seen[0]?.args.at(-1)).toBe(
			"'sh' '-s' '--' 'sudo' '/data/a' '/data/b c' '/data/gone'",
		);
		await remote.directories(conn, ["/data/a"], false, signal());
		expect(seen[1]?.args.at(-1)).toBe("'sh' '-s' '--' '' '/data/a'");
		await expect(
			remote.directories(conn, ["not absolute"], false, signal()),
		).rejects.toMatchObject({ kind: "failed" });
	});

	test("the mock server answers from its fake file system", async () => {
		const m = createMockRemote({ root: scratch() });
		const offered = (await m.scanHostKeys("example.org", 22))[0];
		const c = { ...conn, hostKey: offered?.key ?? null };
		expect(
			await m.directories(
				c,
				["/data/coolify/applications/m7x2r5vbt9d3f6h1j4n8p0qz", "/nowhere"],
				false,
				signal(),
			),
		).toEqual(["/data/coolify/applications/m7x2r5vbt9d3f6h1j4n8p0qz"]);
	});

	test("an app that was deployed from /artifacts gets its own folder, when it is there", async () => {
		const asked: string[][] = [];
		const remote = {
			directories: async (_c: unknown, paths: readonly string[]) => {
				asked.push([...paths]);
				return paths.filter((p) => p.startsWith("/data/coolify/services/"));
			},
		};
		const out = await resolveCoolifyFolders(
			remote,
			conn,
			[
				deployed(UUID, "/artifacts/k3p9w2xq5v7b1n8c4m6d0zrt"),
				// a folder that is not a deployment folder is left as it is, and nothing is asked for it
				deployed("zzzzzzzzzzzzzzzzzzzzzzzz", "/data/coolify/applications/x"),
				{ ...deployed("plain", "/opt/plain"), coolify: null },
			],
			TRUSTED,
			signal(),
		);
		expect(asked).toEqual([
			[`/data/coolify/applications/${UUID}`, `/data/coolify/services/${UUID}`],
		]);
		expect(out[0]?.workingDir).toBe(`/data/coolify/services/${UUID}`);
		expect(out[1]?.workingDir).toBe("/data/coolify/applications/x");
		expect(out[2]?.workingDir).toBe("/opt/plain");
	});

	test("the applications folder wins over the services folder", async () => {
		const out = await resolveCoolifyFolders(
			{ directories: async (_c, paths) => [...paths] },
			conn,
			[deployed(UUID, "/artifacts/abc")],
			TRUSTED,
			signal(),
		);
		expect(out[0]?.workingDir).toBe(`/data/coolify/applications/${UUID}`);
	});

	test("no folder there, or a project name that is no Coolify id: no project folder", async () => {
		const calls: number[] = [];
		const out = await resolveCoolifyFolders(
			{
				directories: async () => {
					calls.push(1);
					return [];
				},
			},
			conn,
			[
				deployed(UUID, "/artifacts/abc"),
				deployed("not-a-coolify-id", "/artifacts/def"),
			],
			TRUSTED,
			signal(),
		);
		expect(out.map((p) => p.workingDir)).toEqual([null, null]);
		expect(calls).toHaveLength(1);
	});

	test("nothing is asked of the server when no app was deployed from /artifacts", async () => {
		const remote = {
			directories: async () => {
				throw new Error("asked");
			},
		};
		const projects = [deployed(UUID, `/data/coolify/applications/${UUID}`)];
		expect(
			await resolveCoolifyFolders(remote, conn, projects, TRUSTED, signal()),
		).toEqual(projects);
	});

	test("the check is asked with the elevation it was given", async () => {
		const seen: boolean[] = [];
		await resolveCoolifyFolders(
			{
				directories: async (_c, _p, sudo) => {
					seen.push(sudo);
					return [];
				},
			},
			conn,
			[deployed(UUID, "/artifacts/abc")],
			{ sudo: true, trusted: true },
			signal(),
		);
		expect(seen).toEqual([true]);
	});

	test("without a way to read /data/coolify, a folder that is not found stays unknown, one that is found counts", async () => {
		const untrusted = { sudo: false, trusted: false };
		const projects = [deployed(UUID, "/artifacts/abc")];
		const none = await resolveCoolifyFolders(
			{ directories: async () => [] },
			conn,
			projects,
			untrusted,
			signal(),
		);
		expect(none[0]?.workingDir).toBe("/artifacts/abc");
		const found = await resolveCoolifyFolders(
			{ directories: async (_c, paths) => [...paths] },
			conn,
			projects,
			untrusted,
			signal(),
		);
		expect(found[0]?.workingDir).toBe(`/data/coolify/applications/${UUID}`);
	});

	test("a server that does not answer leaves the folders as they were (unknown is not gone)", async () => {
		const projects = [deployed(UUID, "/artifacts/abc")];
		const out = await resolveCoolifyFolders(
			{
				directories: async () => {
					throw new RemoteError("failed", "ssh broke");
				},
			},
			conn,
			projects,
			TRUSTED,
			signal(),
		);
		expect(out[0]?.workingDir).toBe("/artifacts/abc");
	});
});
