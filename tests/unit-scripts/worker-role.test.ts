import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// The worker role of the installer (second box, stage 59): the role is written once, a worker runs a short list of stages, the key
// files and the sshd drop-in are root's and say exactly what box 1 may do, a broken drop-in is rolled back, and a host that is not a
// worker installs as before. Everything runs against stand-in commands in a temporary directory; nothing touches a real host.

const INSTALL = fileURLToPath(new URL("../../install", import.meta.url));
const GOLDEN = fileURLToPath(new URL("./__golden__", import.meta.url));
const read = (path: string) => readFileSync(join(INSTALL, path), "utf8");
const golden = (name: string) => readFileSync(join(GOLDEN, name), "utf8");
const write = (path: string, text: string, mode = 0o644) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	chmodSync(path, mode);
};

// Real ed25519 public keys are 68 characters: 25 of header and 43 of key.
const HEADER = "AAAAC3NzaC1lZDI1NTE5AAAAI";
const AGENT_KEY = `ssh-ed25519 ${HEADER}0123456789abcdefghijklmnopqrstuvwxyzABCDEFG`;
const TERMINAL_KEY = `ssh-ed25519 ${HEADER}HIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmn`;
const KEYS_FILE = `# box 1\nfrom 192.168.1.10\nagent ${AGENT_KEY}\nterminal ${TERMINAL_KEY}\n`;

let root: string;
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "neo-worker-role-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const fresh = () => mkdtempSync(join(root, "t-"));

function bash(script: string, env: Record<string, string> = {}) {
	return spawnSync("bash", ["-c", script], {
		encoding: "utf8",
		env: { ...process.env, INSTALL, ...env },
	});
}

describe("the role is written once", () => {
	// neo.env of a host: a worker has NEO_ROLE=worker, a panel has no line.
	function resolve(want: string, envText: string | null, unit = false) {
		const dir = fresh();
		const envFile = join(dir, "neo.env");
		if (envText !== null) write(envFile, envText, 0o640);
		const unitFile = join(dir, "neo.service");
		if (unit) write(unitFile, "[Unit]\n");
		return bash(
			`. "$INSTALL/lib.sh"; NEO_ENV_FILE='${envFile}'; NEO_UNIT='${unitFile}'; neo_role_resolve '${want}'; echo "role=$NEO_INSTALL_ROLE"; neo_is_worker && echo worker || echo panel`,
		);
	}

	test("a fresh host is a panel unless the worker is asked for", () => {
		expect(resolve("", null).stdout).toBe("role=panel\npanel\n");
		expect(resolve("panel", null).stdout).toBe("role=panel\npanel\n");
		expect(resolve("worker", null).stdout).toBe("role=worker\nworker\n");
	});

	test("a worker stays a worker with no role asked for, and refuses the panel", () => {
		const env = "NEO_HOST=real\nNEO_ROLE=worker\n";
		expect(resolve("", env).stdout).toBe("role=worker\nworker\n");
		expect(resolve("worker", env).stdout).toBe("role=worker\nworker\n");
		const r = resolve("panel", env);
		expect(r.status).toBe(1);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain(
			"installed with the role worker (the role is written once",
		);
		expect(r.stderr).toContain(
			"--role panel was asked for. Nothing was changed.",
		);
	});

	test("a panel (neo.env without a role, or its unit) refuses the worker", () => {
		for (const r of [
			resolve("worker", "NEO_HOST=real\nNEO_PORT=8080\n"),
			resolve("worker", null, true),
		]) {
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("installed with the role panel");
			expect(r.stderr).toContain("--role worker was asked for");
		}
		expect(resolve("", "NEO_PORT=8080\n").stdout).toBe("role=panel\npanel\n");
	});

	test("anything but panel or worker is refused", () => {
		const r = resolve("primary", null);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("--role must be panel or worker");
	});

	test("outside an install the role is the one in neo.env", () => {
		const dir = fresh();
		const envFile = join(dir, "neo.env");
		const asked = () =>
			bash(
				`. "$INSTALL/lib.sh"; NEO_ENV_FILE='${envFile}'; neo_is_worker && echo worker || echo panel`,
			).stdout.trim();
		expect(asked()).toBe("panel"); // no file
		write(envFile, "NEO_PORT=8080\n");
		expect(asked()).toBe("panel");
		write(envFile, "NEO_PORT=8080\nNEO_ROLE=worker\n");
		expect(asked()).toBe("worker");
		write(envFile, "NEO_ROLE=workers\n");
		expect(asked()).toBe("panel");
	});
});

describe("the stages a worker runs", () => {
	const stages = readdirSync(join(INSTALL, "stages"))
		.filter((f) => f.endsWith(".sh"))
		.sort();
	const runs = (role: string) =>
		stages.filter(
			(s) =>
				bash(
					`. "$INSTALL/lib.sh"; NEO_INSTALL_ROLE=${role}; neo_stage_runs '${s}'`,
				).status === 0,
		);

	test("a worker runs 10, 20, 30, 40, 59, 62, 63, 65, 66, 67, 69, 70, 72 and 78", () => {
		expect(runs("worker").map((s) => s.slice(0, 2))).toEqual([
			"10",
			"20",
			"30",
			"40",
			"59",
			"62",
			"63",
			"65",
			"66",
			"67",
			"69",
			"70",
			"72",
			"78",
		]);
	});

	test("every other host runs all stages but 59", () => {
		expect(runs("panel")).toEqual(stages.filter((s) => !s.startsWith("59-")));
	});

	test("stage 59 exists, and no stage of the panel is in the worker list by accident", () => {
		expect(stages).toContain("59-agent.sh");
		for (const s of ["50", "55", "58", "60", "61", "64", "68", "71"])
			expect(runs("worker").map((n) => n.slice(0, 2))).not.toContain(s);
		for (const n of ["73", "74", "75", "76", "77", "79", "89", "90"])
			expect(runs("worker").map((x) => x.slice(0, 2))).not.toContain(n);
	});
});

describe("install.sh with the role", () => {
	// A copy of install.sh and lib.sh with stand-in stages (each prints its name), against a temporary /etc/neo.
	function tree() {
		const dir = fresh();
		const inst = join(dir, "install");
		mkdirSync(join(inst, "stages"), { recursive: true });
		cpSync(join(INSTALL, "install.sh"), join(inst, "install.sh"));
		const lib = read("lib.sh")
			.replace(/^NEO_ETC=\/etc\/neo$/m, `NEO_ETC=${join(dir, "etc/neo")}`)
			.replace(
				/^NEO_STAGED_INSTALL=.*$/m,
				`NEO_STAGED_INSTALL=${join(dir, "staged/neo/install")}`,
			);
		expect(lib).toContain(join(dir, "etc/neo"));
		expect(lib).toContain(join(dir, "staged/neo/install"));
		writeFileSync(join(inst, "lib.sh"), lib);
		for (const s of readdirSync(join(INSTALL, "stages")))
			writeFileSync(
				join(inst, "stages", s),
				`echo "ran ${s.replace(".sh", "")} worker=$(neo_is_worker && echo yes || echo no)"\n` +
					(s.startsWith("72-") ? 'echo "no-docker=$NO_DOCKER"\n' : "") +
					// Only stage 73 defines the tidy function, as in the real tree; install.sh calls it after the stages.
					(s.startsWith("73-")
						? 'files_home_tidy() { echo "tidy called"; }\n'
						: ""),
			);
		writeFileSync(join(inst, "verify.sh"), 'echo "verify ran"\n');
		const keys = join(dir, "keys");
		write(keys, KEYS_FILE);
		return { dir, inst, keys, etc: join(dir, "etc/neo") };
	}
	const install = (t: ReturnType<typeof tree>, ...args: string[]) =>
		spawnSync("bash", [join(t.inst, "install.sh"), ...args], {
			encoding: "utf8",
		});
	const lines = (out: string) =>
		out.split("\n").filter((l) => l.startsWith("==> ") || l.startsWith("ran "));

	test("a host with no role runs every stage but 59, and says nothing about the one it leaves out", () => {
		const t = tree();
		const r = install(t);
		expect(r.status, r.stderr).toBe(0);
		const names = readdirSync(join(INSTALL, "stages"))
			.map((s) => s.replace(".sh", ""))
			.filter((s) => !s.startsWith("59-"));
		expect(lines(r.stdout)).toEqual([
			...names.flatMap((n) => [`==> stage ${n}`, `ran ${n} worker=no`]),
			"==> checking the installation",
		]);
		expect(r.stdout).not.toContain("skipped");
		expect(r.stdout).toContain("tidy called");
	});

	test("--role worker runs the worker's stages and names the ones it skips", () => {
		const t = tree();
		const r = install(t, "--role", "worker", "--agent-keys", t.keys);
		expect(r.status, r.stderr).toBe(0);
		const ran = lines(r.stdout)
			.filter((l) => l.startsWith("ran "))
			.map((l) => l.slice(4, 6));
		expect(ran).toEqual([
			"10",
			"20",
			"30",
			"40",
			"59",
			"62",
			"63",
			"65",
			"66",
			"67",
			"69",
			"70",
			"72",
			"78",
		]);
		expect(r.stdout).toContain(
			"==> stage 60-terminal-host skipped (worker role)",
		);
		expect(r.stdout).toContain("==> stage 90-first-run skipped (worker role)");
		expect(r.stdout).toContain("ran 59-agent worker=yes");
		expect(r.stdout).toContain("verify ran");
		// Stage 73 is skipped, so files_home_tidy is not defined: the installer must not call it (exit 127).
		expect(r.stdout).toContain("==> stage 73-files skipped (worker role)");
		expect(r.stdout).not.toContain("tidy called");
	});

	test("the installer remembers a worker: no --role needed, the panel is refused", () => {
		const t = tree();
		write(join(t.etc, "neo.env"), "NEO_HOST=real\nNEO_ROLE=worker\n", 0o640);
		write(join(t.etc, "ssh/agent.keys"), 'restrict,from="x" key\n');
		const again = install(t);
		expect(again.status, again.stderr).toBe(0);
		expect(again.stdout).toContain("ran 59-agent worker=yes");
		const panel = install(t, "--role", "panel");
		expect(panel.status).toBe(1);
		expect(panel.stderr).toContain("--role panel was asked for");
		expect(panel.stdout).not.toContain("ran ");
	});

	// The updater of a release that did not give a worker Docker passes --no-docker (no docker command is there). Run as that updater
	// runs it (from the unpacked build), that is not the owner's choice.
	test.each([
		["an update of a box from before Docker", "staged", "", "0"],
		["an update of a box whose owner said no", "staged", "NEO_DOCKER=0\n", "1"],
		[
			"an update of a box that lost its Docker",
			"staged",
			"NEO_DOCKER=1\n",
			"1",
		],
		["a person's run with --no-docker", "by-hand", "", "1"],
	])("--no-docker on a worker: %s", (_name, from, record, want) => {
		const t = tree();
		write(
			join(t.etc, "neo.env"),
			`NEO_HOST=real\nNEO_ROLE=worker\n${record}`,
			0o640,
		);
		write(join(t.etc, "ssh/agent.keys"), 'restrict,from="x" key\n');
		let inst = t.inst;
		if (from === "staged") {
			inst = join(t.dir, "staged/neo/install");
			cpSync(t.inst, inst, { recursive: true });
		}
		const r = spawnSync("bash", [join(inst, "install.sh"), "--no-docker"], {
			encoding: "utf8",
		});
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain(`no-docker=${want}\n`);
	});

	test("an update of a box whose owner said no keeps Docker out, also when a docker command turned up", () => {
		const t = tree();
		write(
			join(t.etc, "neo.env"),
			"NEO_HOST=real\nNEO_ROLE=worker\nNEO_DOCKER=0\n",
			0o640,
		);
		write(join(t.etc, "ssh/agent.keys"), 'restrict,from="x" key\n');
		const inst = join(t.dir, "staged/neo/install");
		cpSync(t.inst, inst, { recursive: true });
		const r = spawnSync("bash", [join(inst, "install.sh")], {
			encoding: "utf8",
		});
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("no-docker=1\n");
	});

	test("the panel's --no-docker stays as given, staged or not", () => {
		const t = tree();
		const inst = join(t.dir, "staged/neo/install");
		cpSync(t.inst, inst, { recursive: true });
		const r = spawnSync("bash", [join(inst, "install.sh"), "--no-docker"], {
			encoding: "utf8",
		});
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("no-docker=1\n");
	});

	test("the updater unpacks where the installer looks for it", () => {
		expect(read("update/run.sh")).toContain(
			'bash "$staged/neo/install/install.sh"',
		);
		expect(read("update/run.sh")).toContain('staged="$NEO_UPDATE_ROOT/staged"');
		expect(read("update/lib.sh")).toContain(
			'NEO_UPDATE_ROOT="${NEO_UPDATE_ROOT:-/var/lib/neo-update}"',
		);
		expect(read("lib.sh")).toContain(
			"\nNEO_STAGED_INSTALL=/var/lib/neo-update/staged/neo/install\n",
		);
	});

	test("a panel refuses --role worker before any stage runs", () => {
		const t = tree();
		write(join(t.etc, "neo.env"), "NEO_PORT=8080\n", 0o640);
		const r = install(t, "--role", "worker", "--agent-keys", t.keys);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("installed with the role panel");
		expect(r.stdout).not.toContain("ran ");
	});

	test("a first worker install needs --agent-keys; the panel does not take it", () => {
		const t = tree();
		const none = install(t, "--role", "worker");
		expect(none.status).toBe(1);
		expect(none.stderr).toContain(
			"needs --agent-keys FILE on the first install",
		);
		expect(none.stdout).not.toContain("ran ");
		const panel = install(t, "--agent-keys", t.keys);
		expect(panel.status).toBe(1);
		expect(panel.stderr).toContain("--agent-keys only goes with --role worker");
	});

	test("--release-archive needs an absolute path to a readable file", () => {
		const t = tree();
		for (const bad of ["relative.tar.gz", join(t.dir, "missing.tar.gz")]) {
			const r = install(t, "--release-archive", bad);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("--release-archive needs the absolute path");
		}
		const file = join(t.dir, "neo-1-linux-amd64.tar.gz");
		write(file, "x");
		expect(install(t, "--release-archive", file).status).toBe(0);
	});

	test("a bad keys file stops the run before any stage", () => {
		const t = tree();
		write(t.keys, `from 192.168.1.10\nagent ${AGENT_KEY} extra\n`);
		const r = install(t, "--role", "worker", "--agent-keys", t.keys);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("not a plain ssh-ed25519 public key");
		expect(r.stdout).not.toContain("ran ");
	});
});

describe("--agent-keys (neo_agent_keys_read)", () => {
	function read_(text: string) {
		const file = join(fresh(), "keys");
		write(file, text);
		return bash(
			`. "$INSTALL/lib.sh"; neo_agent_keys_read '${file}'; echo "from=$NEO_AGENT_FROM"; echo "agent=$NEO_AGENT_KEY"; echo "terminal=$NEO_AGENT_TERMINAL_KEY"`,
		);
	}

	test("takes the addresses and both keys", () => {
		const r = read_(KEYS_FILE);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toBe(
			`from=192.168.1.10\nagent=${AGENT_KEY}\nterminal=${TERMINAL_KEY}\n`,
		);
	});

	test("the terminal key is optional, several addresses (IPv6 too) are fine", () => {
		const r = read_(`from 192.168.1.10,fd00::10\nagent ${AGENT_KEY}\n`);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toBe(
			`from=192.168.1.10,fd00::10\nagent=${AGENT_KEY}\nterminal=\n`,
		);
	});

	test.each([
		["no from line", `agent ${AGENT_KEY}\n`, "no from line"],
		["no agent line", "from 192.168.1.10\n", "no agent line"],
		[
			"a name in from",
			`from box-1.example.com\nagent ${AGENT_KEY}\n`,
			"not an IP address",
		],
		[
			"an option smuggled into from",
			`from 192.168.1.10",command="sh"\nagent ${AGENT_KEY}\n`,
			"not an IP address",
		],
		[
			"options in front of the key",
			`from 192.168.1.10\nagent command="sh" ${AGENT_KEY}\n`,
			"not a plain ssh-ed25519 public key",
		],
		[
			"a comment after the key",
			`from 192.168.1.10\nagent ${AGENT_KEY} me@laptop\n`,
			"not a plain ssh-ed25519 public key",
		],
		[
			"another key type",
			`from 192.168.1.10\nagent ssh-rsa ${HEADER}0123456789abcdefghijklmnopqrstuvwxyzABCDEFG\n`,
			"not a plain ssh-ed25519 public key",
		],
		[
			"a truncated key",
			`from 192.168.1.10\nagent ssh-ed25519 ${HEADER}0123\n`,
			"not a plain ssh-ed25519 public key",
		],
		[
			"a second agent line",
			`from 192.168.1.10\nagent ${AGENT_KEY}\nagent ${TERMINAL_KEY}\n`,
			"more than one agent line",
		],
		[
			"a second from line",
			`from 192.168.1.10\nfrom 192.168.1.11\nagent ${AGENT_KEY}\n`,
			"more than one from line",
		],
		[
			"an unknown line",
			`from 192.168.1.10\nagent ${AGENT_KEY}\ncommand sh\n`,
			"not from, agent or terminal",
		],
		["a line with no value", `from 192.168.1.10\nagent\n`, "has no value"],
	])("refuses %s", (_name, text, message) => {
		const r = read_(text);
		expect(r.status).toBe(1);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain(message);
	});

	test("refuses a missing file", () => {
		const r = bash(
			`. "$INSTALL/lib.sh"; neo_agent_keys_read '${join(fresh(), "none")}'`,
		);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("no readable file");
	});
});

describe("the files stage 59 writes", () => {
	const text = (fn: string, ...args: string[]) =>
		bash(
			`. "$INSTALL/lib.sh"; NEO_AGENT_FROM=192.168.1.10; NEO_AGENT_KEY='${AGENT_KEY}'; NEO_AGENT_TERMINAL_KEY='${TERMINAL_KEY}'; ${fn} ${args.join(" ")}`,
		).stdout;

	test("agent.keys (golden): restrict and from= box 1, one key, the comment that names it", () => {
		expect(text("neo_agent_keys_text")).toBe(golden("worker-agent.keys"));
	});

	test("terminal.keys (golden): pty and forwarding for a shell, from= box 1", () => {
		expect(text("neo_terminal_keys_text")).toBe(golden("worker-terminal.keys"));
	});

	test("terminal.keys has no key line when box 1 sent no terminal key", () => {
		const r = bash(
			`. "$INSTALL/lib.sh"; NEO_AGENT_FROM=192.168.1.10; NEO_AGENT_TERMINAL_KEY=''; neo_terminal_keys_text`,
		);
		expect(r.stdout.trim().split("\n")).toHaveLength(1);
		expect(r.stdout.startsWith("#")).toBe(true);
	});

	test("the sshd drop-in (golden): neo gets the agent's file, the forced command, no tty, no forwarding, no password", () => {
		expect(text("neo_agent_dropin_text", "user")).toBe(
			golden("worker-sshd-dropin.conf"),
		);
	});

	test("the drop-in's blocks end with Match all, and the file names no key but the two root-owned files", () => {
		const dropin = golden("worker-sshd-dropin.conf");
		expect(dropin.trimEnd().endsWith("Match all")).toBe(true);
		const neoBlock = dropin.split("Match User user")[0];
		for (const must of [
			"AuthorizedKeysFile /etc/neo/ssh/agent.keys\n",
			"ForceCommand /opt/neo/bin/neo-agent\n",
			"PermitTTY no\n",
			"AllowTcpForwarding no\n",
			"AllowAgentForwarding no\n",
			"AllowStreamLocalForwarding no\n",
			"X11Forwarding no\n",
			"PasswordAuthentication no\n",
			"AuthenticationMethods publickey\n",
			"AuthorizedKeysCommand none\n",
		])
			expect(neoBlock).toContain(`\t${must}`);
		// no .ssh path for neo: a key neo writes itself does not open anything
		expect(neoBlock).not.toMatch(/\.ssh/);
		expect(dropin.match(/\/etc\/neo\/ssh\/[a-z.]+/g)?.sort()).toEqual([
			"/etc/neo/ssh/agent.keys",
			"/etc/neo/ssh/terminal.keys",
		]);
	});

	test("the forced command starts the active release's agent, whatever box 1 asks for", () => {
		const launcher = read("bin/neo-agent");
		expect(launcher).toContain("#!/bin/sh");
		expect(launcher).toContain(
			"exec /opt/neo/node/bin/node --env-file=/etc/neo/neo.env /opt/neo/current/app/dist/agent/main.js\n",
		);
		expect(launcher).not.toMatch(/SSH_ORIGINAL_COMMAND|\$@|\$\*/);
		expect(statSync(join(INSTALL, "bin/neo-agent")).mode & 0o111).not.toBe(0);
	});
});

// Stage 59 sourced like install.sh does, with stand-ins for what it calls.
describe("stage 59", () => {
	interface Opts {
		dir?: string;
		keys?: boolean;
		/** the contents of `sshd -t`: fails when set */
		sshdBad?: boolean;
		/** the lines `sshd -T` prints for neo */
		sshdT?: string[];
		oldDropin?: string;
		/** passwd lines of the host (neo is added) */
		users?: string[];
		login?: string;
		neoShell?: string;
		locked?: boolean;
		env?: string;
	}

	function setup(o: Opts = {}) {
		const dir = o.dir ?? fresh();
		const p = (...s: string[]) => join(dir, ...s);
		mkdirSync(p("bin"), { recursive: true });
		mkdirSync(p("fake"), { recursive: true });
		// the real tools the stage looks up
		write(p("bin/tmux"), "#!/bin/sh\nexit 0\n", 0o755);
		write(
			p("bin/sshd"),
			`#!/bin/sh
case "$1" in
-t) if [ -e "${p("fake/sshd-bad")}" ]; then echo "/etc/ssh/sshd_config.d/40-neo-agent.conf line 3: Bad configuration option" >&2; exit 255; fi; exit 0 ;;
-T) cat "${p("fake/sshd-T")}"; exit 0 ;;
esac
exit 2
`,
			0o755,
		);
		const sshdT = o.sshdT ?? [
			`authorizedkeysfile ${p("etc/neo/ssh/agent.keys")}`,
			`forcecommand ${p("opt/bin/neo-agent")}`,
			"permittty no",
			"passwordauthentication no",
			"allowtcpforwarding no",
			"pubkeyauthentication yes",
		];
		write(p("fake/sshd-T"), `${sshdT.join("\n")}\n`);
		if (o.sshdBad) write(p("fake/sshd-bad"), "");
		else rmSync(p("fake/sshd-bad"), { force: true });
		if (!existsSync(p("fake/passwd")))
			write(
				p("fake/passwd"),
				[
					"root:x:0:0:root:/root:/bin/bash",
					`neo:x:998:998::/var/lib/neo:${o.neoShell ?? "/usr/sbin/nologin"}`,
					...(o.users ?? ["user:x:1000:1000:User:/home/user:/bin/bash"]),
				].join("\n") + "\n",
			);
		if (!existsSync(p("fake/pwstate")))
			write(p("fake/pwstate"), o.locked ? "L\n" : "P\n");
		write(p("keys"), KEYS_FILE);
		if (o.oldDropin !== undefined)
			write(p("etc/ssh/sshd_config.d/40-neo-agent.conf"), o.oldDropin);
		write(
			p("etc/neo/neo.env"),
			o.env ?? "NEO_HOST=real\nNEO_ROLE=worker\n",
			0o640,
		);
		return { dir, p };
	}

	function run(s: ReturnType<typeof setup>, o: Opts = {}) {
		const { p } = s;
		const calls = p("calls.log");
		const script = [
			"set -euo pipefail",
			'. "$INSTALL/lib.sh"',
			'HERE="$INSTALL"',
			`NEO_ETC='${p("etc/neo")}'`,
			`NEO_ENV_FILE='${p("etc/neo/neo.env")}'`,
			`NEO_SSH_DIR='${p("etc/neo/ssh")}'`,
			`NEO_AGENT_KEYS='${p("etc/neo/ssh/agent.keys")}'`,
			`NEO_TERMINAL_KEYS='${p("etc/neo/ssh/terminal.keys")}'`,
			`NEO_AGENT_SSHD_DROPIN='${p("etc/ssh/sshd_config.d/40-neo-agent.conf")}'`,
			`NEO_OPT='${p("opt")}'`,
			`NEO_AGENT_BIN='${p("opt/bin/neo-agent")}'`,
			`NEO_TMUX_CONF='${p("usr/share/neo/tmux.conf")}'`,
			"NEO_INSTALL_ROLE=worker",
			"ASSUME_YES=1",
			`LOGIN_USER='${o.login ?? ""}'`,
			`CALLS='${calls}'`,
			'log() { echo "log: $*"; }',
			'warn() { echo "warn: $*"; }',
			'die() { echo "die: $*" >&2; exit 99; }',
			// install without -o/-g (the test does not run as root), with -d and -D
			'install() { local a=() d=0 D=0 m=; while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; -m) m="$2"; shift 2 ;; -d) d=1; shift ;; -D) D=1; shift ;; *) a+=("$1"); shift ;; esac; done; if [ "$d" = 1 ]; then for x in "${a[@]}"; do mkdir -p "$x"; [ -z "$m" ] || chmod "$m" "$x"; done; else [ "$D" = 0 ] || mkdir -p "$(dirname "${a[1]}")"; if [ "${a[0]}" = /dev/null ]; then : >"${a[1]}"; else cp "${a[0]}" "${a[1]}"; fi; [ -z "$m" ] || chmod "$m" "${a[1]}"; fi; }',
			"chown() { :; }",
			'systemctl() { echo "systemctl $*" >>"$CALLS"; case "$1" in is-active | is-enabled) return 0 ;; esac; return 0; }',
			'apt-get() { echo "apt-get $*" >>"$CALLS"; }',
			"dpkg() { return 0; }",
			`getent() { [ "$1" = passwd ] || return 2; if [ $# -eq 1 ]; then cat '${p("fake/passwd")}'; else grep "^$2:" '${p("fake/passwd")}'; fi; }`,
			`passwd() { if [ "$1" = -S ]; then echo "$2 $(cat '${p("fake/pwstate")}') 2026-01-01 0 99999 7 -1"; else echo "passwd $*" >>"$CALLS"; echo L >'${p("fake/pwstate")}'; fi; }`,
			`usermod() { echo "usermod $*" >>"$CALLS"; awk -F: -v OFS=: -v u="$3" -v s="$2" '$1 == u { $7 = s } 1' '${p("fake/passwd")}' >'${p("fake/passwd.new")}' && mv '${p("fake/passwd.new")}' '${p("fake/passwd")}'; }`,
			...(o.keys === false ? [] : [`neo_agent_keys_read '${p("keys")}'`]),
			'. "$INSTALL/stages/59-agent.sh"',
			"echo STAGE_DONE",
		].join("\n");
		return spawnSync("bash", ["-c", script], {
			encoding: "utf8",
			env: {
				...process.env,
				INSTALL,
				PATH: `${p("bin")}:${process.env.PATH}`,
			},
		});
	}
	const calls = (s: ReturnType<typeof setup>) =>
		existsSync(s.p("calls.log"))
			? readFileSync(s.p("calls.log"), "utf8").trim().split("\n")
			: [];
	const mode = (path: string) => statSync(path).mode & 0o777;
	// The files name paths of the test's temporary tree; the golden files name the real ones.
	const normal = (s: ReturnType<typeof setup>, text: string) =>
		text
			.replaceAll(s.p("etc/neo"), "/etc/neo")
			.replaceAll(s.p("opt"), "/opt/neo");

	test("writes the key files and the drop-in exactly as the golden files say, root's 0644", () => {
		const s = setup();
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("STAGE_DONE");
		const agent = s.p("etc/neo/ssh/agent.keys");
		expect(normal(s, readFileSync(agent, "utf8"))).toBe(
			golden("worker-agent.keys"),
		);
		expect(
			normal(s, readFileSync(s.p("etc/neo/ssh/terminal.keys"), "utf8")),
		).toBe(golden("worker-terminal.keys"));
		const dropin = s.p("etc/ssh/sshd_config.d/40-neo-agent.conf");
		expect(normal(s, readFileSync(dropin, "utf8"))).toBe(
			golden("worker-sshd-dropin.conf"),
		);
		for (const f of [agent, s.p("etc/neo/ssh/terminal.keys"), dropin])
			expect(mode(f), f).toBe(0o644);
		expect(mode(s.p("etc/neo/ssh"))).toBe(0o755);
		expect(mode(s.p("opt/bin/neo-agent"))).toBe(0o755);
		expect(readFileSync(s.p("opt/bin/neo-agent"), "utf8")).toBe(
			read("bin/neo-agent"),
		);
		// no leftovers of the atomic writes
		expect(readdirSync(s.p("etc/neo/ssh")).sort()).toEqual([
			"agent.keys",
			"terminal.keys",
		]);
		expect(readdirSync(s.p("etc/ssh/sshd_config.d"))).toEqual([
			"40-neo-agent.conf",
		]);
		// the key is not printed anywhere
		expect(r.stdout + r.stderr).not.toContain(AGENT_KEY.split(" ")[1]);
		expect(r.stdout + r.stderr).not.toContain(TERMINAL_KEY.split(" ")[1]);
	});

	test("neo keeps a locked password and gets /bin/sh, after sshd reloaded with the drop-in", () => {
		const s = setup();
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const log = calls(s);
		const reload = log.indexOf("systemctl reload ssh.service");
		const shell = log.indexOf("usermod --shell /bin/sh neo");
		expect(reload).toBeGreaterThan(-1);
		expect(shell).toBeGreaterThan(reload);
		expect(log).toContain("passwd -l neo");
		expect(readFileSync(s.p("fake/passwd"), "utf8")).toContain(
			"neo:x:998:998::/var/lib/neo:/bin/sh\n",
		);
		expect(readFileSync(s.p("etc/neo/neo.env"), "utf8")).toContain(
			"NEO_LOGIN_USER=user\n",
		);
	});

	test("a second run changes nothing: no reload, no usermod, no passwd, the same files", () => {
		const s = setup();
		expect(run(s).status).toBe(0);
		const before = readdirSync(s.p("etc/neo/ssh")).map((f) =>
			readFileSync(s.p("etc/neo/ssh", f), "utf8"),
		);
		rmSync(s.p("calls.log"));
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("no change");
		const log = calls(s);
		expect(log.filter((l) => l.startsWith("systemctl reload"))).toEqual([]);
		expect(log.filter((l) => l.startsWith("usermod"))).toEqual([]);
		expect(log.filter((l) => l.startsWith("passwd"))).toEqual([]);
		expect(
			readdirSync(s.p("etc/neo/ssh")).map((f) =>
				readFileSync(s.p("etc/neo/ssh", f), "utf8"),
			),
		).toEqual(before);
	});

	test("a run with no --agent-keys keeps the files (an update) and still checks sshd", () => {
		const s = setup();
		expect(run(s).status).toBe(0);
		const agent = readFileSync(s.p("etc/neo/ssh/agent.keys"), "utf8");
		const r = run(s, { keys: false });
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("stay as they are");
		expect(readFileSync(s.p("etc/neo/ssh/agent.keys"), "utf8")).toBe(agent);
	});

	test("a run with no --agent-keys and no key file stops", () => {
		const s = setup();
		const r = run(s, { keys: false });
		expect(r.status).toBe(99);
		expect(r.stderr).toContain("pass --agent-keys FILE");
	});

	test("a changed key replaces the old one atomically", () => {
		const s = setup();
		expect(run(s).status).toBe(0);
		write(s.p("keys"), `from 192.168.1.20\nagent ${TERMINAL_KEY}\n`);
		const script = run(s);
		expect(script.status, script.stdout + script.stderr).toBe(0);
		const agent = readFileSync(s.p("etc/neo/ssh/agent.keys"), "utf8");
		expect(agent).toContain(`from="192.168.1.20" ${TERMINAL_KEY} neo-agent`);
		expect(agent).not.toContain(AGENT_KEY.split(" ")[1]);
		// no terminal key sent this time: the terminal is off
		expect(
			readFileSync(s.p("etc/neo/ssh/terminal.keys"), "utf8")
				.split("\n")
				.filter((l) => l && !l.startsWith("#")),
		).toEqual([]);
	});

	test("a drop-in sshd does not accept is rolled back: the old file is back, no reload, neo keeps nologin", () => {
		const s = setup({
			oldDropin: "# an older drop-in\nMatch all\n",
			sshdBad: true,
		});
		const r = run(s);
		expect(r.status).toBe(99);
		expect(r.stderr).toContain("sshd does not accept");
		expect(r.stderr).toContain("the old file is back, sshd was not reloaded");
		expect(r.stderr).toContain("Bad configuration option");
		expect(
			readFileSync(s.p("etc/ssh/sshd_config.d/40-neo-agent.conf"), "utf8"),
		).toBe("# an older drop-in\nMatch all\n");
		expect(readdirSync(s.p("etc/ssh/sshd_config.d"))).toEqual([
			"40-neo-agent.conf",
		]);
		const log = calls(s);
		expect(log.filter((l) => l.startsWith("systemctl reload"))).toEqual([]);
		expect(log.filter((l) => l.startsWith("usermod"))).toEqual([]);
		expect(readFileSync(s.p("fake/passwd"), "utf8")).toContain(
			"neo:x:998:998::/var/lib/neo:/usr/sbin/nologin",
		);
	});

	test("a first drop-in that sshd does not accept is removed again", () => {
		const s = setup({ sshdBad: true });
		const r = run(s);
		expect(r.status).toBe(99);
		expect(existsSync(s.p("etc/ssh/sshd_config.d/40-neo-agent.conf"))).toBe(
			false,
		);
		expect(readdirSync(s.p("etc/ssh/sshd_config.d"))).toEqual([]);
		expect(calls(s).filter((l) => l.startsWith("usermod"))).toEqual([]);
	});

	test.each([
		["a key file that is not neo's", "authorizedkeysfile .ssh/authorized_keys"],
		["another forced command", "forcecommand none"],
		["a terminal", "permittty yes"],
		["a password", "passwordauthentication yes"],
		["forwarding", "allowtcpforwarding yes"],
	])(
		"sshd applying %s to neo stops the run before neo gets a shell",
		(_n, bad) => {
			const dir = fresh();
			const good = [
				`authorizedkeysfile ${join(dir, "etc/neo/ssh/agent.keys")}`,
				`forcecommand ${join(dir, "opt/bin/neo-agent")}`,
				"permittty no",
				"passwordauthentication no",
				"allowtcpforwarding no",
				"pubkeyauthentication yes",
			];
			const key = bad.split(" ")[0];
			const lines = good.filter((l) => !l.startsWith(key)).concat(bad);
			const s = setup({ dir, sshdT: lines });
			const r = run(s);
			expect(r.status, r.stdout).toBe(99);
			expect(r.stderr).toContain("sshd does not apply");
			expect(r.stderr).toContain("keeps its shell nologin");
			expect(calls(s).filter((l) => l.startsWith("usermod"))).toEqual([]);
		},
	);

	test("the login user: the first regular account, or the one asked for, never neo", () => {
		const two = [
			"zed:x:1005:1005::/home/zed:/bin/bash",
			"amy:x:1001:1001::/home/amy:/bin/bash",
		];
		const s = setup({ users: two });
		expect(run(s).status).toBe(0);
		expect(readFileSync(s.p("etc/neo/neo.env"), "utf8")).toContain(
			"NEO_LOGIN_USER=amy\n",
		);
		expect(
			readFileSync(s.p("etc/ssh/sshd_config.d/40-neo-agent.conf"), "utf8"),
		).toContain("Match User amy\n");
		const asked = setup({ users: two });
		expect(run(asked, { login: "zed" }).status).toBe(0);
		expect(readFileSync(asked.p("etc/neo/neo.env"), "utf8")).toContain(
			"NEO_LOGIN_USER=zed\n",
		);
		const neo = setup({ users: two });
		const r = run(neo, { login: "neo" });
		expect(r.status).toBe(99);
		expect(r.stderr).toContain("cannot be neo");
		const none = setup({ users: [] });
		expect(run(none).status).toBe(99);
	});

	test("a link in place of /etc/neo/ssh is refused", () => {
		const s = setup();
		mkdirSync(s.p("elsewhere"));
		spawnSync("ln", ["-s", s.p("elsewhere"), s.p("etc/neo/ssh")]);
		const r = run(s);
		expect(r.status).toBe(99);
		expect(r.stderr).toContain("is a symbolic link");
	});

	test("stage 59 is the only place the shell of neo is changed", () => {
		for (const f of readdirSync(join(INSTALL, "stages"))) {
			const text = read(`stages/${f}`);
			if (f === "59-agent.sh") continue;
			expect(text, f).not.toMatch(/usermod[^\n]*--shell|usermod -s/);
		}
	});
});

describe("stage 20 on a worker", () => {
	test("writes a neo.env with the host mode and the role only, and leaves the rest of the stage alone", () => {
		const dir = fresh();
		const p = (...s: string[]) => join(dir, ...s);
		mkdirSync(p("bin"), { recursive: true });
		const script = [
			"set -euo pipefail",
			'. "$INSTALL/lib.sh"',
			`NEO_OPT='${p("opt")}'; NEO_STATE='${p("state")}'; NEO_ETC='${p("etc/neo")}'; NEO_ENV_FILE='${p("etc/neo/neo.env")}'`,
			"NEO_INSTALL_ROLE=worker; PORT=8080; BIND=0.0.0.0; PORT_GIVEN=0; BIND_GIVEN=0",
			'log() { echo "log: $*"; }',
			'warn() { echo "warn: $*"; }',
			'die() { echo "die: $*" >&2; exit 99; }',
			`getent() { return 0; }`,
			'install() { local a=() d=0 m=; while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; -m) m="$2"; shift 2 ;; -d) d=1; shift ;; *) a+=("$1"); shift ;; esac; done; if [ "$d" = 1 ]; then for x in "${a[@]}"; do mkdir -p "$x"; [ -z "$m" ] || chmod "$m" "$x"; done; else if [ "${a[0]}" = /dev/null ]; then : >"${a[1]}"; else cp "${a[0]}" "${a[1]}"; fi; [ -z "$m" ] || chmod "$m" "${a[1]}"; fi; }',
			"chown() { :; }",
			"ensure_notes_mount_point() { echo NOTES-TOUCHED; }",
			"ensure_memory_mount_point() { echo MEMORY-TOUCHED; }",
			"groupadd() { :; }; usermod() { :; }",
			'id() { echo "neo docker"; }',
			'. "$INSTALL/stages/20-user-dirs.sh"',
			"echo STAGE_DONE",
		].join("\n");
		const run = () =>
			spawnSync("bash", ["-c", script], {
				encoding: "utf8",
				env: { ...process.env, INSTALL },
			});
		const first = run();
		expect(first.status, first.stdout + first.stderr).toBe(0);
		expect(first.stdout).toContain("STAGE_DONE");
		expect(first.stdout).not.toContain("NOTES-TOUCHED");
		expect(first.stdout).not.toContain("MEMORY-TOUCHED");
		expect(readFileSync(p("etc/neo/neo.env"), "utf8")).toBe(
			"NEO_HOST=real\nNEO_ROLE=worker\n",
		);
		expect(statSync(p("etc/neo")).mode & 0o777).toBe(0o751);
		expect(statSync(p("etc/neo/neo.env")).mode & 0o777).toBe(0o640);
		expect(existsSync(p("state/catalog"))).toBe(false);
		// again: nothing changes
		const again = run();
		expect(again.status).toBe(0);
		expect(readFileSync(p("etc/neo/neo.env"), "utf8")).toBe(
			"NEO_HOST=real\nNEO_ROLE=worker\n",
		);
	});

	// A session of the agent keeps the groups it started with, and box 1 may open one as soon as stage 40 switched the release.
	test.each([
		["with Docker", 0, ["groupadd --system docker", "usermod -aG docker neo"]],
		["with --no-docker", 1, []],
	])(
		"%s: neo is in the group docker before the release is switched",
		(_n, noDocker, want) => {
			const dir = fresh();
			const p = (...s: string[]) => join(dir, ...s);
			const script = [
				"set -euo pipefail",
				'. "$INSTALL/lib.sh"',
				`NEO_OPT='${p("opt")}'; NEO_STATE='${p("state")}'; NEO_ETC='${p("etc/neo")}'; NEO_ENV_FILE='${p("etc/neo/neo.env")}'`,
				`NEO_INSTALL_ROLE=worker; NO_DOCKER=${noDocker}; CALLS='${p("calls.log")}'`,
				'getent() { [ "$1" != group ]; }',
				'install() { local a=() d=0; while [ $# -gt 0 ]; do case "$1" in -o|-g|-m) shift 2 ;; -d) d=1; shift ;; *) a+=("$1"); shift ;; esac; done; if [ "$d" = 1 ]; then mkdir -p "${a[@]}"; else : >"${a[1]}"; fi; }',
				"chown() { :; }",
				'groupadd() { echo "groupadd $*" >>"$CALLS"; }',
				'usermod() { echo "usermod $*" >>"$CALLS"; }',
				'id() { echo "neo"; }',
				'. "$INSTALL/stages/20-user-dirs.sh"',
			].join("\n");
			const r = spawnSync("bash", ["-c", script], {
				encoding: "utf8",
				env: { ...process.env, INSTALL },
			});
			expect(r.status, r.stdout + r.stderr).toBe(0);
			const calls = existsSync(p("calls.log"))
				? readFileSync(p("calls.log"), "utf8").trim().split("\n")
				: [];
			expect(calls).toEqual(want);
		},
	);

	test("the panel's stage 20 is the same as before: the worker branch is the only addition, and ends in return", () => {
		const stage = read("stages/20-user-dirs.sh");
		const branch = /if neo_is_worker; then\n([\s\S]*?)\n\treturn 0\nfi\n/.exec(
			stage,
		);
		expect(branch).not.toBeNull();
		// everything the panel does still follows the branch
		const after = stage.slice(stage.indexOf("return 0\nfi\n") + 12);
		expect(
			after.startsWith(
				'install -d -m 0700 -o "$NEO_USER" -g "$NEO_USER" "$NEO_STATE/catalog"',
			),
		).toBe(true);
		expect(after).toContain("ensure_notes_mount_point");
		expect(after).toContain(
			'env_add_missing "$NEO_ENV_FILE" NEO_FEATURES "$NEO_DEFAULT_FEATURES"',
		);
	});
});

describe("neo_account_guard on a worker", () => {
	const guard = (entry: string, role: string) =>
		bash(
			`. "$INSTALL/lib.sh"; NEO_INSTALL_ROLE=${role}; getent() { printf '%s\\n' '${entry}'; }; neo_account_guard; echo reached`,
		);

	test("the service user with /bin/sh and the state folder as home passes on a worker only", () => {
		const entry = "neo:x:998:998::/var/lib/neo:/bin/sh";
		expect(guard(entry, "worker").stdout).toBe("reached\n");
		const panel = guard(entry, "panel");
		expect(panel.status).toBe(1);
		expect(panel.stderr).toContain("an account named neo already exists");
	});

	test("a person's account called neo is refused on a worker too", () => {
		for (const entry of [
			"neo:x:1000:1000:Neo Person:/home/neo:/bin/sh",
			"neo:x:998:998::/var/lib/neo:/bin/bash",
			"neo:x:1000:1000::/home/neo:/bin/bash",
		]) {
			const r = guard(entry, "worker");
			expect(r.status, entry).toBe(1);
			expect(r.stderr).toContain("an account named neo already exists");
		}
	});
});

describe("update_flags", () => {
	const flags = (envText: string | null, docker = true) => {
		const dir = fresh();
		const envFile = join(dir, "neo.env");
		if (envText !== null) write(envFile, envText);
		// lib.sh drops the NEO_UPDATE_* overrides unless NEO_UPDATE_TEST_MARKER names a file with this line (516cf554)
		const marker = join(dir, "test-only");
		write(marker, "neo-update-test-only\n");
		return bash(
			`NEO_UPDATE_ENV='${envFile}'; . "$INSTALL/update/lib.sh"; update_have_cmd() { [ "$1" != docker ] || return ${docker ? 0 : 1}; }; update_have_file() { return 0; }; update_flags`,
			{ NEO_UPDATE_TEST_MARKER: marker },
		)
			.stdout.trim()
			.split("\n");
	};

	test("a worker's update passes --role worker on, so an update never installs the panel on it", () => {
		expect(flags("NEO_HOST=real\nNEO_ROLE=worker\n")).toEqual([
			"--yes",
			"--skip-bridge",
			"--no-virtio-win",
			"--role",
			"worker",
		]);
	});

	test("every other host's flags are the same as before", () => {
		expect(flags("NEO_PORT=8080\n")).toEqual([
			"--yes",
			"--skip-bridge",
			"--no-virtio-win",
		]);
		expect(flags(null)).toEqual(["--yes", "--skip-bridge", "--no-virtio-win"]);
	});

	test("a worker with no record of Docker gets it: a missing docker command is not an opt-out there", () => {
		const env = "NEO_HOST=real\nNEO_ROLE=worker\n";
		expect(flags(env, false)).not.toContain("--no-docker");
		expect(flags(env, true)).not.toContain("--no-docker");
	});

	test("a worker's recorded choice, and a Docker the owner removed, stay out", () => {
		const env = "NEO_HOST=real\nNEO_ROLE=worker\n";
		expect(flags(`${env}NEO_DOCKER=0\n`, false)).toContain("--no-docker");
		expect(flags(`${env}NEO_DOCKER=0\n`, true)).toContain("--no-docker");
		expect(flags(`${env}NEO_DOCKER=1\n`, false)).toContain("--no-docker");
		expect(flags(`${env}NEO_DOCKER=1\n`, true)).not.toContain("--no-docker");
	});

	test("a panel without a docker command leaves Docker out, as before", () => {
		expect(flags("NEO_PORT=8080\n", false)).toContain("--no-docker");
		expect(flags("NEO_PORT=8080\nNEO_DOCKER=0\n", true)).not.toContain(
			"--no-docker",
		);
	});

	test("a failed update does not try to start neo.service on a worker", () => {
		const run = read("update/run.sh");
		expect(run).toContain(
			"if ! update_is_worker && ! systemctl is-active --quiet neo.service; then",
		);
	});
});

describe("stage 40 packs the release", () => {
	// The packing section of stage 40, run against stand-ins: tar, df and sha256sum are scripts in a bin folder.
	const stage = read("stages/40-app.sh");
	const section = stage.slice(
		stage.indexOf("NEO_PACKAGE_MIN_FREE_KIB="),
		stage.indexOf("pack_release || warn"),
	);
	const trailer = stage.slice(
		stage.indexOf("pack_release || warn"),
		stage.indexOf('install -m 0755 -o root -g root "$HERE/bin/neo" "$NEO_BIN"'),
	);

	interface Opts {
		freeKib?: number;
		archive?: string;
		releases?: string[];
		existing?: string[];
	}
	function setup() {
		const dir = fresh();
		const p = (...s: string[]) => join(dir, ...s);
		mkdirSync(p("bin"), { recursive: true });
		mkdirSync(p("src"), { recursive: true });
		write(p("src/VERSION"), "1.2.3\n");
		write(p("bin/sha256sum"), '#!/bin/sh\nexec shasum -a 256 "$@"\n', 0o755);
		// a tar that prints what it was asked to pack instead of GNU tar's flags
		write(p("bin/tar"), '#!/bin/sh\necho "TAR $*"\n', 0o755);
		write(
			p("bin/uname"),
			'#!/bin/sh\n[ "$1" = -m ] && echo x86_64 || echo Linux\n',
			0o755,
		);
		return { dir, p };
	}
	function run(s: ReturnType<typeof setup>, o: Opts = {}) {
		const { p } = s;
		write(
			p("bin/df"),
			`#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "fs 100 1 ${o.freeKib ?? 10_000_000} 1% /"\n`,
			0o755,
		);
		for (const v of o.releases ?? ["1.2.3"])
			mkdirSync(p("opt/releases", v), { recursive: true });
		for (const f of o.existing ?? []) write(p("opt/packages", f), "old");
		const script = [
			"set -euo pipefail",
			'. "$INSTALL/lib.sh"',
			`NEO_OPT='${p("opt")}'; NEO_PACKAGES_DIR='${p("opt/packages")}'; RELEASE_SRC='${p("src")}'; VERSION=1.2.3`,
			`RELEASE_ARCHIVE='${o.archive ?? ""}'`,
			'log() { echo "log: $*"; }',
			'warn() { echo "warn: $*"; }',
			'die() { echo "die: $*" >&2; exit 99; }',
			'install() { local a=() d=0 m=; while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; -m) m="$2"; shift 2 ;; -d) d=1; shift ;; *) a+=("$1"); shift ;; esac; done; if [ "$d" = 1 ]; then mkdir -p "${a[@]}"; [ -z "$m" ] || chmod "$m" "${a[@]}"; else cp "${a[0]}" "${a[1]}"; [ -z "$m" ] || chmod "$m" "${a[1]}"; fi; }',
			"chown() { :; }",
			section,
			trailer,
			"echo STAGE_DONE",
		].join("\n");
		return spawnSync("bash", ["-c", script], {
			encoding: "utf8",
			env: { ...process.env, INSTALL, PATH: `${p("bin")}:${process.env.PATH}` },
		});
	}
	const NAME = "neo-1.2.3-linux-amd64.tar.gz";

	test("packs the tree it installs from, in the layout of the release tarball, with a matching .sha256", () => {
		const s = setup();
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const file = s.p("opt/packages", NAME);
		expect(existsSync(file)).toBe(true);
		expect(mode(file)).toBe(0o644);
		expect(mode(`${file}.sha256`)).toBe(0o644);
		const sum = readFileSync(`${file}.sha256`, "utf8");
		expect(sum).toMatch(new RegExp(`^[0-9a-f]{64}  ${NAME}\\n$`));
		const check = spawnSync("shasum", ["-a", "256", "-c", `${file}.sha256`], {
			cwd: s.p("opt/packages"),
			encoding: "utf8",
		});
		expect(check.status, check.stderr).toBe(0);
		const tarArgs = spawnSync("gzip", ["-dc", file], {
			encoding: "utf8",
		}).stdout;
		expect(tarArgs).toContain(`-C ${s.p("src")}`);
		// the S flag: the new top folder is not put into the targets of symbolic links (../.pnpm/... must stay as it is)
		expect(tarArgs).toContain("--transform s,^\\.,neo,S");
		expect(tarArgs).toContain("--owner=0 --group=0 --numeric-owner --mtime=@0");
		expect(readdirSync(s.p("opt/packages")).sort()).toEqual([
			NAME,
			`${NAME}.sha256`,
		]);
		expect(r.stdout).toContain(`packed copy of release 1.2.3`);
	});

	const mode = (path: string) => statSync(path).mode & 0o777;

	test("copies the archive when one is given and named for this release", () => {
		const s = setup();
		const archive = s.p(NAME);
		write(archive, "the downloaded tarball");
		const r = run(s, { archive });
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(readFileSync(s.p("opt/packages", NAME), "utf8")).toBe(
			"the downloaded tarball",
		);
		expect(readFileSync(s.p("opt/packages", `${NAME}.sha256`), "utf8")).toMatch(
			new RegExp(`^[0-9a-f]{64}  ${NAME}\\n$`),
		);
	});

	test("an archive with another name is not trusted for this release: the tree is packed instead, with a warning", () => {
		const s = setup();
		const archive = s.p("neo-9.9.9-linux-amd64.tar.gz");
		write(archive, "another release");
		const r = run(s, { archive });
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain(`warn: --release-archive is not named ${NAME}`);
		expect(readFileSync(s.p("opt/packages", NAME), "utf8")).not.toBe(
			"another release",
		);
	});

	test("an intact package is left alone; a damaged one is made again", () => {
		const s = setup();
		expect(run(s).status).toBe(0);
		const file = s.p("opt/packages", NAME);
		const before = readFileSync(file);
		const again = run(s);
		expect(again.stdout).toContain("packed copy of release 1.2.3 is in place");
		expect(readFileSync(file).equals(before)).toBe(true);
		writeFileSync(file, "damaged");
		const repaired = run(s);
		expect(repaired.status).toBe(0);
		expect(readFileSync(file).equals(Buffer.from("damaged"))).toBe(false);
	});

	test("with less than 2 GiB left after it, no package is made and the run goes on with a warning", () => {
		const s = setup();
		const r = run(s, { freeKib: 2 * 1024 * 1024 });
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain(
			"warn: not enough free space for the packed copy",
		);
		expect(r.stdout).toContain("STAGE_DONE");
		expect(existsSync(s.p("opt/packages", NAME))).toBe(false);
	});

	test("keeps as many packages as releases: the package of a pruned release goes", () => {
		const s = setup();
		const r = run(s, {
			releases: ["1.2.3", "1.2.2"],
			existing: [
				"neo-1.2.2-linux-amd64.tar.gz",
				"neo-1.2.2-linux-amd64.tar.gz.sha256",
				"neo-1.0.0-linux-amd64.tar.gz",
				"neo-1.0.0-linux-amd64.tar.gz.sha256",
			],
		});
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(readdirSync(s.p("opt/packages")).sort()).toEqual([
			"neo-1.2.2-linux-amd64.tar.gz",
			"neo-1.2.2-linux-amd64.tar.gz.sha256",
			NAME,
			`${NAME}.sha256`,
		]);
	});

	test("a failure of the packing is a warning, never the end of the install", () => {
		const s = setup();
		write(s.p("bin/tar"), "#!/bin/sh\nexit 2\n", 0o755);
		const r = run(s);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("could not be made");
		expect(r.stdout).toContain("STAGE_DONE");
		expect(existsSync(s.p("opt/packages", NAME))).toBe(false);
		expect(readdirSync(s.p("opt/packages"))).toEqual([]);
	});
});

describe("verify.sh and uninstall.sh on a worker", () => {
	const verify = read("verify.sh");

	test("a worker is checked by its own list and the panel's checks are not run on it", () => {
		const call = verify.indexOf("if neo_is_worker; then\n\tverify_worker");
		const panel = verify.indexOf('check "service is active"');
		expect(call).toBeGreaterThan(-1);
		expect(call).toBeLessThan(panel);
	});

	test("the worker list checks what box 1 depends on", () => {
		const fn = verify.slice(
			verify.indexOf("verify_worker() {"),
			verify.indexOf('[ "$(id -u)" -eq 0 ] || {'),
		);
		for (const needle of [
			"worker_agent_hello",
			"worker_sshd_applies",
			"worker_neo_cannot_write",
			"worker_panel_leftovers",
			"libvirtd is active",
			"neo-helper.socket",
			"NEO_JOBS_DIR",
			"/var/lib/neo-update is 0755 root:root",
			"agent.keys is 0644 root:root",
			"terminal.keys is 0644 root:root",
			"neo's password is locked",
			"/bin/sh",
			"NEO_PACKAGES_DIR",
		])
			expect(fn, needle).toContain(needle);
		// the panel's own units are only ever looked for to be absent
		expect(fn).not.toContain("systemctl is-active --quiet neo.service");
	});

	// run for real, cut out of verify.sh: a unit of the panel left in the systemd folder fails the worker's verify
	test.each([
		"neo-drop-public.socket",
		"neo-signin-public.service",
		"neo-signin-public.socket",
	])("%s on a worker is a leftover", (unit) => {
		const code = verify.slice(
			verify.indexOf("worker_panel_leftovers() {"),
			verify.indexOf("verify_worker() {"),
		);
		const dir = fresh();
		const run = () =>
			bash(`NEO_SYSTEMD_DIR='${dir}'; ${code}\nworker_panel_leftovers`);
		write(join(dir, "neo-helper.socket"), "[Socket]\n");
		expect(run().status).toBe(0);
		write(join(dir, unit), "[Unit]\n");
		const found = run();
		expect(found.status).toBe(1);
		expect(found.stderr).toContain(unit);
	});

	test("the checks on the key lines accept what stage 59 writes and nothing else", () => {
		const start = verify.indexOf("worker_key_lines_ok() {");
		const end = verify.indexOf("# What sshd applies to neo from box 1");
		const code = verify.slice(start, end);
		const check = (file: string, re: string, max: number, min: number) =>
			bash(
				`. "$INSTALL/lib.sh"; ${code}\nworker_key_lines_ok '${file}' "$${re}" ${max} ${min}`,
			).status === 0;
		const dir = fresh();
		const agent = join(dir, "agent.keys");
		const terminal = join(dir, "terminal.keys");
		write(agent, golden("worker-agent.keys"));
		write(terminal, golden("worker-terminal.keys"));
		expect(check(agent, "worker_agent_key_re", 1, 1)).toBe(true);
		expect(check(terminal, "worker_terminal_key_re", 1, 0)).toBe(true);
		// a terminal file with no key is fine, an agent file with no key is not
		write(terminal, "# only a comment\n");
		write(agent, "# only a comment\n");
		expect(check(terminal, "worker_terminal_key_re", 1, 0)).toBe(true);
		expect(check(agent, "worker_agent_key_re", 1, 1)).toBe(false);
		// a second key, a line without restrict, a command option, the shell key in the agent file
		const line = golden("worker-agent.keys").split("\n")[1];
		write(agent, `${line}\n${line}\n`);
		expect(check(agent, "worker_agent_key_re", 1, 1)).toBe(false);
		write(agent, `${line.replace("restrict,", "")}\n`);
		expect(check(agent, "worker_agent_key_re", 1, 1)).toBe(false);
		write(agent, `${line.replace("restrict,", 'restrict,command="sh",')}\n`);
		expect(check(agent, "worker_agent_key_re", 1, 1)).toBe(false);
		write(agent, `${golden("worker-terminal.keys").split("\n")[1]}\n`);
		expect(check(agent, "worker_agent_key_re", 1, 1)).toBe(false);
	});

	test("a worker with Docker is checked for the engine, neo-proxy, the firewall and the group, and for no worker images", () => {
		const fn = verify.slice(
			verify.indexOf("verify_worker() {"),
			verify.indexOf('[ "$(id -u)" -eq 0 ] || {'),
		);
		for (const needle of [
			'[ "$(env_get "$NEO_ENV_FILE" NEO_DOCKER)" = 1 ]',
			"docker_engine_verify",
			"docker_state_verify",
			"worker_images_verify",
		])
			expect(fn, needle).toContain(needle);
		// the functions are defined before the worker's list runs them
		for (const name of [
			"docker_engine_verify() {",
			"docker_state_verify() {",
			"neo_can_run_docker() {",
			"docker_user_jump_is_first() {",
		]) {
			expect(verify.indexOf(name), name).toBeGreaterThan(-1);
			expect(verify.indexOf(name), name).toBeLessThan(
				verify.indexOf("verify_worker() {"),
			);
		}
	});

	test.each([
		["no worker image", "", "PASS"],
		["a worker image that is there", "sha256:abc\n", "WARN"],
	])("worker_images_verify with %s", (_name, images, want) => {
		const start = verify.indexOf("worker_images_verify() {");
		const code = verify.slice(start, verify.indexOf("\n}\n", start) + 3);
		const r = bash(
			`pass() { echo PASS; }; warn_check() { echo WARN; }; docker() { printf '%s' "$IMAGES"; }\n${code}\nworker_images_verify`,
			{ IMAGES: images },
		);
		expect(r.stdout.trim()).toBe(want);
	});

	test("uninstall leaves the stacks, the volumes, neo-proxy and Docker alone, and takes neo out of the group docker", () => {
		const runs = read("uninstall.sh")
			.split("\n")
			.filter((l) => !/^\s*(#|echo )/.test(l))
			.join("\n");
		expect(runs).not.toMatch(/docker (volume|network) (rm|prune)/);
		expect(runs).not.toMatch(/docker system prune|compose down/);
		expect(runs).not.toMatch(/rm -[a-z]+ [^\n]*NEO_STACKS_DIR/);
		expect(runs).not.toMatch(/apt-get (remove|purge)[^\n]*docker/);
		expect(runs).toContain('gpasswd -d "$NEO_USER" docker');
	});

	test("the panel's own service-user check still demands nologin", () => {
		expect(verify).toContain(
			'check "neo has no login shell" "the shell of neo is not nologin" test "$(getent passwd "$NEO_USER" | cut -d: -f7)" = /usr/sbin/nologin',
		);
	});

	test("uninstall removes the drop-in, the keys, the forced command and the packages, and reloads sshd only when it accepts the rest", () => {
		const text = read("uninstall.sh");
		for (const needle of [
			'rm -f "$NEO_AGENT_SSHD_DROPIN"',
			'rm -rf "$NEO_SSH_DIR"',
			'rm -f "$NEO_AGENT_BIN"',
			'rm -rf "$NEO_PACKAGES_DIR"',
			"if sshd -t 2>/dev/null; then",
			"usermod --shell /usr/sbin/nologin",
		])
			expect(text, needle).toContain(needle);
		expect(text.indexOf("sshd -t")).toBeGreaterThan(
			text.indexOf('rm -rf "$NEO_SSH_DIR"'),
		);
	});
});
