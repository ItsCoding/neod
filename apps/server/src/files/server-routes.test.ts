import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createFakeSftpServer,
	type FakeSftpOptions,
	type FakeSftpServer,
	type RemoteExit,
	type RemoteProcess,
} from "@neo/host";
import type { TerminalSession } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { lanOf } from "../../test/signin.js";
import { readPolicy, writePolicy } from "../access/policy.js";
import type { Auth } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import { audit } from "../db/schema.js";
import type { PanelPolicy } from "../panel-policy.js";
import { servers, WHO } from "../ssh-servers/test-support.js";
import { MachineFiles } from "./machines.js";
import { registerFilesRoutes } from "./routes.js";
import { ServerFiles } from "./servers.js";

// The plain HTTP routes of the file browser with a call that names a saved server, over the SFTP client and the fake server.

const CONTROLLER = "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c";
const WATCHER = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const ORIGIN = "https://neo.example.test";
const TOKEN = "csrf-ok";
const SESSION = "srvsession";

let root = "";
let s: ReturnType<typeof servers>;
let files: ServerFiles;
let app: FastifyInstance;
let id = "";
const fakes: FakeSftpServer[] = [];
const refusedAccess = vi.fn();
let fakeOptions: Omit<FakeSftpOptions, "root"> = {};
/** Every line Fastify's logger writes. */
const logged: string[] = [];
const openSftp = vi.fn(async (_target: string): Promise<RemoteProcess> => {
	const fake = createFakeSftpServer({ root, ...fakeOptions });
	fakes.push(fake);
	const exited = new Promise<RemoteExit>((resolve) => {
		fake.io.stdout.once("close", () => resolve({ code: 0, stderr: "" }));
	});
	return { ...fake.io, exited, kill: () => fake.close() };
});

const auth = {
	validate: (cookie: string) =>
		cookie === "neo_session=ok"
			? { id: "s1", ownerId: "owner1" }
			: cookie === "neo_session=token"
				? { id: "s2", ownerId: "owner1", tokenId: "tok1" }
				: null,
	isActive: () => true,
} as unknown as Auth;
const csrf = {
	token: () => TOKEN,
	valid: (_id: string, header: string | undefined) => header === TOKEN,
} as Csrf;
const policy = {
	allowedOrigins: () => [ORIGIN],
	hostAllowed: () => true,
	transportMode: () => "interim",
	clientIp: () => "192.168.1.20",
} as unknown as PanelPolicy;

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "neo-server-routes-"));
	writeFileSync(join(root, "a.txt"), "hello from the server");
	writeFileSync(join(root, "p.png"), "0123456789");
	openSftp.mockClear();
	refusedAccess.mockClear();
	fakeOptions = {};
	logged.length = 0;
	s = servers();
	id = (await s.service.add(s.addInput(), WHO)).id;
	const session: TerminalSession = {
		id: SESSION,
		name: "web-02",
		target: id,
		user: "user",
		cwd: "/",
		createdAt: 1,
		lastActivityAt: 1,
		paneCommand: null,
		scrollbackLines: 5000,
		state: "running",
		controller: {
			device: { id: CONTROLLER, label: "Desktop", kind: "desktop" },
			attachedAt: 1,
			lastSeenAt: 1,
		},
		mirrors: [],
	};
	const registry = {
		get: (x: string) => (x === SESSION ? session : undefined),
	};
	files = new ServerFiles({
		store: s.store,
		registry,
		driver: () => ({ openSftp }),
		maxUploadBytes: 4096,
	});
	app = Fastify({
		logger: { stream: { write: (line: string) => void logged.push(line) } },
	});
	registerFilesRoutes(
		app,
		{
			db: s.db,
			clock: () => s.clock.now,
			auth,
			networkOf: lanOf,
			csrf,
			policy,
			refusal: vi.fn(),
			refusedAccess,
			peerAddress: () => "127.0.0.1",
			// no files of the host at all: a call that names a server is served all the same
			service: () => undefined,
			machines: new MachineFiles({
				host: () => undefined,
				registry,
				driver: () => ({}) as never,
				vmsEnabled: () => false,
				servers: () => files,
			}),
			enabled: () => true,
		},
		4096,
	);
	await app.ready();
});
afterEach(async () => {
	await app.close();
	await files.close();
	for (const fake of fakes.splice(0)) fake.close();
	s.close();
	rmSync(root, { recursive: true, force: true });
});

const q = (params: Record<string, string>) =>
	new URLSearchParams(params).toString();
const get = (
	path: "download" | "preview",
	params: Record<string, string>,
	headers: Record<string, string> = {},
	cookie = "neo_session=ok",
) =>
	app.inject({
		method: "GET",
		url: `/api/files/${path}?${q(params)}`,
		headers: { cookie, origin: ORIGIN, ...headers },
	});
const put = (params: Record<string, string>, body = "sent up") =>
	app.inject({
		method: "PUT",
		url: `/api/files/upload?${q(params)}`,
		headers: {
			cookie: "neo_session=ok",
			origin: ORIGIN,
			"x-neo-csrf": TOKEN,
			"content-type": "application/octet-stream",
		},
		payload: body,
	});
const filesAudit = () =>
	s.db
		.select()
		.from(audit)
		.all()
		.filter((row) => row.action.startsWith("files."))
		.map((row) => `${row.action} ${row.target}`);
const shells = (level: "hidden" | "view" | "full") => {
	const next = readPolicy(s.db);
	next.levels.shells.lan = level;
	writePolicy(s.db, next, "owner1", s.clock.now);
};

describe("a saved server over the HTTP routes", () => {
	test("a file the account may not read is refused, and audited as not downloaded", async () => {
		fakeOptions = {
			intercept: (req) => (req.type === 3 ? { code: 3 } : undefined),
		};
		const asked = [
			await get("download", { server: id, path: "/a.txt" }),
			await get(
				"preview",
				{ server: id, path: "/p.png" },
				{ "sec-fetch-dest": "image" },
			),
			await get(
				"preview",
				{ server: id, path: "/p.png" },
				{ range: "bytes=0-5", "sec-fetch-dest": "image" },
			),
		];
		for (const answer of asked) {
			expect(answer.statusCode).toBe(403);
			expect(answer.json()).toEqual({
				error: "Permission denied for user",
				code: "PERMISSION",
			});
			expect(answer.headers["content-disposition"]).toBeUndefined();
		}
		expect(filesAudit()).toEqual([
			"files.download.failed server web-02:/a.txt",
			"files.preview.failed server web-02:/p.png",
			"files.preview.failed server web-02:/p.png",
		]);
	});

	test("what a server says while a file is on its way reaches neither the answer nor the log", async () => {
		const planted = "pw-PLANTED-7f3a9c";
		writeFileSync(join(root, "big.bin"), Buffer.alloc(1024 * 1024, 1));
		fakeOptions = {
			intercept: (req) =>
				req.type === 5 && "offset" in req && Number(req.offset) > 0
					? { code: 4, message: planted }
					: undefined,
		};
		const answer = await get("download", {
			server: id,
			path: "/big.bin",
		}).then(
			(r) => `${JSON.stringify(r.headers)} ${r.body}`,
			(error: Error) => `${error.message} ${error.stack}`,
		);
		await vi.waitFor(() =>
			expect(logged.join("")).toContain("The operation failed on web-02"),
		);
		expect(logged.join("")).not.toContain(planted);
		expect(answer).not.toContain(planted);
	});

	test("download, preview with a range and upload, with no session", async () => {
		const down = await get("download", { server: id, path: "/a.txt" });
		expect(down.statusCode).toBe(200);
		expect(down.body).toBe("hello from the server");
		expect(down.headers["content-disposition"]).toContain("a.txt");

		const part = await get(
			"preview",
			{ server: id, path: "/p.png" },
			{ range: "bytes=2-4", "sec-fetch-dest": "image" },
		);
		expect(part.statusCode).toBe(206);
		expect(part.body).toBe("234");
		expect(part.headers["content-range"]).toBe("bytes 2-4/10");

		const up = await put({ server: id, dir: "/", name: "up.txt" });
		expect(up.json()).toEqual({ ok: true, size: 7, name: "up.txt" });
		expect(readFileSync(join(root, "up.txt"), "utf8")).toBe("sent up");

		expect(filesAudit()).toEqual([
			"files.download server web-02:/a.txt",
			"files.upload server web-02:/up.txt",
		]);
		expect(openSftp).toHaveBeenCalledExactlyOnceWith(id);
	});

	test("an existing file stays unless the upload says to replace it", async () => {
		const taken = await put({ server: id, dir: "/", name: "a.txt" });
		expect(taken.statusCode).toBe(409);
		expect(taken.json().code).toBe("EXISTS");
		expect(readFileSync(join(root, "a.txt"), "utf8")).toBe(
			"hello from the server",
		);
		const replaced = await put({
			server: id,
			dir: "/",
			name: "a.txt",
			overwrite: "1",
		});
		expect(replaced.statusCode).toBe(200);
		expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("sent up");
	});

	test("shells decides as well as files: hidden refuses all, view refuses changes", async () => {
		shells("view");
		expect(
			(await get("download", { server: id, path: "/a.txt" })).statusCode,
		).toBe(200);
		const up = await put({ server: id, dir: "/", name: "up.txt" });
		expect(up.statusCode).toBe(403);
		expect(up.json().error).toMatch(/view/i);
		expect(existsSync(join(root, "up.txt"))).toBe(false);
		expect(refusedAccess).toHaveBeenLastCalledWith(
			"shells change",
			"192.168.1.20",
			"owner1",
		);

		shells("hidden");
		openSftp.mockClear();
		for (const path of ["download", "preview"] as const) {
			const res = await get(path, {
				server: id,
				path: path === "preview" ? "/p.png" : "/a.txt",
			});
			expect(res.statusCode).toBe(403);
			expect(res.body).not.toContain("hello");
		}
		// the same through a session on the server
		expect(
			(await get("download", { session: SESSION, path: "/a.txt" })).statusCode,
		).toBe(403);
		// not even which servers there are
		expect(
			(await get("download", { server: "srv-ffffffff", path: "/a.txt" }))
				.statusCode,
		).toBe(403);
		expect(openSftp).not.toHaveBeenCalled();
	});

	test("an API token reaches no server", async () => {
		const res = await get(
			"download",
			{ server: id, path: "/a.txt" },
			{},
			"neo_session=token",
		);
		expect(res.statusCode).toBe(403);
		expect(res.json()).toEqual({
			error: "Saved servers are not available to API tokens.",
			code: "NEOD",
		});
		expect(openSftp).not.toHaveBeenCalled();
	});

	test("an unknown server, an untrusted one, and both a session and a server", async () => {
		const unknown = await get("download", {
			server: "srv-ffffffff",
			path: "/a.txt",
		});
		expect(unknown.statusCode).toBe(404);
		expect(unknown.json()).toEqual({
			error: "There is no such server",
			code: "NEOD",
		});
		const both = await get("download", {
			server: id,
			session: SESSION,
			path: "/a.txt",
		});
		expect(both.statusCode).toBe(400);
		s.store.update(id, { hostKey: null });
		const untrusted = await put({ server: id, dir: "/", name: "up.txt" });
		expect(untrusted.statusCode).toBe(409);
		expect(untrusted.json()).toEqual({
			error: "Trust web-02's host key first (Servers › web-02).",
			code: "NEOD",
		});
		expect(openSftp).not.toHaveBeenCalled();
	});

	test("from a session, a watcher downloads and only the controller uploads", async () => {
		const down = await get("download", {
			session: SESSION,
			device: WATCHER,
			path: "/a.txt",
		});
		expect(down.statusCode).toBe(200);
		const refused = await put({
			session: SESSION,
			device: WATCHER,
			dir: "/",
			name: "up.txt",
		});
		expect(refused.statusCode).toBe(403);
		expect(refused.json().error).toContain("only watches");
		expect(existsSync(join(root, "up.txt"))).toBe(false);
		const sent = await put({
			session: SESSION,
			device: CONTROLLER,
			dir: "/",
			name: "up.txt",
		});
		expect(sent.statusCode).toBe(200);
		expect(existsSync(join(root, "up.txt"))).toBe(true);
	});

	test("an upload larger than the limit is refused before anything is opened", async () => {
		const res = await put(
			{ server: id, dir: "/", name: "big" },
			"x".repeat(4097),
		);
		expect(res.statusCode).toBe(413);
		expect(openSftp).not.toHaveBeenCalled();
	});
});
