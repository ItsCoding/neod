import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockTerminal } from "@neo/host";
import { type TerminalSession, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { lanOf } from "../../test/signin.js";
import type { Auth } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import type { PanelPolicy } from "../panel-policy.js";
import { PasteService } from "./paste.js";
import { registerTerminalPaste } from "./paste-route.js";

const ORIGIN = "https://neo.example.test";
const TOKEN = "csrf-ok";
const COOKIE = "neo_session=ok";
const DEVICE = "3f2c1b7e-8a4d-4c0e-9b1a-0d5e6f7a8b9c";
const OTHER = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const ID = "abcde12345";
const PNG = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9,
]);

let root = "";
let cache = "";
let app: FastifyInstance;
let db: ReturnType<typeof openDb>;
let peer = "127.0.0.1";
let enabled = true;
let session: Partial<TerminalSession> | undefined;
let vms = false;
const refusal = vi.fn();

const auth = {
	validate: (cookie: string) =>
		cookie.includes("neo_session=ok") ? { id: "s1", ownerId: "owner1" } : null,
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
	clientIp: () => "9.9.9.9",
} as PanelPolicy;

const controllerSession = (): Partial<TerminalSession> => ({
	id: ID,
	target: "host",
	state: "running",
	controller: {
		device: { id: DEVICE, label: "Desktop · Chrome", kind: "desktop" },
		attachedAt: 1,
		lastSeenAt: 2,
	},
	mirrors: [],
});

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "neo-paste-route-"));
	mkdirSync(join(root, "home"));
	cache = join(root, "cache");
	mkdirSync(cache);
	peer = "127.0.0.1";
	enabled = true;
	vms = false;
	session = controllerSession();
	refusal.mockClear();
	db = openDb(":memory:");
	runMigrations(db);
	// The mock terminal runs the real paste script on this machine, in the temporary folder.
	const driver = createMockTerminal(Date.now, {
		env: {
			PATH: process.env.PATH,
			HOME: join(root, "home"),
			XDG_CACHE_HOME: cache,
		},
	});
	const service = new PasteService({
		registry: {
			get: (id) => (id === ID ? (session as TerminalSession) : undefined),
		},
		driver: () => driver,
		vmsEnabled: () => vms,
		clock: () => 1_800_000_000_000,
	});
	app = Fastify();
	registerTerminalPaste(app, {
		db,
		clock: () => 1_800_000_000_000,
		auth,
		networkOf: lanOf,
		csrf,
		policy,
		refusal,
		peerAddress: () => peer,
		enabled: () => enabled,
		service: () => service,
	});
	await app.ready();
});
afterEach(async () => {
	await app.close();
	rmSync(root, { recursive: true, force: true });
});

const post = (
	query: string,
	body: Buffer | string,
	headers: Record<string, string> = {},
	sessionId = ID,
) =>
	app.inject({
		method: "POST",
		url: `/api/terminal/${sessionId}/paste?${query}`,
		headers: {
			cookie: COOKIE,
			origin: ORIGIN,
			"x-neo-csrf": TOKEN,
			"content-type": "application/octet-stream",
			...headers,
		},
		payload: body,
	});
const audits = () => db.select().from(audit).all();
const folder = () => join(root, "home", ".neo", "uploads");
const stored = () => (existsSync(folder()) ? readdirSync(folder()) : []);

describe("POST /api/terminal/:sessionId/paste", () => {
	test("streams the body to the session's machine and answers with the path; audits counts, not contents or names", async () => {
		const res = await post(
			`device=${DEVICE}&name=${encodeURIComponent("Secret Plans.png")}`,
			PNG,
		);
		expect(res.statusCode).toBe(200);
		const body = res.json();
		expect(body).toMatchObject({
			ok: true,
			size: PNG.length,
			name: "Secret Plans.png",
		});
		expect(body.path).toMatch(
			new RegExp(
				`^${folder().replaceAll(".", "\\.")}/paste-\\d{14}-[0-9a-f]{16}\\.png$`,
			),
		);
		expect(readFileSync(body.path)).toEqual(PNG);
		expect(statSync(body.path).mode & 0o777).toBe(0o600);
		expect(statSync(folder()).mode & 0o777).toBe(0o700);
		expect(stored()).toHaveLength(1);
		expect(audits()).toMatchObject([
			{
				action: "terminal.paste",
				target: `${ID} files=1 bytes=${PNG.length} ext=png`,
				actor: "owner1",
				ip: "9.9.9.9",
			},
		]);
		const log = JSON.stringify(audits());
		expect(log).not.toContain("Secret");
		expect(log).not.toContain(body.path);
	});

	test("the client cannot choose where the file goes", async () => {
		const res = await post(
			`device=${DEVICE}&name=${encodeURIComponent("../../../etc/cron.d/x.png")}&dir=/etc&path=/etc/passwd&machine=other`,
			PNG,
		);
		expect(res.statusCode).toBe(200);
		expect(res.json().path.startsWith(`${folder()}/paste-`)).toBe(true);
		expect(res.json().name).toBe("x.png");
		expect(stored()).toHaveLength(1);
		expect(existsSync("/etc/cron.d/x.png")).toBe(false);
	});

	test("an unknown session, an ended one, and a session this device only watches", async () => {
		expect(
			(await post(`device=${DEVICE}`, PNG, {}, "zzzzzzzzzz")).statusCode,
		).toBe(404);
		session = { ...controllerSession(), state: "ended" };
		expect((await post(`device=${DEVICE}`, PNG)).statusCode).toBe(409);
		session = controllerSession();
		const watching = await post(`device=${OTHER}`, PNG);
		expect(watching.statusCode).toBe(403);
		expect(watching.json().error).toContain("only watches");
		session = { ...controllerSession(), controller: null };
		expect((await post(`device=${DEVICE}`, PNG)).statusCode).toBe(403);
		expect(stored()).toEqual([]);
		expect(audits().every((a) => a.action === "terminal.paste.failed")).toBe(
			true,
		);
	});

	test("a session on a machine is refused when the machines' terminal is off", async () => {
		session = { ...controllerSession(), target: "dev-box" };
		const res = await post(`device=${DEVICE}`, PNG);
		expect(res.statusCode).toBe(501);
		expect(stored()).toEqual([]);
	});

	test("bad parameters", async () => {
		expect((await post("device=not-a-uuid", PNG)).statusCode).toBe(400);
		expect((await post("", PNG)).statusCode).toBe(400);
		expect((await post(`device=${DEVICE}`, PNG, {}, "BAD-ID")).statusCode).toBe(
			400,
		);
		expect(
			(await post(`device=${DEVICE}`, "")).statusCode,
		).toBeGreaterThanOrEqual(400);
		expect(stored()).toEqual([]);
	});

	test("a file over the limit is refused by its announced size, before the body is used", async () => {
		const res = await post(
			`device=${DEVICE}`,
			Buffer.alloc(25 * 1024 * 1024 + 1),
		);
		expect(res.statusCode).toBe(413);
		expect(stored()).toEqual([]);
	});

	test("needs the content type, a session cookie, the CSRF token and the transport rule", async () => {
		expect(
			(await post(`device=${DEVICE}`, PNG, { "content-type": "text/plain" }))
				.statusCode,
		).toBe(415);
		expect(
			(await post(`device=${DEVICE}`, PNG, { cookie: "neo_session=bad" }))
				.statusCode,
		).toBe(401);
		expect(
			(await post(`device=${DEVICE}`, PNG, { "x-neo-csrf": "wrong" }))
				.statusCode,
		).toBe(403);
		expect(
			(await post(`device=${DEVICE}`, PNG, { "x-neo-csrf": "" })).statusCode,
		).toBe(403);
		peer = "192.168.1.50";
		const lan = await post(`device=${DEVICE}`, PNG);
		expect(lan.statusCode).toBe(403);
		expect(lan.json().error).toBe(TRANSPORT_REFUSED_MESSAGE);
		expect(stored()).toEqual([]);
	});

	test("without the terminal feature there is no route to use", async () => {
		enabled = false;
		expect((await post(`device=${DEVICE}`, PNG)).statusCode).toBe(404);
		expect(stored()).toEqual([]);
	});

	test("an anonymous request is answered before its body is looked at", async () => {
		const res = await app.inject({
			method: "POST",
			url: `/api/terminal/${ID}/paste?device=${DEVICE}`,
			headers: { "content-type": "application/octet-stream" },
			payload: PNG,
		});
		expect(res.statusCode).toBe(401);
		expect(stored()).toEqual([]);
	});

	test("the machine's refusal (a folder that is not private) is an error, and no file appears", async () => {
		mkdirSync(join(root, "home", ".neo"));
		const elsewhere = join(root, "elsewhere");
		mkdirSync(elsewhere);
		const { symlinkSync } = await import("node:fs");
		symlinkSync(elsewhere, folder());
		const res = await post(`device=${DEVICE}`, PNG);
		expect(res.statusCode).toBe(403);
		expect(res.json().error).toContain("not a plain directory");
		expect(readdirSync(elsewhere)).toEqual([]);
		expect(audits().map((a) => a.action)).toEqual(["terminal.paste.failed"]);
	});

	test("two files, one after the other, get two names", async () => {
		const a = await post(`device=${DEVICE}`, PNG);
		const b = await post(`device=${DEVICE}`, PNG);
		expect(a.json().path).not.toBe(b.json().path);
		expect(stored()).toHaveLength(2);
	});
});
