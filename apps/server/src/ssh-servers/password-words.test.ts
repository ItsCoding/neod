import { mkdtempSync, rmSync } from "node:fs";
import { createLoginGates, createRealSshServers } from "@neo/host";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	DEST_PASSWORD,
	type FakeServer,
	fakeSsh,
} from "../../../../packages/host/src/remote/__fixtures__/askpass-harness.test.support.js";
import { SshServerService } from "./service.js";
import { servers, WHO } from "./test-support.js";

// The service over the real ssh side, against a fake ssh: what a server writes about a password sign-in reaches nothing.

const AT = "192.168.1.50:22";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	vi.restoreAllMocks();
});

/** `second`: how long a second of ssh's and of neod's time limits lasts, in ms. */
function setup(second?: number) {
	const t = servers();
	cleanup.push(t.close);
	// short: the askpass socket's path has a limit
	const dir = mkdtempSync("/tmp/neo-words-");
	const runs = mkdtempSync(`${dir}/run-`);
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const fake = fakeSsh(dir, { [AT]: { password: DEST_PASSWORD } }, { second });
	const service = new SshServerService({
		store: t.store,
		keys: t.keys,
		passwords: t.passwords,
		connections: t.connections,
		driver: createRealSshServers({
			exec: fake.exec,
			spawnProcess: fake.spawnProcess,
			parentOf: fake.parentOf,
			baseDir: runs,
			gates: createLoginGates(),
			// neod's sign-in limit is one of the time limits `second` scales
			...(second === undefined ? {} : { loginLimitMs: 30 * second }),
		}),
		sessions: () => undefined,
		db: t.db,
		clock: () => t.clock.now,
	});
	const serve = (over: Partial<FakeServer> = {}) =>
		fake.set(AT, { password: DEST_PASSWORD, ...over });
	const add = async () => {
		const probe = await service.probe({
			address: "192.168.1.50",
			port: 22,
			user: "user",
		});
		if (!probe.hostKey) throw new Error("no host key");
		return service.add(
			{
				name: "web-02",
				address: "192.168.1.50",
				port: 22,
				user: "user",
				trustedFingerprint: probe.hostKey.fingerprint,
				signIn: { kind: "password", password: DEST_PASSWORD },
			},
			WHO,
		);
	};
	return { ...t, service, fake, serve, add };
}

const half = Math.ceil(DEST_PASSWORD.length / 2);
const SHAPES: [string, string[]][] = [
	["backwards", [[...DEST_PASSWORD].reverse().join("")]],
	["in base64", [Buffer.from(DEST_PASSWORD).toString("base64")]],
	["one character to a line", [[...DEST_PASSWORD].join("\n")]],
	["in halves", [DEST_PASSWORD.slice(0, half), DEST_PASSWORD.slice(half)]],
];

describe("a typed password a server does not answer", () => {
	test("counts as one of the tries, and is told as what it is", async () => {
		const t = setup(200);
		t.serve({ stall: true });
		await expect(t.add()).rejects.toThrow(
			"web-02 did not answer after the password. neod cannot tell whether it was right.",
		);
		expect(t.service.list()).toEqual([]);
		t.serve();
		const view = await t.add();
		t.serve({ stall: true });
		const typed = { id: view.id, password: DEST_PASSWORD };
		await expect(t.service.setPassword(typed, WHO)).rejects.toThrow(
			"did not answer after the password",
		);
		for (let i = 0; i < 3; i += 1)
			await t.service.setPassword(typed, WHO).catch(() => {});
		await expect(t.service.setPassword(typed, WHO)).rejects.toThrow(
			"Too many wrong passwords.",
		);
	}, 90_000);

	test("when neod was to put its key on the server", async () => {
		const t = setup(200);
		const probe = await t.service.probe({
			address: "192.168.1.50",
			port: 22,
			user: "user",
		});
		const view = await t.service.add(
			{
				name: "web-02",
				address: "192.168.1.50",
				port: 22,
				user: "user",
				trustedFingerprint: probe.hostKey?.fingerprint ?? "",
				signIn: { kind: "key", key: { source: "own" } },
			},
			WHO,
		);
		t.serve({ stall: true });
		const install = () =>
			t.service.installKey({ id: view.id, password: DEST_PASSWORD }, WHO);
		// a try that got no answer is not given back
		for (let i = 0; i < 5; i += 1)
			await expect(install()).rejects.toThrow(
				"web-02 did not answer after the password.",
			);
		await expect(install()).rejects.toThrow("Too many wrong passwords.");
	}, 90_000);
});

describe("a saved password and an SFTP subsystem that says nothing", () => {
	test("is marked as not answered", async () => {
		const t = setup();
		const view = await t.add();
		t.serve({ stall: "sftp" });
		const result = await t.service
			.test(view.id, WHO)
			.catch((error: unknown) => String(error));
		expect(JSON.stringify(result)).toContain(
			"did not answer after the password",
		);
		expect(t.store.require(view.id).passwordRefusedReason).toBe("silent");
	}, 60_000);
});

describe("what a server writes about a password sign-in", () => {
	test.each(SHAPES)(
		"reaches no result, error, row, log line or audit entry (%s)",
		async (_how, parts) => {
			const out: unknown[] = [];
			for (const way of ["log", "info", "warn", "error", "debug"] as const)
				vi.spyOn(console, way).mockImplementation((...said) => {
					out.push(said.map(String));
				});
			const t = setup();
			const view = await t.add();
			const words = parts.join(" ");
			const errors: string[] = [];
			const run = async (call: () => unknown) => {
				try {
					const result = await call();
					out.push(result);
					if (result && typeof result === "object" && "error" in result)
						errors.push(String(result.error));
				} catch (error) {
					const { message, stack } = error as Error;
					errors.push(message);
					out.push([message, stack, JSON.stringify(error)]);
				}
				out.push(
					t.db.$client.prepare("select * from ssh_server").all(),
					t.service.list(),
				);
			};
			// before the password is asked for, after it was taken, and in a question of the server's own
			const ways: Partial<FakeServer>[] = [
				{ drop: words },
				{ drop: `${words} Connection refused` },
				{ after: { stderr: words, code: 255, check: true } },
				{
					methods: ["keyboard-interactive"],
					kbdint: [["Password: "], [`${words}: `]],
				},
			];
			for (const way of ways) {
				t.serve(way);
				await run(() => t.service.test(view.id));
				await run(() =>
					t.service.setPassword({ id: view.id, password: DEST_PASSWORD }, WHO),
				);
				await run(() => t.service.retryPassword(view.id, WHO));
			}
			out.push(t.rows());
			const text = JSON.stringify(out);
			// line breaks out, as whoever reads it would
			const joined = text.replaceAll("\\n", "").replaceAll("\n", "");
			for (const part of parts) {
				expect(text).not.toContain(part);
				expect(joined).not.toContain(part.replaceAll("\n", ""));
			}
			// neod's own sentences only: not even the first line of what was written
			const first = words.split("\n")[0] ?? "";
			for (const error of errors)
				expect(error.endsWith(`: ${first}`), error).toBe(false);
			expect(errors.join("\n")).toContain(
				"what it said is not shown for a password sign-in",
			);
		},
		60_000,
	);
});
