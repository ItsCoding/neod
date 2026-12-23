import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	probeServerHostKey,
	type ServerExecResult,
	type ServerHop,
} from "./server-ssh.js";

// The first contact with a server (design D6): what the one line ssh recorded and the refusal of the login are turned into.

const ED25519 =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const ED25519_FINGERPRINT = "SHA256:";
const ECDSA_LINE = (() => {
	const part = (data: Buffer) => {
		const head = Buffer.alloc(4);
		head.writeUInt32BE(data.length);
		return Buffer.concat([head, data]);
	};
	const blob = Buffer.concat([
		part(Buffer.from("ecdsa-sha2-nistp256")),
		part(Buffer.from("nistp256")),
		part(Buffer.alloc(65, 4)),
	]);
	return `ecdsa-sha2-nistp256 ${blob.toString("base64")}`;
})();

const JUMP: ServerHop = {
	address: "bastion.example.com",
	port: 22,
	user: "jumper",
	signIn: {
		kind: "key",
		privateKey:
			"-----BEGIN OPENSSH PRIVATE KEY-----\nplanted-jump-secret\n-----END OPENSSH PRIVATE KEY-----\n",
	},
	hostKey: ED25519,
};
const TARGET = { address: "192.168.1.50", port: 22, user: "user" };

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-probe-test-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

interface Call {
	file: string;
	args: string[];
	config: string;
	knownHosts: string;
	files: string[];
}

/** An ssh that records the config it was given, writes the lines `recorded` into the known_hosts file of the config, and answers. */
function fakeExec(
	{ jumpSaid, ...answer }: Partial<ServerExecResult> & { jumpSaid?: string },
	recorded: string[] = [],
	calls: Call[] = [],
) {
	return {
		calls,
		deps: {
			baseDir: base,
			async exec(file: string, args: string[]): Promise<ServerExecResult> {
				const configFile = args[args.indexOf("-F") + 1] ?? "";
				const dir = join(configFile, "..");
				const knownHosts = join(dir, "known_hosts");
				for (const line of recorded)
					appendFileSync(knownHosts, `${TARGET.address} ${line}\n`);
				if (jumpSaid) appendFileSync(join(dir, "jump.log"), jumpSaid);
				calls.push({
					file,
					args,
					config: readFileSync(configFile, "utf8"),
					knownHosts: readFileSync(knownHosts, "utf8"),
					files: readdirSync(dir).sort(),
				});
				return { code: 255, stdout: "", stderr: "", ...answer };
			},
		},
	};
}

describe("probeServerHostKey", () => {
	test("reads the one recorded key and the methods of the refusal", async () => {
		const { deps, calls } = fakeExec(
			{ stderr: "user@192.168.1.50: Permission denied (publickey,password)." },
			[ED25519],
		);
		const probe = await probeServerHostKey(TARGET, deps);
		expect(probe.error).toBeNull();
		expect(probe.hostKey?.type).toBe("ssh-ed25519");
		expect(probe.hostKey?.key).toBe(ED25519);
		expect(probe.hostKey?.fingerprint.startsWith(ED25519_FINGERPRINT)).toBe(
			true,
		);
		expect(probe.authMethods).toEqual(["publickey", "password"]);
		// ssh is run with the generated config only, for the alias, with no key anywhere
		expect(calls).toHaveLength(1);
		expect(calls[0]?.file).toBe("ssh");
		expect(calls[0]?.args).toEqual([
			"-F",
			expect.stringMatching(/neo-srv-[^/]+\/config$/),
			"-T",
			"--",
			"neo-dest",
			"true",
		]);
		expect(calls[0]?.files).toEqual(["config", "known_hosts"]);
		expect(calls[0]?.knownHosts).toContain(ED25519);
	});

	test("other key types are read the same way", async () => {
		const { deps } = fakeExec({ stderr: "Permission denied (publickey)." }, [
			ECDSA_LINE,
		]);
		const probe = await probeServerHostKey(TARGET, deps);
		expect(probe.hostKey?.type).toBe("ecdsa-sha2-nistp256");
		expect(probe.authMethods).toEqual(["publickey"]);
	});

	test("the config trusts on first use, offers no login at all and holds no secret", async () => {
		const { deps, calls } = fakeExec(
			{
				stderr: "Permission denied (publickey).",
			},
			[ED25519],
		);
		await probeServerHostKey({ ...TARGET, port: 2200 }, deps);
		const config = calls[0]?.config ?? "";
		for (const line of [
			"StrictHostKeyChecking accept-new",
			"PubkeyAuthentication no",
			"PasswordAuthentication no",
			"KbdInteractiveAuthentication no",
			"GSSAPIAuthentication no",
			"HostbasedAuthentication no",
			"BatchMode yes",
			"ClearAllForwardings yes",
			"ProxyJump none",
			"Port 2200",
		])
			expect(config).toContain(`  ${line}\n`);
		expect(config).not.toMatch(/^\s*IdentityFile\b/m);
		expect(config).not.toContain("PRIVATE KEY");
		// its own, empty known_hosts: nothing the owner trusted before is looked at
		expect(config).toMatch(/UserKnownHostsFile \S+\/known_hosts\n/);
		expect(config).not.toContain("HostKeyAlgorithms");
	});

	test("a jump host is strict: its pinned key is the only one it accepts, and its key file is the only secret", async () => {
		const { deps, calls } = fakeExec(
			{
				stderr: "Permission denied (publickey).",
			},
			[ED25519],
		);
		await probeServerHostKey({ ...TARGET, jump: JUMP }, deps);
		const config = calls[0]?.config ?? "";
		const jumpBlock = config.slice(0, config.indexOf("Host neo-dest"));
		const destBlock = config.slice(config.indexOf("Host neo-dest"));
		expect(jumpBlock).toContain("  StrictHostKeyChecking yes\n");
		expect(jumpBlock).toContain("  PubkeyAuthentication yes\n");
		expect(jumpBlock).toContain("  ProxyJump none\n");
		expect(destBlock).toContain("  StrictHostKeyChecking accept-new\n");
		expect(destBlock).toMatch(
			/ {2}ProxyCommand ssh -E (\S+)\/jump\.log -F \1\/config -W '\[%h\]:%p' neo-jump\n/,
		);
		expect(config).not.toContain("planted-jump-secret");
		expect(calls[0]?.files).toEqual([
			"config",
			"jump.key",
			"jump.known_hosts",
			"jump.log",
			"known_hosts",
		]);
	});

	test("no line written: no key, and the failure is told", async () => {
		const { deps } = fakeExec({
			stderr: "ssh: connect to host 192.168.1.50 port 22: Connection timed out",
		});
		const probe = await probeServerHostKey(TARGET, deps);
		expect(probe.hostKey).toBeNull();
		expect(probe.error?.kind).toBe("unreachable");
		expect(probe.authMethods).toEqual([]);
	});

	test("two lines are an answer neod does not accept", async () => {
		const { deps } = fakeExec({ stderr: "Permission denied (publickey)." }, [
			ED25519,
			ECDSA_LINE,
		]);
		const probe = await probeServerHostKey(TARGET, deps);
		expect(probe.hostKey).toBeNull();
		expect(probe.error?.message).toBe("an answer neod does not accept");
	});

	test("a line that is not a key is not accepted either", async () => {
		const { deps } = fakeExec({ stderr: "Permission denied (publickey)." }, [
			"ssh-ed25519 notbase64!!",
		]);
		const probe = await probeServerHostKey(TARGET, deps);
		expect(probe.hostKey).toBeNull();
		expect(probe.error?.message).toBe("an answer neod does not accept");
	});

	test("a key and then another failure is told with the key", async () => {
		const { deps } = fakeExec(
			{
				stderr: "kex_exchange_identification: Connection closed by remote host",
			},
			[ED25519],
		);
		const probe = await probeServerHostKey(TARGET, deps);
		expect(probe.hostKey?.key).toBe(ED25519);
		expect(probe.error?.kind).toBe("unreachable");
	});

	test("a jump host that cannot be reached is told as the jump host's", async () => {
		const { deps } = fakeExec({
			stderr: "Connection closed by UNKNOWN port 65535",
			jumpSaid:
				"ssh: connect to host bastion.example.com port 22: Connection refused\r\n",
		});
		const probe = await probeServerHostKey({ ...TARGET, jump: JUMP }, deps);
		expect(probe.hostKey).toBeNull();
		expect(probe.error?.hop).toBe("jump");
	});

	test("a refusal of the jump host does not say which logins the server takes", async () => {
		const { deps } = fakeExec({
			stderr: "Connection closed by UNKNOWN port 65535",
			jumpSaid:
				"jumper@bastion.example.com: Permission denied (publickey,password).\r\n",
		});
		const probe = await probeServerHostKey({ ...TARGET, jump: JUMP }, deps);
		expect(probe.hostKey).toBeNull();
		expect(probe.error?.hop).toBe("jump");
		expect(probe.authMethods).toEqual([]);
	});

	test("values ssh must not be given are refused before anything runs", async () => {
		const { deps, calls } = fakeExec({});
		for (const bad of [
			{ ...TARGET, address: "-oProxyCommand=touch" },
			{ ...TARGET, user: "a b" },
			{ ...TARGET, port: 0 },
			{ ...TARGET, jump: { ...JUMP, address: "x y" } },
		])
			await expect(probeServerHostKey(bad, deps)).rejects.toThrow(
				"The server has settings ssh cannot use",
			);
		expect(calls).toHaveLength(0);
		expect(readdirSync(base)).toEqual([]);
	});

	test("the folder with the jump key is gone afterwards, also after a failure", async () => {
		let dir = "";
		const probe = probeServerHostKey(
			{ ...TARGET, jump: JUMP },
			{
				baseDir: base,
				async exec(_file, args) {
					dir = join(args[args.indexOf("-F") + 1] ?? "", "..");
					expect(existsSync(join(dir, "jump.key"))).toBe(true);
					throw new Error("the exec seam failed");
				},
			},
		);
		await expect(probe).rejects.toThrow("the exec seam failed");
		expect(dir).not.toBe("");
		expect(existsSync(dir)).toBe(false);
	});
});
