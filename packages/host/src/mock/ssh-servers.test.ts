import { afterEach, describe, expect, test } from "vitest";
import type { TerminalDriver, TerminalTargetResolver } from "../ports.js";
import type {
	ServerAuthReport,
	ServerEndpoint,
	ServerHop,
	ServerSignIn,
} from "../remote/server-ssh.js";
import { SftpClient } from "../sftp/client.js";
import { createMockSshServers, MOCK_SERVER_PASSWORD } from "./ssh-servers.js";
import { createMockTerminal } from "./terminal.js";

// The table of design section 5.

const servers = createMockSshServers({ timeoutMs: 1 });
const key: ServerSignIn = { kind: "key", privateKey: "not used" };
const saved = (password: string): ServerSignIn => ({
	kind: "password",
	password: () => password,
	gate: "t",
});

async function hop(
	address: string,
	signIn: ServerSignIn = key,
	jump?: ServerHop,
): Promise<ServerHop> {
	const probe = await servers.probe({
		address,
		port: 22,
		user: "user",
		...(jump ? { jump } : {}),
	});
	if (!probe.hostKey) throw probe.error;
	return {
		address,
		port: 22,
		user: "user",
		hostKey: probe.hostKey.key,
		signIn,
	};
}

const reasonOf = async (endpoint: ServerEndpoint) => {
	const told: ServerAuthReport[] = [];
	await servers.test(endpoint, (r) => told.push(r)).catch(() => {});
	return told.map((r) => (r.result === "ok" ? "ok" : r.reason));
};

describe("the pretend servers of the mock host", () => {
	test("web-02 takes keys and its password; db-01 has no tmux", async () => {
		const web = await hop("192.168.1.50");
		expect(await servers.test(web)).toMatchObject({ tmux: true, sftp: true });
		expect(
			await reasonOf({ ...web, signIn: saved(MOCK_SERVER_PASSWORD) }),
		).toEqual(["ok"]);
		expect(await reasonOf({ ...web, signIn: saved("nope") })).toEqual([
			"password",
		]);
		expect(await servers.test(await hop("192.168.1.51"))).toMatchObject({
			tmux: false,
		});
	});

	test("the one that changes its host key does so after the first login", async () => {
		const first = await hop("192.168.1.52");
		await servers.test(first);
		await expect(servers.test(first)).rejects.toMatchObject({
			kind: "host-key-changed",
		});
		const second = await hop("192.168.1.52");
		expect(second.hostKey).not.toBe(first.hostKey);
		await servers.test(second);
	});

	test("password only, one-time code, keyboard-interactive and expired", async () => {
		await expect(servers.test(await hop("192.168.1.53"))).rejects.toMatchObject(
			{ kind: "auth", message: "Permission denied (password)." },
		);
		for (const [address, reason] of [
			["192.168.1.53", "ok"],
			["192.168.1.54", "otp"],
			["192.168.1.55", "ok"],
			["192.168.1.56", "change"],
		] as const)
			expect(
				await reasonOf(await hop(address, saved(MOCK_SERVER_PASSWORD))),
			).toEqual([reason]);
	});

	test("one that never answers, and 10.0.0.x only through the bastion", async () => {
		for (const address of ["192.168.1.99", "10.0.0.5", "192.168.1.200"])
			await expect(hop(address)).rejects.toMatchObject({ kind: "unreachable" });
		const bastion = await hop(
			"bastion.example.com",
			saved("mock-jump-password"),
		);
		const behind = await hop("10.0.0.5", key, bastion);
		await servers.test({ ...behind, jump: bastion });
		const wrong = { ...bastion, signIn: saved("nope") };
		const told: ServerAuthReport[] = [];
		await servers
			.test({ ...behind, jump: wrong }, (r) => told.push(r))
			.catch(() => {});
		expect(told).toEqual([
			{ hop: "jump", result: "refused", reason: "password" },
		]);
	});

	test("installing the key takes the account's password; removing it says whether there was a line", async () => {
		const web = await hop("192.168.1.50");
		const call = {
			target: web,
			publicKeyLine: "ssh-ed25519 AAAA",
			comment: "neod-srv-00000001",
		};
		await expect(
			servers.installKey({ ...call, password: "nope" }),
		).rejects.toMatchObject({ message: "Wrong user or password." });
		await servers.installKey({ ...call, password: MOCK_SERVER_PASSWORD });
		expect(await servers.removeKey(web, call.comment)).toBe("removed");
		expect(await servers.removeKey(web, call.comment)).toBe("absent");
	});
});

describe("a session on a pretend server", () => {
	let terminal: TerminalDriver;
	afterEach(async () => {
		await terminal?.kill("aaaaaaaaaaaa");
	});

	const withServer = async (
		password: string,
		told: ServerAuthReport[],
		keep: "tmux" | "neod" = "tmux",
	): Promise<TerminalDriver> => {
		const endpoint: ServerEndpoint = await hop("192.168.1.50", saved(password));
		const resolver: TerminalTargetResolver = {
			resolve: async () => ({
				host: endpoint.address,
				port: 22,
				user: "user",
				hostKeyAlias: null,
				server: {
					endpoint,
					keep,
					label: "web-02",
					report: (r) => {
						told.push(r);
					},
				},
			}),
			targets: async () => [
				{
					id: "srv-00000001",
					label: "web-02",
					kind: "server",
					state: "available",
				},
			],
		};
		const driver = createMockTerminal(Date.now, { sshServers: servers });
		driver.useResolver?.(resolver);
		return driver;
	};
	const spec = {
		id: "aaaaaaaaaaaa",
		target: "srv-00000001",
		cols: 80,
		rows: 24,
		scrollbackLines: 100,
	};

	test("is a local shell that says so first", async () => {
		terminal = await withServer(MOCK_SERVER_PASSWORD, []);
		expect((await terminal.targets?.())?.map((t) => t.id)).toEqual([
			"host",
			"srv-00000001",
		]);
		await terminal.ensure(spec);
		expect(await terminal.capture(spec.id, 100)).toContain(
			"mock server web-02 (192.168.1.50): a local shell stands in for it",
		);
		expect(
			(await terminal.list("srv-00000001")).map((session) => session.id),
		).toEqual([spec.id]);
	});

	test("kept in neod, it ends when the server's kept shells are ended; one in tmux does not", async () => {
		terminal = await withServer(MOCK_SERVER_PASSWORD, [], "neod");
		await terminal.ensure(spec);
		expect(terminal.endKept?.("srv-00000002")).toEqual([]);
		expect(terminal.endKept?.(spec.target)).toEqual([spec.id]);
		await expect(terminal.capture(spec.id, 1)).rejects.toThrow(
			"no such session",
		);
		terminal = await withServer(MOCK_SERVER_PASSWORD, []);
		await terminal.ensure(spec);
		expect(terminal.endKept?.(spec.target)).toEqual([]);
	});

	test("has files of its own over SFTP, seeded once, and a refused password opens none", async () => {
		terminal = await withServer(MOCK_SERVER_PASSWORD, []);
		const remote = await terminal.openSftp?.(spec.target);
		if (!remote) throw new Error("no SFTP");
		const client = await SftpClient.open(remote, { name: "web-02" });
		const home = await client.realpath(".");
		expect(home).toBe("/home/user");
		await expect(client.stat(`${home}/README.txt`)).resolves.toMatchObject({
			kind: "file",
		});
		await expect(client.readlink(`${home}/current`)).resolves.toBe(
			"releases/2",
		);
		await expect(client.stat(`${home}/big.bin`)).resolves.toMatchObject({
			size: 50 * 1024 * 1024,
		});
		client.close();
		await expect(remote.exited).resolves.toMatchObject({ code: 0 });
		await expect(terminal.openSftp?.("host")).rejects.toThrow();
		terminal = await withServer("nope", []);
		await expect(terminal.openSftp?.(spec.target)).rejects.toThrow(
			"web-02 refused the saved password",
		);
	});

	test("starts nothing when the saved password is refused", async () => {
		const told: ServerAuthReport[] = [];
		terminal = await withServer("nope", told);
		await expect(terminal.ensure(spec)).rejects.toThrow(
			"web-02 refused the saved password",
		);
		expect(told).toEqual([
			{ hop: "dest", result: "refused", reason: "password" },
		]);
		await expect(terminal.capture(spec.id, 1)).rejects.toThrow(
			"no such session",
		);
	});
});
