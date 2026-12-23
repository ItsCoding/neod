import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	makeServerSshFiles,
	probeServerHostKey,
	type ServerEndpoint,
	type ServerHop,
} from "./server-ssh.js";

// The generated config read by a real `ssh -G` (it prints the effective configuration and never connects): every option name must be
// one this OpenSSH knows, every value one it takes, and the strict settings must be what ssh ends up with.

const hasSsh = spawnSync("ssh", ["-V"]).error === undefined;
const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const KEY =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nplanted-secret\n-----END OPENSSH PRIVATE KEY-----\n";

const hop = (over: Partial<ServerHop> = {}): ServerHop => ({
	address: "192.168.1.50",
	port: 2200,
	user: "user",
	signIn: { kind: "key", privateKey: KEY },
	hostKey: HOST_KEY,
	...over,
});

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-server-config-test-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** `ssh -G` of an alias: `name value` lines, names lower case. */
function effective(configFile: string, alias: string): Map<string, string[]> {
	const out = execFileSync("ssh", ["-G", "-F", configFile, alias], {
		encoding: "utf8",
	});
	const found = new Map<string, string[]>();
	for (const line of out.split("\n")) {
		const space = line.indexOf(" ");
		if (space < 0) continue;
		const name = line.slice(0, space);
		found.set(name, [...(found.get(name) ?? []), line.slice(space + 1)]);
	}
	return found;
}

describe.skipIf(!hasSsh)("the generated config, read by ssh -G", () => {
	test("a direct server", async () => {
		const files = await makeServerSshFiles(hop(), base);
		try {
			const config = effective(files.configFile, "neo-dest");
			const dir = join(files.configFile, "..");
			expect(config.get("hostname")).toEqual(["192.168.1.50"]);
			expect(config.get("port")).toEqual(["2200"]);
			expect(config.get("user")).toEqual(["user"]);
			expect(config.get("identityfile")).toEqual([join(dir, "key")]);
			expect(config.get("userknownhostsfile")).toEqual([
				join(dir, "known_hosts"),
			]);
			expect(config.get("stricthostkeychecking")).toEqual(["true"]);
			expect(config.get("hostkeyalgorithms")).toEqual(["ssh-ed25519"]);
			expect(config.get("batchmode")).toEqual(["yes"]);
			expect(config.get("identitiesonly")).toEqual(["yes"]);
			expect(config.get("identityagent")).toEqual(["none"]);
			expect(config.get("forwardagent")).toEqual(["no"]);
			expect(config.get("forwardx11")).toEqual(["no"]);
			expect(config.get("clearallforwardings")).toEqual(["yes"]);
			expect(config.get("permitlocalcommand")).toEqual(["no"]);
			expect(config.get("escapechar")).toEqual(["none"]);
			expect(config.get("passwordauthentication")).toEqual(["no"]);
			expect(config.get("kbdinteractiveauthentication")).toEqual(["no"]);
			expect(config.get("pubkeyauthentication")).toEqual(["true"]);
			expect(config.get("preferredauthentications")).toEqual(["publickey"]);
			expect(config.get("controlmaster")).toEqual(["false"]);
			expect(config.get("connecttimeout")).toEqual(["10"]);
			expect(config.has("proxyjump")).toBe(false);
			expect(config.has("proxycommand")).toBe(false);
			expect(config.has("localcommand")).toBe(false);
			expect(config.has("remotecommand")).toBe(false);
			expect(config.has("sendenv")).toBe(false);
		} finally {
			await files.dispose();
		}
	});

	test("a jumped server: the jump host reads its own strict block", async () => {
		const ep: ServerEndpoint = {
			...hop({ port: 22 }),
			jump: hop({
				address: "bastion.example.com",
				port: 2222,
				user: "jumper",
			}),
		};
		const files = await makeServerSshFiles(ep, base);
		try {
			const dest = effective(files.configFile, "neo-dest");
			const own = join(files.configFile, "..");
			expect(dest.get("proxycommand")).toEqual([
				`ssh -E ${join(own, "jump.log")} -F ${files.configFile} -W '[%h]:%p' neo-jump`,
			]);
			expect(dest.has("proxyjump")).toBe(false);
			const jump = effective(files.configFile, "neo-jump");
			const dir = join(files.configFile, "..");
			expect(jump.get("hostname")).toEqual(["bastion.example.com"]);
			expect(jump.get("port")).toEqual(["2222"]);
			expect(jump.get("user")).toEqual(["jumper"]);
			expect(jump.get("identityfile")).toEqual([join(dir, "jump.key")]);
			expect(jump.get("userknownhostsfile")).toEqual([
				join(dir, "jump.known_hosts"),
			]);
			expect(jump.get("stricthostkeychecking")).toEqual(["true"]);
			expect(jump.get("clearallforwardings")).toEqual(["yes"]);
			expect(jump.has("proxyjump")).toBe(false);
		} finally {
			await files.dispose();
		}
	});

	test("password blocks are what ssh ends up with, on each hop", async () => {
		const password = {
			signIn: {
				kind: "password" as const,
				password: () => "pw",
				gate: "srv-1/1",
			},
		};
		const ep: ServerEndpoint = {
			...hop({ port: 22, ...password }),
			jump: hop({ address: "bastion.example.com", ...password }),
		};
		// a unix socket path is short: not in the (long) temp folder of a Mac
		const short = mkdtempSync("/tmp/neo-cfg-");
		const files = await makeServerSshFiles(ep, short);
		try {
			for (const alias of ["neo-dest", "neo-jump"]) {
				const config = effective(files.configFile, alias);
				expect(config.get("batchmode")).toEqual(["no"]);
				expect(config.get("pubkeyauthentication")).toEqual(["false"]);
				expect(config.get("passwordauthentication")).toEqual(["yes"]);
				expect(config.get("kbdinteractiveauthentication")).toEqual(["yes"]);
				expect(config.get("preferredauthentications")).toEqual([
					"password,keyboard-interactive",
				]);
				expect(config.get("numberofpasswordprompts")).toEqual(["1"]);
				expect(config.get("identityfile")).toEqual(["none"]);
				expect(config.get("stricthostkeychecking")).toEqual(["true"]);
				// the mark: ssh takes the line as it is written, the redirections included
				const mark = join(
					files.configFile,
					"..",
					alias === "neo-dest" ? "dest.in" : "jump.in",
				);
				expect(config.get("permitlocalcommand")).toEqual(["yes"]);
				expect(config.get("localcommand")).toEqual([`: 2>/dev/null >${mark}`]);
			}
		} finally {
			await files.dispose();
			rmSync(short, { recursive: true, force: true });
		}
	});

	test("the first contact and the password setup read as designed", async () => {
		let probeConfig = "";
		await probeServerHostKey(
			{ address: "192.168.1.50", port: 22, user: "user" },
			{
				baseDir: base,
				async exec(_file, args) {
					probeConfig = args[args.indexOf("-F") + 1] ?? "";
					const config = effective(probeConfig, "neo-dest");
					// kept for the assertions below, read before the folder goes
					expect(config.get("stricthostkeychecking")).toEqual(["accept-new"]);
					expect(config.get("pubkeyauthentication")).toEqual(["false"]);
					expect(config.get("passwordauthentication")).toEqual(["no"]);
					expect(config.get("kbdinteractiveauthentication")).toEqual(["no"]);
					expect(config.get("batchmode")).toEqual(["yes"]);
					expect((config.get("identityfile") ?? []).join()).not.toContain(
						"neo-srv-",
					);
					expect(readFileSync(probeConfig, "utf8")).not.toContain("planted");
					return { code: 255, stdout: "", stderr: "" };
				},
			},
		);
		expect(probeConfig).not.toBe("");
	});
});
