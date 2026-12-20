import { parseGitUrl } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	gitArgv,
	gitConfigArgs,
	gitEnv,
	gitFailure,
	hostKeyAlias,
	isCommitId,
	sshCommand,
} from "./git.js";

const ssh = parseGitUrl("git@git.example.com:me/app.git");
const https = parseGitUrl("https://github.com/me/app");
const pin = { ip: "203.0.113.9", port: 22 };
const SHA = "a".repeat(40);

describe("gitEnv", () => {
	test("is an allow-list with the D15 switches and nothing from process.env", () => {
		process.env.NEO_SECRET_KEY = "/var/lib/neo/secret.key";
		process.env.SSH_AUTH_SOCK = "/tmp/agent";
		const env = gitEnv();
		expect(Object.keys(env).sort()).toEqual(
			[
				"GIT_ALLOW_PROTOCOL",
				"GIT_CONFIG_GLOBAL",
				"GIT_CONFIG_NOSYSTEM",
				"GIT_LFS_SKIP_SMUDGE",
				"GIT_NO_REPLACE_OBJECTS",
				"GIT_TERMINAL_PROMPT",
				"HOME",
				"LANG",
				"PATH",
			].sort(),
		);
		expect(env).toMatchObject({
			GIT_ALLOW_PROTOCOL: "https:ssh",
			GIT_TERMINAL_PROMPT: "0",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			HOME: "/var/lib/neo",
		});
		expect(JSON.stringify(env)).not.toContain("agent");
	});

	test("per-call keys may not be NEO_ keys or shadow the fixed ones", () => {
		expect(() => gitEnv({ NEO_DB: "x" })).toThrow();
		expect(() => gitEnv({ HOME: "/root" })).toThrow();
		expect(() => gitEnv({ GIT_ALLOW_PROTOCOL: "file" })).toThrow();
		expect(() => gitEnv({ "BAD KEY": "x" })).toThrow();
		expect(gitEnv({ GIT_SSH_COMMAND: "ssh" }).GIT_SSH_COMMAND).toBe("ssh");
	});
});

describe("gitArgv", () => {
	test("every call carries the safety options, and https the pin", () => {
		const cfg = gitConfigArgs(https, { ip: "140.82.121.3", port: 443 });
		expect(cfg).toContain("protocol.file.allow=never");
		expect(cfg).toContain("core.hooksPath=/dev/null");
		expect(cfg).toContain("http.followRedirects=false");
		expect(cfg).toContain("submodule.recurse=false");
		expect(cfg).toContain("http.curloptResolve=github.com:443:140.82.121.3");
		expect(gitConfigArgs(ssh, pin).join(" ")).not.toContain("curloptResolve");
	});

	test("ls-remote puts -- before the URL, and the ref only inside refs/ patterns", () => {
		const argv = gitArgv("ls-remote", { url: ssh, pin, ref: "main" });
		const dash = argv.indexOf("--");
		expect(argv[dash + 1]).toBe("ssh://git@git.example.com/me/app.git");
		expect(argv.slice(dash + 2)).toEqual([
			"refs/heads/main",
			"refs/tags/main",
			"refs/tags/main^{}",
		]);
	});

	test("G1-6b: every call also turns off fsmonitor and ext::, and the environment refuses replace objects and lfs smudging", () => {
		const cfg = gitConfigArgs(ssh, pin);
		expect(cfg).toContain("core.fsmonitor=false");
		expect(cfg).toContain("protocol.ext.allow=never");
		expect(gitEnv()).toMatchObject({
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_NO_REPLACE_OBJECTS: "1",
			GIT_LFS_SKIP_SMUDGE: "1",
		});
		const f = gitArgv("fetch", { url: ssh, pin, fetchRef: "refs/heads/main" });
		expect(f).toContain("--no-recurse-submodules");
	});

	test("fetch of a ref or of a commit; checkout needs a full commit id", () => {
		const f = gitArgv("fetch", { url: ssh, pin, fetchRef: "refs/heads/main" });
		expect(f.at(-1)).toBe("+refs/heads/main:refs/neo/target");
		expect(f.at(-2)).toBe("ssh://git@git.example.com/me/app.git");
		const c = gitArgv("fetch", { url: ssh, pin, fetchRef: SHA });
		expect(c.at(-1)).toBe(SHA);
		const co = gitArgv("checkout", { url: ssh, pin, commit: SHA });
		expect(co.slice(co.indexOf("checkout"))).toEqual([
			"checkout",
			"--force",
			"--detach",
			SHA,
			"--",
		]);
		expect(() =>
			gitArgv("checkout", { url: ssh, pin, commit: "main" }),
		).toThrow();
		expect(() =>
			gitArgv("checkout", { url: ssh, pin, commit: "--upload-pack=x" }),
		).toThrow();
	});

	test("a value that looks like an option or has whitespace is refused here too", () => {
		for (const ref of ["-x", "--upload-pack=touch /tmp/x", "a b", "a\0b"])
			expect(() => gitArgv("ls-remote", { url: ssh, pin, ref })).toThrow();
		expect(() =>
			gitArgv("fetch", { url: ssh, pin, fetchRef: "--exec=x" }),
		).toThrow();
	});
});

describe("sshCommand", () => {
	const command = sshCommand({
		keyFile: "/tmp/neo-key-abc/id",
		knownHostsFile: "/tmp/neo-git-abc/known_hosts",
		host: "git.example.com",
		port: 2222,
		ip: "203.0.113.9",
	});

	test("pins the address, checks the key of the name, ignores every config and agent", () => {
		expect(command).toContain("'-F' '/dev/null'");
		expect(command).toContain("'StrictHostKeyChecking=yes'");
		expect(command).toContain("'IdentitiesOnly=yes'");
		expect(command).toContain("'BatchMode=yes'");
		expect(command).toContain("'HostName=203.0.113.9'");
		expect(command).toContain("'HostKeyAlias=[git.example.com]:2222'");
		expect(command).toContain(
			"'UserKnownHostsFile=/tmp/neo-git-abc/known_hosts'",
		);
		expect(command).toContain("'GlobalKnownHostsFile=/dev/null'");
		expect(command).toContain("'ForwardAgent=no'");
		expect(command).toContain("'-i' '/tmp/neo-key-abc/id'");
	});

	test("every word is single-quoted, so no value can start another command", () => {
		const hostile = sshCommand({
			keyFile: "/tmp/a b/$(id)/id",
			knownHostsFile: "/tmp/k'; touch /tmp/x; '",
			host: "h",
			port: 22,
			ip: "203.0.113.9",
		});
		expect(hostile).toContain("'-i' '/tmp/a b/$(id)/id'");
		expect(hostile).toContain(
			"'UserKnownHostsFile=/tmp/k'\\''; touch /tmp/x; '\\'''",
		);
	});

	test("without a key ssh offers none", () => {
		const none = sshCommand({
			keyFile: null,
			knownHostsFile: "/k",
			host: "h",
			port: 22,
			ip: "203.0.113.9",
		});
		expect(none).toContain("'IdentityFile=none'");
		expect(none).not.toContain("'-i'");
	});

	test("the alias is the bare host on port 22", () => {
		expect(hostKeyAlias("h.example", 22)).toBe("h.example");
		expect(hostKeyAlias("h.example", 2222)).toBe("[h.example]:2222");
	});
});

describe("gitFailure", () => {
	test("names the cause in words and never the key file", () => {
		expect(gitFailure("git@h: Permission denied (publickey).")).toMatch(
			/deploy key/,
		);
		expect(
			gitFailure(
				"@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.",
			),
		).toMatch(/changed/);
		expect(gitFailure("Host key verification failed.")).toMatch(
			/not trusted yet/,
		);
		expect(
			gitFailure(
				"fatal: could not read Username for 'https://github.com': terminal prompts disabled",
			),
		).toMatch(/private|login/);
		expect(
			gitFailure("Warning: Identity file /tmp/neo-key-Ab12/id not accessible"),
		).not.toContain("/tmp/neo-key-Ab12");
	});

	test("commit ids are recognised exactly", () => {
		expect(isCommitId(SHA)).toBe(true);
		expect(isCommitId("a".repeat(64))).toBe(true);
		expect(isCommitId("a".repeat(39))).toBe(false);
		expect(isCommitId("main")).toBe(false);
		expect(isCommitId(`${SHA}\n`)).toBe(false);
	});
});
