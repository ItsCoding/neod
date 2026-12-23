import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	DEST_PASSWORD,
	type FakeServer,
	fakeSsh,
	HOST_KEY,
	leaks,
} from "./__fixtures__/askpass-harness.test.support.js";
import { createLoginGates } from "./login-gate.js";
import type { ServerAuthReport, ServerEndpoint } from "./server-ssh.js";
import { createRealSshServers } from "./server-ssh-driver.js";

const AT = "192.168.1.50:22";
const PUBLIC_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGNlcnRpZmljYXRlZm9yYXRlc3Q";
const COMMENT = "neod-srv-0a1b2c3d";

let short: string;
beforeEach(() => {
	short = mkdtempSync("/tmp/neo-drv-");
});
afterEach(() => rmSync(short, { recursive: true, force: true }));

function setup(server: FakeServer = {}) {
	const fakeDir = mkdtempSync(`${short}/fake-`);
	const runs = mkdtempSync(`${short}/run-`);
	const fake = fakeSsh(fakeDir, {
		[AT]: { password: DEST_PASSWORD, ...server },
	});
	const driver = createRealSshServers({
		exec: fake.exec,
		spawnProcess: fake.spawnProcess,
		parentOf: fake.parentOf,
		baseDir: runs,
		gates: createLoginGates(),
	});
	const endpoint: ServerEndpoint = {
		address: "192.168.1.50",
		port: 22,
		user: "user",
		hostKey: HOST_KEY,
		signIn: {
			kind: "password",
			password: () => DEST_PASSWORD,
			gate: "srv-0a1b2c3d/1",
		},
	};
	const reports: ServerAuthReport[] = [];
	return { fake, runs, driver, endpoint, reports };
}

describe("createRealSshServers: the four things the server side asks of a saved server", () => {
	test("probe reads the host key and sends nothing", async () => {
		const t = setup();
		const probe = await t.driver.probe({
			address: "192.168.1.50",
			port: 22,
			user: "user",
		});
		expect(probe.hostKey?.key).toBe(HOST_KEY);
		expect(probe.authMethods).toEqual(["publickey", "password"]);
		expect(probe.error).toBeNull();
		expect(t.fake.asks()).toEqual([]);
		expect(readdirSync(t.runs)).toEqual([]);
	});

	test("test signs in, reports, and hands the report to the caller", async () => {
		const t = setup();
		const facts = await t.driver.test(t.endpoint, (r) => t.reports.push(r));
		expect(facts).toMatchObject({ tmux: true, sftp: true });
		expect(t.reports).toEqual([{ hop: "dest", result: "ok" }]);
		expect(
			leaks(
				{
					argv: t.fake.calls.map((c) => c.args),
					envs: t.fake.calls.map((c) => c.env),
				},
				[DEST_PASSWORD],
			),
		).toEqual([]);
	});

	test("a password the server sends back as its system name is not in what the test answers", async () => {
		const t = setup({
			stdout: `neod-test:system=x ${DEST_PASSWORD}\nneod-test:done\n`,
		});
		const facts = await t.driver.test(t.endpoint, () => {});
		expect(facts.system).toBe("x ***");
	});

	test("a refused test is reported to the caller", async () => {
		const t = setup({ password: "another" });
		await expect(
			t.driver.test(t.endpoint, (r) => t.reports.push(r)),
		).rejects.toMatchObject({ name: "ServerSignInError" });
		expect(t.reports).toEqual([
			{ hop: "dest", result: "refused", reason: "password" },
		]);
	});

	test("installKey and removeKey go to the server", async () => {
		const t = setup({ stdout: "neod-key:ok\n" });
		await t.driver.installKey({
			target: {
				address: "192.168.1.50",
				port: 22,
				user: "user",
				hostKey: HOST_KEY,
			},
			name: "web-02",
			password: DEST_PASSWORD,
			publicKeyLine: PUBLIC_KEY,
			comment: COMMENT,
		});
		expect(t.fake.sends()).toHaveLength(1);
		const gone = setup({ stdout: "neod-key:removed\n" });
		await expect(gone.driver.removeKey(gone.endpoint, COMMENT)).resolves.toBe(
			"removed",
		);
	});
});
