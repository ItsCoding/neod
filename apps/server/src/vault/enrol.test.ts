import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	keyAllowsForwarding,
	keyPermissions,
	type SpawnTextPty,
	TERMINAL_KEY_OPTIONS,
	type TextPty,
} from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	ACCESS_SCRIPT,
	ENROL_SCRIPT,
	enrolVm,
	updateTerminalAccess,
} from "./enrol.js";

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const KEY = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPbrfeNtUF9BKy6j+e7Bo2bsJagL/4OKc3Dj43SY2ksv neo@host`;
const BLOB =
	"AAAAC3NzaC1lZDI1NTE5AAAAIPbrfeNtUF9BKy6j+e7Bo2bsJagL/4OKc3Dj43SY2ksv";
const PASSWORD = "s3cret-pass word";
// A real ed25519 host key line, as ssh writes it to a known_hosts file.
const HOST_KEY_LINE = `neo-vm-${UUID} ssh-ed25519 ${BLOB}\n`;

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-enrol-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

interface Script {
	/** What the fake ssh prints, in order, with `{prompt}` marking where it waits for the password. */
	chunks: string[];
	exit: number | null;
	/** Written into the known_hosts file the way ssh does on first use. */
	hostKey?: boolean;
}

function rig(script: Script) {
	const events: string[] = [];
	const written: string[] = [];
	let argv: string[] = [];
	let env: Record<string, string> = {};
	const knownHostsFile = join(base, "known_hosts");
	writeFileSync(knownHostsFile, "");
	const identity = {
		async open(target: { host: string; port: number; user: string }) {
			events.push(`open ${target.user}@${target.host}:${target.port}`);
			return {
				keyFile: join(base, "id"),
				knownHostsFile,
				async dispose() {
					events.push("dispose");
				},
			};
		},
	};
	const spawnPty: SpawnTextPty = (file, args, environment) => {
		events.push(`spawn ${file}`);
		argv = args;
		env = environment;
		let data: (text: string) => void = () => {};
		let exit: (code: number | null) => void = () => {};
		const pty: TextPty = {
			onData(cb) {
				data = cb;
			},
			onExit(cb) {
				exit = cb;
			},
			write(text) {
				written.push(text);
				if (script.hostKey) writeFileSync(knownHostsFile, HOST_KEY_LINE);
				// After the password the machine answers with the rest.
				queueMicrotask(() => {
					for (const chunk of script.chunks.slice(
						script.chunks.indexOf("{prompt}") + 1,
					))
						data(chunk);
					exit(script.exit);
				});
			},
			kill() {
				events.push("kill");
				exit(null);
			},
		};
		queueMicrotask(() => {
			const at = script.chunks.indexOf("{prompt}");
			const before = at === -1 ? script.chunks : script.chunks.slice(0, at);
			for (const chunk of before) data(chunk);
			if (script.chunks.indexOf("{prompt}") === -1) exit(script.exit);
			else data("user@192.168.122.41's password: ");
		});
		return pty;
	};
	return {
		events,
		written,
		get argv() {
			return argv;
		},
		get env() {
			return env;
		},
		options: {
			machine: { uuid: UUID, name: "dev-box", ip: "192.168.122.41" },
			user: "user",
			password: PASSWORD,
			identity,
			publicKey: KEY,
			tmuxConf: "set -g status off\n",
			spawnPty,
			timeoutMs: 200,
		},
	};
}

const OK = ["{prompt}", "neo-enrol:tmux=yes\r\n", "neo-enrol:ok\r\n"];

describe("enrolVm", () => {
	test("the password is written once, after the prompt, and appears nowhere else: not in argv, the environment or the events", async () => {
		const r = rig({ chunks: OK, exit: 0, hostKey: true });
		const result = await enrolVm(r.options);
		expect(r.written).toEqual([`${PASSWORD}\n`]);
		expect(JSON.stringify(r.argv)).not.toContain("s3cret");
		expect(JSON.stringify(r.env)).not.toContain("s3cret");
		expect(JSON.stringify(r.events)).not.toContain("s3cret");
		expect(result).toMatchObject({
			tmux: true,
			hostKeyAlias: `neo-vm-${UUID}`,
		});
		expect(result.hostKeyFingerprint).toMatch(/^SHA256:/);
		// Host keys are kept under the alias, and the identity is always given back.
		expect(r.events).toEqual([
			`open user@neo-vm-${UUID}:22`,
			"spawn ssh",
			"dispose",
		]);
	});

	test("ssh is told what to do: password only, one attempt, trust on first use under the alias, no forwarding", async () => {
		const r = rig({ chunks: OK, exit: 0 });
		await enrolVm(r.options);
		const args = r.argv;
		expect(args.slice(0, 4)).toEqual(["-tt", "-F", "/dev/null", "-p"]);
		for (const option of [
			"PreferredAuthentications=password,keyboard-interactive",
			"PubkeyAuthentication=no",
			"NumberOfPasswordPrompts=1",
			"StrictHostKeyChecking=accept-new",
			`HostKeyAlias=neo-vm-${UUID}`,
			`UserKnownHostsFile=${join(base, "known_hosts")}`,
			"GlobalKnownHostsFile=/dev/null",
			"ClearAllForwardings=yes",
		])
			expect(args).toContain(option);
		expect(args.at(-2)).toBe("user@192.168.122.41");
		expect(r.env).toEqual({
			PATH: expect.any(String),
			TERM: "dumb",
			LANG: "C",
		});
	});

	test("the remote command is one `sh -c` word list: the script, the key and the tmux settings are single words whatever they hold", async () => {
		const hostile = "x'; touch /tmp/pwned; echo '\n$(id) `id` \\ \"";
		const r = rig({ chunks: OK, exit: 0 });
		await enrolVm({ ...r.options, tmuxConf: hostile });
		const remote = r.argv.at(-1) ?? "";
		const out = execFileSync(
			"sh",
			["-c", `sh() { printf '%s\\0' "$@"; }; ${remote}`],
			{ encoding: "utf8" },
		);
		const words = out.split("\0").slice(0, -1);
		expect(words).toEqual([
			"-c",
			ENROL_SCRIPT,
			"neo-enrol",
			`ssh-ed25519 ${BLOB}`,
			hostile,
		]);
	});

	test("a hostile user, address, key or password is refused before anything starts", async () => {
		for (const over of [
			{ user: "user; reboot" },
			{ user: "-oProxyCommand=x" },
			{ user: "Root" },
			{ user: "" },
			{ machine: { uuid: UUID, name: "dev-box", ip: "1.2.3.4; id" } },
			{ machine: { uuid: UUID, name: "dev-box", ip: "-oProxyCommand=x" } },
			{ machine: { uuid: "../x", name: "dev-box", ip: "192.168.122.41" } },
			{ publicKey: `ssh-ed25519 ${BLOB}"\nssh-rsa AAAA evil` },
			{ publicKey: `command="id" ssh-ed25519 ${BLOB}` },
			{ publicKey: "not a key" },
			{ password: "" },
			{ password: "a\nb" },
			{ password: "x".repeat(1025) },
		]) {
			const r = rig({ chunks: OK, exit: 0 });
			await expect(enrolVm({ ...r.options, ...over })).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(r.events).toEqual([]);
		}
	});

	test("a changed host key is CONFLICT and the password was never sent", async () => {
		const r = rig({
			chunks: [
				"@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\r\n",
				"Host key verification failed.\r\n",
			],
			exit: 255,
		});
		await expect(enrolVm(r.options)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("host key of dev-box changed"),
		});
		expect(r.written).toEqual([]);
		expect(r.events.at(-1)).toBe("dispose");
	});

	test("a wrong password is INVALID with one uniform message", async () => {
		const r = rig({
			chunks: ["{prompt}", "Permission denied, please try again.\r\n"],
			exit: 255,
		});
		await expect(enrolVm(r.options)).rejects.toMatchObject({
			code: "INVALID",
			message: "Wrong user or password",
		});
	});

	test("a second password prompt (ssh falls back to keyboard-interactive) means the password was wrong; it is never answered twice", async () => {
		const r = rig({
			chunks: ["{prompt}", "user@192.168.122.41's password: "],
			exit: 255,
		});
		await expect(enrolVm(r.options)).rejects.toMatchObject({
			code: "INVALID",
			message: "Wrong user or password",
		});
		expect(r.written).toEqual([`${PASSWORD}\n`]);
		expect(r.events).toContain("kill");
	});

	test("a machine that never asks for a password says so; one that is not reachable is UNAVAILABLE", async () => {
		await expect(
			enrolVm(
				rig({
					chunks: ["user@x: Permission denied (publickey).\r\n"],
					exit: 255,
				}).options,
			),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("does not accept password logins"),
		});
		await expect(
			enrolVm(
				rig({
					chunks: [
						"ssh: connect to host 192.168.122.41 port 22: Connection refused\r\n",
					],
					exit: 255,
				}).options,
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("a machine that does not answer in time is killed and UNAVAILABLE", async () => {
		const r = rig({ chunks: [], exit: 0 });
		const spawn: SpawnTextPty = () => ({
			onData() {},
			onExit() {},
			write() {},
			kill() {
				r.events.push("kill");
			},
		});
		await expect(
			enrolVm({ ...r.options, spawnPty: spawn, timeoutMs: 20 }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(r.events).toContain("kill");
		expect(r.events.at(-1)).toBe("dispose");
	});

	test("a script that ends without its marker is not a success; no output leaks into the error", async () => {
		const r = rig({
			chunks: ["{prompt}", "garbage s3cret-pass word\r\n"],
			exit: 0,
		});
		const failure = await enrolVm(r.options).catch((e: Error) => e);
		expect(failure).toMatchObject({ code: "INTERNAL" });
		expect(String((failure as Error).message)).not.toContain("s3cret");
	});

	test("a password that is part of a marker does not make a successful enrolment read as failed", async () => {
		for (const password of ["neo", "ok", "tmux=yes", "neo-enrol:ok"]) {
			const r = rig({ chunks: OK, exit: 0, hostKey: true });
			await expect(
				enrolVm({ ...r.options, password }),
			).resolves.toMatchObject({ tmux: true });
		}
	});

	test("a linked authorized_keys on the machine is told in a sentence", async () => {
		// also with a password that is part of the marker
		for (const password of [PASSWORD, "link"]) {
			const r = rig({
				chunks: ["{prompt}", "neo-enrol:link\r\n"],
				exit: 0,
				hostKey: true,
			});
			await expect(
				enrolVm({ ...r.options, password }),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message:
					"authorized_keys of user on dev-box is a link to another file. neod did not change it. Make it a regular file, then set up the terminal access again.",
			});
		}
	});
});

/** Lines of other people that are not valid text: a Latin-1 byte, a NUL, a carriage return, bytes no encoding has. */
const NOT_TEXT = [
	"ssh-ed25519 AAAAOTHERLATINLATINLATIN M\xfcller@old-laptop",
	"ssh-ed25519 AAAAOTHERNULNULNULNULNULNUL a\x00b@example.com",
	"ssh-ed25519 AAAAOTHERCRCRCRCRCRCRCRCR windows@example.com\r",
	"# \xff\xfe\x80 a note",
];
const latin1Lines = (...lines: string[]): Buffer =>
	Buffer.from(lines.map((line) => `${line}\n`).join(""), "latin1");

/** A `grep` that does what GNU grep does with a line it cannot decode: leaves it out and still says all is well. */
function lossyGrepPath(dir: string): string {
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, "grep"),
		"#!/bin/sh\n/usr/bin/grep \"$@\" | /usr/bin/sed '/colleague/d'\n",
		{ mode: 0o755 },
	);
	return `${bin}:${process.env.PATH}`;
}

describe("the script that runs on the machine", () => {
	const home = () => join(base, "home");
	function run(
		key: string,
		conf: string,
		client = "10.0.0.1 5555 10.0.0.2 22",
	) {
		return execFileSync("sh", ["-c", ENROL_SCRIPT, "neo-enrol", key, conf], {
			encoding: "utf8",
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home(),
				SSH_CONNECTION: client,
			},
		});
	}
	const authorized = () =>
		readFileSync(join(home(), ".ssh", "authorized_keys"), "utf8");

	beforeEach(() => mkdirSync(home(), { recursive: true }));

	test("installs one restricted line for the address neod comes from, the tmux settings, and says whether tmux exists", () => {
		const out = run(`ssh-ed25519 ${BLOB}`, "set -g status off\n");
		expect(out).toMatch(/neo-enrol:tmux=(yes|no)/);
		expect(out).toContain("neo-enrol:ok");
		expect(authorized()).toBe(
			`from="10.0.0.1",restrict,pty,port-forwarding ssh-ed25519 ${BLOB} neo-terminal\n`,
		);
		expect(readFileSync(join(home(), ".config/neo/tmux.conf"), "utf8")).toBe(
			"set -g status off\n",
		);
		expect(statSync(join(home(), ".ssh/authorized_keys")).mode & 0o777).toBe(
			0o600,
		);
		expect(statSync(join(home(), ".ssh")).mode & 0o077).toBe(0);
	});

	test("a second enrolment replaces the neod line only: the owner's own keys stay, no leftover file", () => {
		mkdirSync(join(home(), ".ssh"), { recursive: true });
		chmodSync(join(home(), ".ssh"), 0o700);
		writeFileSync(
			join(home(), ".ssh/authorized_keys"),
			`ssh-rsa AAAAowner user@laptop\nfrom="1.1.1.1",restrict,pty ssh-ed25519 OLDKEY neo-terminal\nssh-ed25519 AAAAother me@phone`,
		);
		run(`ssh-ed25519 ${BLOB}`, "x", "10.9.9.9 1 2 22");
		run(`ssh-ed25519 ${BLOB}`, "x", "10.9.9.9 1 2 22");
		const lines = authorized().trimEnd().split("\n");
		expect(lines).toEqual([
			"ssh-rsa AAAAowner user@laptop",
			"ssh-ed25519 AAAAother me@phone",
			`from="10.9.9.9",restrict,pty,port-forwarding ssh-ed25519 ${BLOB} neo-terminal`,
		]);
		expect(
			execFileSync("ls", ["-A", join(home(), ".ssh")], { encoding: "utf8" })
				.trim()
				.split("\n"),
		).toEqual(["authorized_keys"]);
	});

	test("neod's old line with a CRLF ending is found and replaced, the other lines stay as they are", () => {
		mkdirSync(join(home(), ".ssh"), { recursive: true });
		writeFileSync(
			join(home(), ".ssh/authorized_keys"),
			`ssh-rsa AAAAowner user@laptop\r\nfrom="1.1.1.1",restrict,pty ssh-ed25519 OLDKEY neo-terminal\r\n`,
		);
		run(`ssh-ed25519 ${BLOB}`, "x");
		expect(authorized()).toBe(
			`ssh-rsa AAAAowner user@laptop\r\nfrom="10.0.0.1",restrict,pty,port-forwarding ssh-ed25519 ${BLOB} neo-terminal\n`,
		);
	});

	test("a linked authorized_keys is neither replaced nor written through", () => {
		const list = join(home(), "key-list");
		const file = join(home(), ".ssh", "authorized_keys");
		mkdirSync(join(home(), ".ssh"), { recursive: true });
		writeFileSync(list, "ssh-ed25519 AAAAother me@phone\n");
		symlinkSync(list, file);
		expect(run(`ssh-ed25519 ${BLOB}`, "x").trim()).toBe("neo-enrol:link");
		expect(lstatSync(file).isSymbolicLink()).toBe(true);
		expect(readFileSync(list, "utf8")).toBe("ssh-ed25519 AAAAother me@phone\n");
		// nothing else was set up, and no work file is left
		expect(existsSync(join(home(), ".config/neo/tmux.conf"))).toBe(false);
		expect(
			execFileSync("ls", ["-A", join(home(), ".ssh")], { encoding: "utf8" }),
		).toBe("authorized_keys\n");
		// a link that points nowhere: nothing is created at its end
		rmSync(list);
		expect(run(`ssh-ed25519 ${BLOB}`, "x").trim()).toBe("neo-enrol:link");
		expect(existsSync(list)).toBe(false);
	});

	test("without SSH_CONNECTION nothing is installed", () => {
		expect(() => run(`ssh-ed25519 ${BLOB}`, "x", "")).toThrow();
		expect(() => readFileSync(join(home(), ".ssh/authorized_keys"))).toThrow();
	});

	test("hostile tmux settings are written byte for byte and run nothing", () => {
		const hostile =
			"x'; touch pwned; echo '\n$(touch pwned2) `touch pwned3` \\ \"\n";
		run(`ssh-ed25519 ${BLOB}`, hostile);
		expect(readFileSync(join(home(), ".config/neo/tmux.conf"), "utf8")).toBe(
			hostile,
		);
		for (const name of ["pwned", "pwned2", "pwned3"])
			expect(() => statSync(join(home(), name))).toThrow();
	});

	const keyFile = () => join(home(), ".ssh", "authorized_keys");
	const withKeys = (content: Buffer) => {
		mkdirSync(join(home(), ".ssh"), { recursive: true, mode: 0o700 });
		writeFileSync(keyFile(), content, { mode: 0o600 });
	};
	const enrolWithPath = (path: string) =>
		execFileSync(
			"sh",
			["-c", ENROL_SCRIPT, "neo-enrol", `ssh-ed25519 ${BLOB}`, "x"],
			{
				env: {
					PATH: path,
					HOME: home(),
					SSH_CONNECTION: "10.0.0.1 5555 10.0.0.2 22",
					LC_ALL: "en_US.UTF-8",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
	const LINE = `from="10.0.0.1",restrict,pty,port-forwarding ssh-ed25519 ${BLOB} neo-terminal`;

	test("lines that are not valid text survive enrolment byte for byte", () => {
		withKeys(latin1Lines(...NOT_TEXT, "ssh-ed25519 OLDKEY neo-terminal"));
		enrolWithPath(process.env.PATH ?? "");
		expect(readFileSync(keyFile()).toString("latin1")).toBe(
			latin1Lines(...NOT_TEXT, LINE).toString("latin1"),
		);
		expect(
			execFileSync("ls", ["-A", join(home(), ".ssh")], { encoding: "utf8" }),
		).toBe("authorized_keys\n");
	});

	test("a filter that loses a line of somebody else is caught: the file is not replaced", () => {
		const before = latin1Lines("ssh-rsa AAAAowner colleague@example.com");
		withKeys(before);
		expect(() => enrolWithPath(lossyGrepPath(base))).toThrow();
		expect(readFileSync(keyFile())).toEqual(before);
	});

	// root reads a file whatever its mode says, so the failing read cannot be made there
	test.skipIf(process.getuid?.() === 0)(
		"a key file that cannot be read is left as it is",
		() => {
			const before = latin1Lines("ssh-rsa AAAAowner user@laptop");
			withKeys(before);
			chmodSync(keyFile(), 0o200);
			expect(() => enrolWithPath(process.env.PATH ?? "")).toThrow();
			chmodSync(keyFile(), 0o600);
			expect(readFileSync(keyFile())).toEqual(before);
		},
	);
});

describe("the line neod installs allows a forward and nothing else beyond a terminal", () => {
	test("by the rules of sshd: pty and port forwarding only", () => {
		const options = TERMINAL_KEY_OPTIONS;
		expect(options).toBe("restrict,pty,port-forwarding");
		expect(keyAllowsForwarding(`from="10.0.0.1",${options}`)).toBe(true);
		expect([...keyPermissions(options)].sort()).toEqual([
			"port-forwarding",
			"pty",
		]);
	});
});

describe("the script that gives neod's key on an enrolled machine the current options", () => {
	const home = () => join(base, "home");
	const file = () => join(home(), ".ssh", "authorized_keys");
	function run(key: string, client = "10.0.0.1 5555 10.0.0.2 22") {
		return execFileSync("sh", ["-c", ACCESS_SCRIPT, "neo-access", key], {
			encoding: "utf8",
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home(),
				SSH_CONNECTION: client,
			},
		});
	}
	const OLD = `from="10.0.0.1",restrict,pty ssh-ed25519 ${BLOB} neo-terminal`;
	beforeEach(() => {
		mkdirSync(join(home(), ".ssh"), { recursive: true, mode: 0o700 });
	});

	test("rewrites neod's old line in place and keeps every other line byte for byte", () => {
		writeFileSync(
			file(),
			`ssh-rsa AAAAowner user@laptop\n${OLD}\n# a comment\nssh-ed25519 AAAAother me@phone`,
			{ mode: 0o600 },
		);
		expect(run(`ssh-ed25519 ${BLOB}`)).toContain("neo-access:updated");
		expect(readFileSync(file(), "utf8")).toBe(
			`ssh-rsa AAAAowner user@laptop\nfrom="10.0.0.1",restrict,pty,port-forwarding ssh-ed25519 ${BLOB} neo-terminal\n# a comment\nssh-ed25519 AAAAother me@phone\n`,
		);
		expect(statSync(file()).mode & 0o777).toBe(0o600);
		// idempotent, and no leftover file
		expect(run(`ssh-ed25519 ${BLOB}`)).toContain("neo-access:unchanged");
		expect(
			execFileSync("ls", ["-A", join(home(), ".ssh")], { encoding: "utf8" })
				.trim()
				.split("\n"),
		).toEqual(["authorized_keys"]);
	});

	test("neod's line with a CRLF ending is found and rewritten, the other lines stay as they are", () => {
		writeFileSync(
			file(),
			`ssh-rsa AAAAowner user@laptop\r\n${OLD}\r\n# a comment\r\n`,
			{ mode: 0o600 },
		);
		expect(run(`ssh-ed25519 ${BLOB}`)).toContain("neo-access:updated");
		expect(readFileSync(file(), "utf8")).toBe(
			`ssh-rsa AAAAowner user@laptop\r\nfrom="10.0.0.1",restrict,pty,port-forwarding ssh-ed25519 ${BLOB} neo-terminal\n# a comment\r\n`,
		);
	});

	test("lines that are not valid text survive the rewrite byte for byte", () => {
		writeFileSync(file(), latin1Lines(...NOT_TEXT, OLD), { mode: 0o600 });
		expect(run(`ssh-ed25519 ${BLOB}`)).toContain("neo-access:updated");
		expect(readFileSync(file()).toString("latin1")).toBe(
			latin1Lines(
				...NOT_TEXT,
				`from="10.0.0.1",restrict,pty,port-forwarding ssh-ed25519 ${BLOB} neo-terminal`,
			).toString("latin1"),
		);
	});

	test("a rewrite that loses a line of somebody else is caught: the file is not replaced", () => {
		const before = latin1Lines("ssh-rsa AAAAowner colleague@example.com", OLD);
		writeFileSync(file(), before, { mode: 0o600 });
		expect(() =>
			execFileSync(
				"sh",
				["-c", ACCESS_SCRIPT, "neo-access", `ssh-ed25519 ${BLOB}`],
				{
					env: {
						PATH: lossyGrepPath(base),
						HOME: home(),
						SSH_CONNECTION: "10.0.0.1 5555 10.0.0.2 22",
					},
					stdio: ["ignore", "pipe", "pipe"],
				},
			),
		).toThrow();
		expect(readFileSync(file())).toEqual(before);
	});

	test("touches only the line of neod's own key: another key with the same comment stays, no line means nothing is written", () => {
		const other = `from="9.9.9.9",restrict,pty ssh-ed25519 AAAAdifferent neo-terminal`;
		writeFileSync(file(), `${other}\nssh-rsa AAAAowner user@laptop\n`, {
			mode: 0o600,
		});
		expect(run(`ssh-ed25519 ${BLOB}`)).toContain("neo-access:no-line");
		expect(readFileSync(file(), "utf8")).toBe(
			`${other}\nssh-rsa AAAAowner user@laptop\n`,
		);
	});

	test("a symlinked .ssh, a symlinked authorized_keys and a FIFO are not followed or opened: no-line, nothing written", () => {
		const elsewhere = join(base, "elsewhere");
		mkdirSync(elsewhere, { recursive: true });
		const real = join(elsewhere, "authorized_keys");
		writeFileSync(real, `${OLD}\n`, { mode: 0o600 });

		// authorized_keys is a link to a file with neo's old line
		symlinkSync(real, file());
		expect(run(`ssh-ed25519 ${BLOB}`)).toContain("neo-access:no-line");
		expect(readFileSync(real, "utf8")).toBe(`${OLD}\n`);
		rmSync(file());

		// .ssh is a link to a directory with the file
		rmSync(join(home(), ".ssh"), { recursive: true });
		symlinkSync(elsewhere, join(home(), ".ssh"));
		expect(run(`ssh-ed25519 ${BLOB}`)).toContain("neo-access:no-line");
		expect(readFileSync(real, "utf8")).toBe(`${OLD}\n`);
		rmSync(join(home(), ".ssh"));

		// authorized_keys is a FIFO: never opened (a reader would block), nothing written
		mkdirSync(join(home(), ".ssh"), { mode: 0o700 });
		execFileSync("mkfifo", [file()]);
		expect(run(`ssh-ed25519 ${BLOB}`)).toContain("neo-access:no-line");
		expect(
			execFileSync("ls", ["-A", join(home(), ".ssh")], { encoding: "utf8" })
				.trim()
				.split("\n"),
		).toEqual(["authorized_keys"]);
	});

	test("a double line collapses to one; no file, no SSH_CONNECTION: nothing is written", () => {
		writeFileSync(file(), `${OLD}\nssh-rsa AAAAowner user@laptop\n${OLD}\n`, {
			mode: 0o600,
		});
		run(`ssh-ed25519 ${BLOB}`);
		expect(readFileSync(file(), "utf8").match(/neo-terminal/g)).toHaveLength(1);
		expect(() => run(`ssh-ed25519 ${BLOB}`, "")).toThrow();
		rmSync(file());
		expect(run(`ssh-ed25519 ${BLOB}`)).toContain("neo-access:no-line");
		expect(() => readFileSync(file())).toThrow();
	});

	test("updateTerminalAccess passes the key as a positional parameter and reads the answer", async () => {
		const calls: Array<{ target?: string; args?: string[] }> = [];
		const driver = {
			async runScript(o: { target?: string; args?: string[] }) {
				calls.push(o);
				return { code: 0, stdout: "neo-access:updated\n", stderr: "" };
			},
		};
		await expect(updateTerminalAccess(driver, "dev-box", KEY)).resolves.toBe(
			"updated",
		);
		expect(calls[0]).toMatchObject({
			target: "dev-box",
			args: [`ssh-ed25519 ${BLOB}`],
		});
		await expect(
			updateTerminalAccess(driver, "dev-box", "ssh-ed25519 x y; rm -rf /"),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			updateTerminalAccess(
				{ runScript: async () => ({ code: 1, stdout: "", stderr: "x" }) },
				"dev-box",
				KEY,
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});
