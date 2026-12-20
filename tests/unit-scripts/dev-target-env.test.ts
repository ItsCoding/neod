import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

// install/dev-target: the login user comes from NEO_DEV_TARGET_USER (default `user`), a git-ignored local.env may set it,
// and up.sh hands it to the image build and to the container checks. up.sh runs here for real against a stub `docker`.
const src = join(import.meta.dirname, "..", "..", "install", "dev-target");
const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function copy(files: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "neo-dev-target-"));
	dirs.push(dir);
	for (const f of files) copyFileSync(join(src, f), join(dir, f));
	return dir;
}

// A PATH-free environment: the stub docker and the system tools only, no NEO_DEV_TARGET_* from the developer's shell.
function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
	return { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: tmpdir(), ...extra };
}

function envOf(dir: string, extra: Record<string, string> = {}) {
	const r = spawnSync(
		"/bin/bash",
		[
			"-c",
			`. '${join(dir, "env.sh")}'; echo "$NEO_DEV_TARGET_USER|$NEO_DEV_TARGET_NAME|$NEO_DEV_TARGET_SSH_PORT"`,
		],
		{ env: cleanEnv(extra), encoding: "utf8" },
	);
	return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

describe("install/dev-target/env.sh", () => {
	test("defaults: user `user`, neo-dev-target, port 2222", () => {
		expect(envOf(copy(["env.sh"]))).toMatchObject({
			status: 0,
			out: "user|neo-dev-target|2222",
		});
	});

	test("local.env is sourced when present", () => {
		const dir = copy(["env.sh"]);
		writeFileSync(
			join(dir, "local.env"),
			"NEO_DEV_TARGET_USER=jane\nNEO_DEV_TARGET_SSH_PORT=2299\n",
		);
		expect(envOf(dir)).toMatchObject({
			status: 0,
			out: "jane|neo-dev-target|2299",
		});
	});

	test("a variable set in the environment wins over local.env", () => {
		const dir = copy(["env.sh"]);
		writeFileSync(join(dir, "local.env"), "NEO_DEV_TARGET_USER=jane\n");
		expect(envOf(dir, { NEO_DEV_TARGET_USER: "kim" }).out).toBe(
			"kim|neo-dev-target|2222",
		);
	});

	test.each([
		"neo",
		"root",
		"Jane",
		"1abc",
		"a b",
		"a.b",
		"a/b",
		"x".repeat(33),
	])("refuses the login user %j", (user) => {
		const r = envOf(copy(["env.sh"]), { NEO_DEV_TARGET_USER: user });
		expect(r.status).toBe(2);
		expect(r.err).toContain("NEO_DEV_TARGET_USER");
	});

	test.each(["user", "jane", "_svc", "dev-1", "a_b"])(
		"accepts the login user %j",
		(user) => {
			expect(
				envOf(copy(["env.sh"]), { NEO_DEV_TARGET_USER: user }).status,
			).toBe(0);
		},
	);
});

describe("install/dev-target/up.sh", () => {
	// Stub docker: logs every call; `inspect` says nothing (no container), `exec` answers like a booted systemd.
	function stubbed(): {
		dir: string;
		log: string;
		env: Record<string, string>;
	} {
		const dir = copy(["up.sh", "env.sh", "preflight.sh", "Dockerfile"]);
		const bin = join(dir, "bin");
		const log = join(dir, "docker.log");
		mkdirSync(bin);
		mkdirSync(join(dir, ".state"));
		writeFileSync(
			join(dir, ".state", "id_ed25519.pub"),
			"ssh-ed25519 AAAA test\n",
		);
		const docker = join(bin, "docker");
		writeFileSync(
			docker,
			[
				"#!/bin/sh",
				'echo "$*" >> "$STUB_LOG"',
				'case "$1" in',
				"  exec) echo running ;;",
				"  container) echo true ;;",
				"esac",
				"exit 0",
				"",
			].join("\n"),
		);
		chmodSync(docker, 0o755);
		writeFileSync(log, "");
		return {
			dir,
			log,
			env: cleanEnv({
				PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
				STUB_LOG: log,
				NEO_PREFLIGHT_FAKE_AVAIL_KB: String(100 * 1024 * 1024),
			}),
		};
	}

	test("builds the image with the default login user and tells how to ssh in", () => {
		const s = stubbed();
		const r = spawnSync("/bin/bash", [join(s.dir, "up.sh")], {
			env: s.env,
			encoding: "utf8",
		});
		expect(r.status, r.stderr).toBe(0);
		const calls = readFileSync(s.log, "utf8");
		expect(calls).toContain("--build-arg LOGIN_USER=user");
		expect(calls).toContain("/home/user/.ssh/authorized_keys");
		expect(r.stdout).toMatch(/-p 2222 user@127\.0\.0\.1/);
	});

	test("NEO_DEV_TARGET_USER and local.env change the build argument and the ssh hint", () => {
		const s = stubbed();
		const viaEnv = spawnSync("/bin/bash", [join(s.dir, "up.sh")], {
			env: { ...s.env, NEO_DEV_TARGET_USER: "kim" },
			encoding: "utf8",
		});
		expect(viaEnv.status, viaEnv.stderr).toBe(0);
		expect(readFileSync(s.log, "utf8")).toContain("--build-arg LOGIN_USER=kim");
		expect(viaEnv.stdout).toContain("kim@127.0.0.1");

		writeFileSync(join(s.dir, "local.env"), "NEO_DEV_TARGET_USER=jane\n");
		const viaFile = spawnSync("/bin/bash", [join(s.dir, "up.sh")], {
			env: s.env,
			encoding: "utf8",
		});
		expect(viaFile.status, viaFile.stderr).toBe(0);
		expect(viaFile.stdout).toContain("jane@127.0.0.1");
	});

	test("refuses the service account name before it calls docker", () => {
		const s = stubbed();
		const r = spawnSync("/bin/bash", [join(s.dir, "up.sh")], {
			env: { ...s.env, NEO_DEV_TARGET_USER: "neo" },
			encoding: "utf8",
		});
		expect(r.status).toBe(2);
		expect(readFileSync(s.log, "utf8")).toBe("");
	});
});

describe("install/dev-target/Dockerfile", () => {
	const file = readFileSync(join(src, "Dockerfile"), "utf8");

	test("the login user is an ARG that defaults to `user`, not `neo`", () => {
		expect(file).toMatch(/^ARG LOGIN_USER=user$/m);
		expect(file).not.toMatch(/useradd[^\n]*\bneo\b/);
	});

	test("every use of the user goes through the ARG", () => {
		expect(file).toMatch(/\/home\/\$\{LOGIN_USER\}\/\.ssh\/authorized_keys/);
		expect(file).toMatch(/--chown=\$\{LOGIN_USER\}:\$\{LOGIN_USER\}/);
	});
});
