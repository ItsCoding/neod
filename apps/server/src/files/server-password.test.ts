import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { Readable } from "node:stream";
import { inspect } from "node:util";
import {
	createFakeSftpServer,
	createLoginGates,
	createRealTerminal,
	type FakeSftpServer,
	type TerminalDriver,
} from "@neo/host";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	DEST_PASSWORD,
	type FakeServer,
	fakeSsh,
	HOST_KEY,
	leaks,
} from "../../../../packages/host/src/remote/__fixtures__/askpass-harness.test.support.js";
import { lanOf } from "../../test/signin.js";
import type { Auth } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import { audit } from "../db/schema.js";
import type { PanelPolicy } from "../panel-policy.js";
import { ServerTerminalTargets } from "../ssh-servers/targets.js";
import { everything, servers } from "../ssh-servers/test-support.js";
import { MachineFiles } from "./machines.js";
import { registerFilesRoutes } from "./routes.js";
import { type AllowServers, ServerFiles } from "./servers.js";

// Files on a server with a saved password: the real terminal driver, its askpass program and channel, the real SFTP client; only
// `ssh` is a stand-in (plan 2026-12-23, S3b), which pipes the subsystem to the fake SFTP server.

const AT = "192.168.1.50:22";
const ORIGIN = "https://neo.example.test";
const REFUSED = "web-02 refused the saved password for user.";

// a unix socket path is short, so these folders are in /tmp and not in the (long) temp folder of a Mac
let dir = "";
let runs = "";
let root = "";
const cleanup: Array<() => unknown> = [];
/** Everything that was written to a log. */
let logged: unknown[] = [];

beforeEach(() => {
	dir = mkdtempSync("/tmp/neo-fp-");
	runs = mkdtempSync("/tmp/neo-fpr-");
	root = mkdtempSync("/tmp/neo-fpf-");
	writeFileSync(`${root}/a.txt`, "on the server");
	logged = [];
	for (const level of ["log", "info", "warn", "error", "debug"] as const)
		vi.spyOn(console, level).mockImplementation((...args) => {
			logged.push(args);
		});
	for (const stream of [process.stdout, process.stderr]) {
		const write = stream.write.bind(stream);
		vi.spyOn(stream, "write").mockImplementation(((...args: unknown[]) => {
			logged.push(String(args[0]));
			return (write as (...a: unknown[]) => boolean)(...args);
		}) as typeof stream.write);
	}
});
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	vi.restoreAllMocks();
	for (const path of [dir, runs, root])
		rmSync(path, { recursive: true, force: true });
});

async function setup(over: FakeServer = {}, options: { idleMs?: number } = {}) {
	const s = servers();
	const socket = `${dir}/sftp.sock`;
	const served: FakeSftpServer[] = [];
	const listener = createServer((connection) => {
		const sftp = createFakeSftpServer({ root });
		served.push(sftp);
		connection.on("error", () => {});
		connection.pipe(sftp.io.stdin);
		sftp.io.stdout.pipe(connection);
		connection.once("close", () => sftp.close());
	});
	await new Promise<void>((resolve) => listener.listen(socket, resolve));
	const fake = fakeSsh(dir, {
		[AT]: { password: DEST_PASSWORD, sftp: socket, ...over },
	});
	const id = (await s.withPassword({}, DEST_PASSWORD)).id;
	// the fake ssh checks the pinned key: a real one, not the fake driver's
	s.store.update(id, { hostKey: HOST_KEY });
	const driver: TerminalDriver = createRealTerminal({
		loginUser: "user",
		identity: {
			async open() {
				throw new Error("the vault's key is not for this server");
			},
		},
		resolver: new ServerTerminalTargets({
			store: s.store,
			connections: s.connections,
			clock: () => s.clock.now,
		}),
		pinnedKeyDir: runs,
		tmuxConf: async () => "",
		exec: fake.exec,
		spawnProcess: fake.spawnProcess,
		spawnPty: fake.spawnPty as never,
		parentOf: fake.parentOf,
		gates: createLoginGates(),
	});
	const files = new ServerFiles({
		store: s.store,
		registry: { get: () => undefined },
		driver: () => driver,
		idleMs: options.idleMs,
	});
	cleanup.push(async () => {
		await files.close();
		await driver.drain?.();
		for (const sftp of served) sftp.close();
		await new Promise((resolve) => listener.close(resolve));
		s.close();
	});
	const allow: AllowServers = () => {};
	const service = () =>
		files.forCall({ server: id }, { mutating: true, allow });
	const list = () => service().list("/");
	const upload = (name: string) =>
		service().upload({
			dir: "/",
			name,
			size: 4,
			overwrite: false,
			stream: Readable.from([Buffer.from("sent")]),
		});
	const download = async (path: string) => {
		const got = await service().download(path);
		const chunks: Buffer[] = [];
		try {
			for await (const chunk of got.body) chunks.push(chunk as Buffer);
		} finally {
			got.done();
		}
		return Buffer.concat(chunks).toString("utf8");
	};
	return { ...s, id, fake, files, driver, service, list, upload, download };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const failure = async (run: Promise<unknown>): Promise<Error> => {
	const error = await run.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(Error);
	return error as Error;
};

/** Every place a password must not be in: what ssh was given, errors, logs, the database. */
const places = (t: Setup, more: Record<string, unknown> = {}) => ({
	argv: t.fake.calls.map((c) => c.args),
	env: t.fake.calls.map((c) => c.env),
	// the config and known_hosts files ssh was given
	start: t.fake.of("start"),
	ask: t.fake.asks(),
	logs: inspect(logged, { depth: 8, maxStringLength: null }),
	audit: t.db.select().from(audit).all(),
	database: everything(t.db),
	...more,
});

describe("files on a server with a saved password", () => {
	test("list, upload and download over one sftp ssh, after the login check", async () => {
		const t = await setup();
		await expect(t.list()).resolves.toMatchObject({
			entries: [{ name: "a.txt" }],
		});
		await expect(t.upload("b.txt")).resolves.toEqual({
			name: "b.txt",
			size: 4,
		});
		expect(readFileSync(`${root}/b.txt`, "utf8")).toBe("sent");
		await expect(t.download("/a.txt")).resolves.toBe("on the server");

		// the password is proved once by a login check (design D5b); everything else goes over one sftp ssh
		expect(t.fake.calls.map((c) => c.args.includes("-s"))).toEqual([
			false,
			true,
		]);
		expect(t.fake.sends().map((e) => e.answers)).toEqual([
			[DEST_PASSWORD],
			[DEST_PASSWORD],
		]);
		expect(leaks(places(t))).toEqual([]);
		await t.files.close();
		await t.driver.drain?.();
		// no key, no config, no socket stays behind
		expect(readdirSync(runs)).toEqual([]);
	}, 30_000);

	test("a refused password is tried once, and nothing is started for the calls after it", async () => {
		const t = await setup({ password: "another one" });
		// all of them wait for the one connection that is being opened
		const waiting = await Promise.all([
			failure(t.list()),
			failure(t.list()),
			failure(t.service().stat("/a.txt")),
			failure(t.upload("b.txt")),
			failure(t.download("/a.txt")),
		]);
		for (const error of waiting) {
			expect(error.message).toContain(REFUSED);
			expect(error).toMatchObject({ code: "UNAVAILABLE" });
		}
		expect(t.fake.calls).toHaveLength(1);
		expect(t.fake.sends()).toHaveLength(1);
		expect(t.store.get(t.id)?.passwordRefusedAt).not.toBeNull();

		const later = [
			await failure(t.list()),
			await failure(t.upload("c.txt")),
			await failure(t.list()),
		];
		for (const error of later) expect(error.message).toContain(REFUSED);
		expect(t.fake.calls).toHaveLength(1);
		expect(readdirSync(root)).toEqual(["a.txt"]);
		expect(
			leaks(
				places(t, {
					errors: [...waiting, ...later].map((e) =>
						inspect(e, { depth: 8, showHidden: true }),
					),
				}),
			),
		).toEqual([]);
		await t.driver.drain?.();
		expect(readdirSync(runs)).toEqual([]);
	}, 30_000);

	test("a connection closed for being idle is opened again with the saved password", async () => {
		const t = await setup({}, { idleMs: 50 });
		await t.list();
		const first = t.fake.calls[1]?.child;
		await vi.waitFor(() => expect(first?.exitCode).not.toBeNull(), {
			timeout: 10_000,
		});
		await t.list();
		// the check, the first sftp ssh and the second one: the password is not proved a second time
		expect(t.fake.calls.map((c) => c.args.includes("-s"))).toEqual([
			false,
			true,
			true,
		]);
		// each ssh asked once and was answered from the saved password
		expect(t.fake.sends().map((e) => e.answers)).toEqual([
			[DEST_PASSWORD],
			[DEST_PASSWORD],
			[DEST_PASSWORD],
		]);
		expect(t.store.get(t.id)?.passwordRefusedAt).toBeNull();
	}, 30_000);

	test("what ssh prints about the sign-in reaches no answer of the routes, no header and no log", async () => {
		const t = await setup({
			after: {
				stderr: `bad ${DEST_PASSWORD} ${Buffer.from(DEST_PASSWORD).toString("base64")} Connection refused`,
				code: 255,
			},
		});
		const app = Fastify({
			logger: {
				level: "trace",
				stream: { write: (line: string) => void logged.push(line) },
			},
		});
		registerFilesRoutes(
			app,
			{
				db: t.db,
				clock: () => t.clock.now,
				auth: {
					validate: () => ({ id: "s1", ownerId: "owner1" }),
					isActive: () => true,
				} as unknown as Auth,
				networkOf: lanOf,
				csrf: { valid: () => true } as unknown as Csrf,
				policy: {
					allowedOrigins: () => [ORIGIN],
					transportMode: () => "interim",
					clientIp: () => "192.168.1.20",
				} as unknown as PanelPolicy,
				refusal: vi.fn(),
				peerAddress: () => "127.0.0.1",
				service: () => undefined,
				machines: new MachineFiles({
					host: () => undefined,
					registry: { get: () => undefined },
					driver: () => t.driver,
					vmsEnabled: () => false,
					servers: () => t.files,
				}),
				enabled: () => true,
			},
			4096,
		);
		await app.ready();
		cleanup.push(() => app.close());

		const headers = { cookie: "x=1", origin: ORIGIN, "x-neo-csrf": "t" };
		const down = await app.inject({
			method: "GET",
			url: `/api/files/download?server=${t.id}&path=/a.txt`,
			headers,
		});
		const up = await app.inject({
			method: "PUT",
			url: `/api/files/upload?server=${t.id}&dir=/&name=b.txt`,
			headers: { ...headers, "content-type": "application/octet-stream" },
			payload: "sent",
		});
		const listed = await failure(t.list());
		expect(down.statusCode).toBe(503);
		expect(up.statusCode).toBe(503);
		expect(t.fake.calls.length).toBeGreaterThan(0);
		const answers = [down, up].map((res) => ({
			body: res.body,
			headers: res.headers,
		}));
		expect(
			leaks(places(t, { answers, listed: inspect(listed, { depth: 8 }) })),
		).toEqual([]);
	}, 30_000);
});
