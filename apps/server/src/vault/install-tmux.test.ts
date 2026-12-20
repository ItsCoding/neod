import { execFileSync, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnTextPty, TextPty } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	INSTALL_TMUX_SCRIPT,
	installTmux,
	installTmuxArgs,
} from "./install-tmux.js";

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const PASSWORD = "s3cret-pass word";
const PROMPT = "neo-sudo:";

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-install-tmux-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

interface Script {
	/** What the fake ssh prints, in order; `{prompt}` is where sudo asks for the password and the fake waits for the answer. */
	chunks: string[];
	exit: number | null;
}

function rig(script: Script) {
	const events: string[] = [];
	const written: string[] = [];
	let argv: string[] = [];
	let env: Record<string, string> = {};
	const identity = {
		async open(target: { host: string; port: number; user: string }) {
			events.push(`open ${target.user}@${target.host}:${target.port}`);
			return {
				keyFile: join(base, "id"),
				knownHostsFile: join(base, "known_hosts"),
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
		let at = 0;
		// Prints until the next prompt (and the prompt), or to the end and exits.
		const play = () => {
			while (at < script.chunks.length) {
				const chunk = script.chunks[at++] as string;
				if (chunk === "{prompt}") {
					data(PROMPT);
					return;
				}
				data(chunk);
			}
			exit(script.exit);
		};
		const pty: TextPty = {
			onData(cb) {
				data = cb;
			},
			onExit(cb) {
				exit = cb;
			},
			write(text) {
				written.push(text);
				queueMicrotask(play);
			},
			kill() {
				events.push("kill");
				exit(null);
			},
		};
		queueMicrotask(play);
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
			spawnPty,
			timeoutMs: 200,
		},
	};
}

const OK = ["{prompt}", "Reading package lists...\r\n", "neo-tmux:ok\r\n"];

describe("installTmux", () => {
	test("the password is written once, after the sudo prompt, and appears nowhere else: not in argv, the environment or the events", async () => {
		const r = rig({ chunks: OK, exit: 0 });
		const result = await installTmux(r.options);
		expect(result).toEqual({ present: true, installed: true });
		expect(r.written).toEqual([`${PASSWORD}\n`]);
		expect(JSON.stringify(r.argv)).not.toContain("s3cret");
		expect(JSON.stringify(r.env)).not.toContain("s3cret");
		expect(JSON.stringify(r.events)).not.toContain("s3cret");
		expect(r.events).toEqual([
			`open user@neo-vm-${UUID}:22`,
			"spawn ssh",
			"dispose",
		]);
	});

	test("nothing is typed before the prompt, and tmux that is already there needs no password at all", async () => {
		const r = rig({ chunks: ["neo-tmux:present\r\n"], exit: 0 });
		expect(await installTmux(r.options)).toEqual({
			present: true,
			installed: false,
		});
		expect(r.written).toEqual([]);
	});

	test("ssh uses the key only, the pinned host key (strict), one terminal, no forwarding and no secret in its environment", async () => {
		const r = rig({ chunks: OK, exit: 0 });
		await installTmux(r.options);
		const args = r.argv;
		expect(args.slice(0, 4)).toEqual(["-tt", "-F", "/dev/null", "-p"]);
		for (const option of [
			"IdentitiesOnly=yes",
			"BatchMode=yes",
			"StrictHostKeyChecking=yes",
			`HostKeyAlias=neo-vm-${UUID}`,
			`UserKnownHostsFile=${join(base, "known_hosts")}`,
			"GlobalKnownHostsFile=/dev/null",
			"ClearAllForwardings=yes",
		])
			expect(args).toContain(option);
		expect(args).not.toContain("StrictHostKeyChecking=accept-new");
		expect(args[args.indexOf("-i") + 1]).toBe(join(base, "id"));
		expect(args.at(-2)).toBe("user@192.168.122.41");
		expect(r.env).toEqual({
			PATH: expect.any(String),
			TERM: "dumb",
			LANG: "C",
		});
	});

	test("the remote command is the fixed script as one `sh -c` word and nothing else", async () => {
		const r = rig({ chunks: OK, exit: 0 });
		await installTmux(r.options);
		const remote = r.argv.at(-1) ?? "";
		const out = execFileSync(
			"sh",
			["-c", `sh() { printf '%s\\0' "$@"; }; ${remote}`],
			{ encoding: "utf8" },
		);
		expect(out.split("\0").slice(0, -1)).toEqual([
			"-c",
			INSTALL_TMUX_SCRIPT,
			"neo-tmux",
		]);
		// The script holds no value of the machine, the user or the password.
		for (const value of ["user", "192.168.122.41", "dev-box", PASSWORD])
			expect(INSTALL_TMUX_SCRIPT).not.toContain(value);
	});

	test("a hostile user, address, uuid or password is refused before anything starts", async () => {
		for (const over of [
			{ user: "user; reboot" },
			{ user: "-oProxyCommand=x" },
			{ user: "Root" },
			{ user: "" },
			{ machine: { uuid: UUID, name: "dev-box", ip: "1.2.3.4; id" } },
			{ machine: { uuid: UUID, name: "dev-box", ip: "-oProxyCommand=x" } },
			{ machine: { uuid: "../x", name: "dev-box", ip: "192.168.122.41" } },
			{ password: "" },
			{ password: "a\nb" },
			{ password: "x".repeat(1025) },
		]) {
			const r = rig({ chunks: OK, exit: 0 });
			await expect(
				installTmux({ ...r.options, ...over }),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(r.events).toEqual([]);
		}
	});

	test("a wrong password (sudo asks again) is INVALID, never answered twice, and the install is stopped", async () => {
		const r = rig({
			chunks: ["{prompt}", "\r\nSorry, try again.\r\n", "{prompt}"],
			exit: 1,
		});
		await expect(installTmux(r.options)).rejects.toMatchObject({
			code: "INVALID",
			message: "Wrong password or no sudo rights",
		});
		expect(r.written).toEqual([`${PASSWORD}\n`]);
		expect(r.events).toContain("kill");
	});

	test("a user without sudo rights, or without sudo, gets the install-it-as-root sentence", async () => {
		for (const chunks of [
			["{prompt}", "\r\nuser is not in the sudoers file.\r\n"],
			["neo-tmux:nosudo\r\n"],
			["{prompt}", "\r\nSorry, user user may not run sudo on dev-box.\r\n"],
		]) {
			const r = rig({ chunks, exit: 1 });
			await expect(installTmux(r.options)).rejects.toMatchObject({
				code: "CONFLICT",
				message: "user cannot use sudo; install tmux as root in dev-box",
			});
		}
	});

	test("no known package manager, a failing one and a changed host key each have their own message", async () => {
		await expect(
			installTmux(rig({ chunks: ["neo-tmux:nopm\r\n"], exit: 0 }).options),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("no package manager neod knows"),
		});
		await expect(
			installTmux(
				rig({
					chunks: [
						"{prompt}",
						"E: Unable to locate package\r\n",
						"neo-tmux:fail=100\r\n",
					],
					exit: 0,
				}).options,
			),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("failed (exit 100)"),
		});
		const changed = rig({
			chunks: [
				"@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\r\n",
				"Host key verification failed.\r\n",
			],
			exit: 255,
		});
		await expect(installTmux(changed.options)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("not the one neod saved"),
		});
		expect(changed.written).toEqual([]);
	});

	test("a machine that is not reachable is UNAVAILABLE, one that does not finish in time is killed and UNAVAILABLE", async () => {
		await expect(
			installTmux(
				rig({
					chunks: [
						"ssh: connect to host 192.168.122.41 port 22: Connection refused\r\n",
					],
					exit: 255,
				}).options,
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		const r = rig({ chunks: [], exit: 0 });
		const hang: SpawnTextPty = () => ({
			onData() {},
			onExit() {},
			write() {},
			kill() {
				r.events.push("kill");
			},
		});
		await expect(
			installTmux({ ...r.options, spawnPty: hang, timeoutMs: 20 }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(r.events).toContain("kill");
		expect(r.events.at(-1)).toBe("dispose");
	});

	test("what the machine prints never reaches an error, and a script that ends without a marker is not a success", async () => {
		const r = rig({
			chunks: ["{prompt}", `garbage ${PASSWORD} here\r\n`],
			exit: 0,
		});
		const failure = await installTmux(r.options).catch((e: Error) => e);
		expect(failure).toMatchObject({ code: "INTERNAL" });
		expect(String((failure as Error).message)).not.toContain("s3cret");
	});

	test("a password the terminal echoed back does not make a marker unreadable or end up in an error", async () => {
		const r = rig({
			chunks: ["{prompt}", `${PASSWORD}\r\n`, "neo-tmux:ok\r\n"],
			exit: 0,
		});
		expect(await installTmux(r.options)).toMatchObject({ installed: true });
	});

	test("installTmuxArgs puts the user and address last, before the remote command only", () => {
		const args = installTmuxArgs(
			{ user: "user", ip: "10.0.0.5", port: 2222, alias: "neo-vm-x" },
			{ keyFile: "/k", knownHostsFile: "/h" },
			"REMOTE",
		);
		expect(args.slice(-2)).toEqual(["user@10.0.0.5", "REMOTE"]);
		expect(args[args.indexOf("-p") + 1]).toBe("2222");
	});
});

describe("the script that runs on the machine", () => {
	// A directory of fakes is the whole PATH: only the tools a test names exist, so the real host's apt/sudo are never used.
	function machine(
		tools: string[],
		over: { uid?: string; pmExit?: number } = {},
	) {
		const bin = join(base, "bin");
		const log = join(base, "log");
		mkdirSync(bin, { recursive: true });
		writeFileSync(log, "");
		const fake = (name: string, body: string) => {
			writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
			chmodSync(join(bin, name), 0o755);
		};
		symlinkSync("/bin/sh", join(bin, "sh"));
		symlinkSync("/bin/chmod", join(bin, "chmod"));
		fake("id", `echo ${over.uid ?? "1000"}`);
		for (const tool of tools) {
			if (tool === "sudo") {
				// Prompts like sudo -S -p neo-sudo:, reads the password from stdin, then runs the rest.
				fake(
					"sudo",
					[
						`printf 'sudo %s\\n' "$*" >> ${log}`,
						'[ "$1" = -k ] && exit 0',
						"shift; shift; shift",
						'printf "neo-sudo:" >&2; read -r pw',
						`printf 'password-read %s\\n' "$pw" >> ${log}`,
						'exec "$@"',
					].join("\n"),
				);
			} else {
				// A package manager: logs what it was asked and, when it installs, drops a tmux next to itself.
				fake(
					tool,
					[
						`printf '${tool} %s\\n' "$*" >> ${log}`,
						`case "$*" in *tmux*) ${over.pmExit ? `exit ${over.pmExit}` : `printf '#!/bin/sh\\n' > ${bin}/tmux; chmod 755 ${bin}/tmux`} ;; esac`,
					].join("\n"),
				);
			}
		}
		return {
			bin,
			log: () => readFileSync(log, "utf8"),
			run: (input = "pw\n") => {
				const done = spawnSync(
					"/bin/sh",
					["-c", INSTALL_TMUX_SCRIPT, "neo-tmux"],
					{ encoding: "utf8", input, env: { PATH: bin } },
				);
				// A script that never reads its input (tmux is there already) can end before the test has written the
				// password: that is an EPIPE of the test's own write, not a failure of the script. Anything else is one.
				const error = done.error as NodeJS.ErrnoException | undefined;
				if (error && error.code !== "EPIPE") throw error;
				if (done.status !== 0)
					throw new Error(
						`the script ended with ${done.status}: ${done.stderr}`,
					);
				return done.stdout;
			},
		};
	}

	test.each([
		["apt-get", "apt-get update && apt-get install -y tmux"],
		["dnf", "dnf install -y tmux"],
		["apk", "apk update && apk add tmux"],
		["pacman", "pacman -S --noconfirm --needed tmux"],
		["zypper", "zypper --non-interactive install tmux"],
	])("%s is detected and runs one fixed command under sudo", (pm, command) => {
		const m = machine(["sudo", pm]);
		const out = m.run();
		expect(out).toContain("neo-tmux:ok");
		const log = m.log();
		expect(log).toContain("sudo -S -p neo-sudo: sh -c ");
		expect(log).toContain(command.split(" && ").at(-1) ?? "");
		expect(log).toContain(`${pm} `);
		// The password reached sudo's stdin and nothing else.
		expect(log).toContain("password-read pw");
	});

	test("apt-get runs noninteractive, as one root command text", () => {
		const m = machine(["sudo", "apt-get"]);
		m.run();
		expect(m.log()).toContain(
			"sudo -S -p neo-sudo: sh -c export DEBIAN_FRONTEND=noninteractive; apt-get update && apt-get install -y tmux",
		);
		expect(m.log()).toContain("apt-get install -y tmux");
	});

	test("tmux that is there already: no sudo, no package manager", () => {
		const m = machine(["sudo", "apt-get"]);
		writeFileSync(join(m.bin, "tmux"), "#!/bin/sh\n");
		chmodSync(join(m.bin, "tmux"), 0o755);
		expect(m.run()).toContain("neo-tmux:present");
		expect(m.log()).toBe("");
	});

	test("root needs no sudo", () => {
		const m = machine(["apt-get"], { uid: "0" });
		expect(m.run()).toContain("neo-tmux:ok");
		expect(m.log()).not.toContain("sudo");
		expect(m.log()).toContain("apt-get install -y tmux");
	});

	test("no sudo for a user, and no package manager at all, are reported without running anything", () => {
		const nosudo = machine(["apt-get"]);
		expect(nosudo.run()).toContain("neo-tmux:nosudo");
		expect(existsSync(join(nosudo.bin, "tmux"))).toBe(false);
		rmSync(join(base, "bin"), { recursive: true, force: true });
		const nopm = machine(["sudo"]);
		expect(nopm.run()).toContain("neo-tmux:nopm");
		expect(nopm.log()).toBe("");
	});

	test("a failing package manager is reported with its exit status and tmux stays missing", () => {
		const m = machine(["sudo", "apt-get"], { pmExit: 3 });
		expect(m.run()).toContain("neo-tmux:fail=3");
	});
});
