import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type HelperClient } from "@neo/host";
import { NEO_UPDATE } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import {
	makeReleaseTestKey,
	type ReleaseTestKey,
} from "../../../../tests/support/release-test-key.js";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { asReleaseKey, signedBuild } from "../updates/signed-fixtures.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const OLD = "1.0.0";
const NEW = "1.1.0";
const NAME = `neo-${NEW}-linux-amd64.tar.gz`;

let key: ReleaseTestKey;
let dir: string;
let app: FastifyInstance;
let cookie: string;
let csrf: string;
let clock: { t: number };
let db: ReturnType<typeof openDb>;
let helperCalls: { op: string; args: unknown }[];
const cleanup: Array<() => Promise<void> | void> = [];

const helper: HelperClient = {
	async available() {
		return true;
	},
	async call(op, args) {
		// Home's watch of a system move reads the drive list when the app is ready, and the data disks look at theirs: not part
		// of what these tests count
		if (op === "disk.drives") return { drives: [], at: 0 } as never;
		if (op === "datadisk.status") return { slots: [] } as never;
		// the apt calls depend on the machine that runs the test (its /etc/apt switches the automatic security updates on or
		// off, and neod takes that switch over when it starts): not part of what these tests count either
		if (!op.startsWith("apt.")) helperCalls.push({ op, args });
		if (op === "neo.update.stage")
			return {
				version: NEW,
				arch: "amd64",
				migrations: 31,
				entries: 1,
				unpackedBytes: 1,
			} as never;
		return { runId: "0123456789abcdef" } as never;
	},
};

async function boot(features: string[] = ["updates"], enabled = true) {
	dir = mkdtempSync(join(tmpdir(), "neo-update-router-"));
	mkdirSync(join(dir, "releases", OLD, "app/drizzle/meta"), {
		recursive: true,
	});
	writeFileSync(
		join(dir, "releases", OLD, "app/drizzle/meta/_journal.json"),
		JSON.stringify({ entries: [{}, {}] }),
	);
	symlinkSync(`releases/${OLD}`, join(dir, "current"));
	db = openDb(":memory:");
	runMigrations(db);
	clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	const base = createHost({ NEO_HOST: "mock" });
	app = await createApp({
		db,
		auth,
		host: { ...base, helper },
		clock: () => clock.t,
		neoUpdate: {
			enabled,
			dir: join(dir, "updates"),
			backupsDir: join(dir, "backups"),
			rootDir: join(dir, "root"),
			folders: {
				releasesDir: join(dir, "releases"),
				currentLink: join(dir, "current"),
			},
			running: { version: OLD, migrations: 28, arch: "amd64" },
			freeBytes: async () => 2 ** 40,
			keys: async () => [asReleaseKey(key)],
			highest: async () => null,
		},
		config: {
			origins: [ORIGIN],
			features: features as never,
			version: "9.9.9",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	csrf = (login.json().result.data as { csrfToken: string }).csrfToken;
}

beforeAll(() => {
	key = makeReleaseTestKey("node");
});
beforeEach(() => {
	helperCalls = [];
});
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const post = (
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
) =>
	app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			cookie,
			"x-neo-csrf": csrf,
			"content-type": "application/json",
			...headers,
		},
		payload: JSON.stringify(body ?? {}),
	});
const get = (
	path: string,
	input?: unknown,
	headers: Record<string, string> = {},
) =>
	app.inject({
		method: "GET",
		url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
		headers: { origin: ORIGIN, cookie, ...headers },
	});
const data = <T>(res: { json(): unknown }) =>
	(res.json() as { result: { data: T } }).result.data;
const errorOf = (res: { json(): unknown }) =>
	(res.json() as { error: { message: string; data: { neoCode?: string } } })
		.error;
const put = (
	id: string,
	offset: number,
	bytes: Buffer,
	headers: Record<string, string> = {},
) =>
	app.inject({
		method: "PUT",
		url: `${NEO_UPDATE.PATH}${id}`,
		headers: {
			origin: ORIGIN,
			cookie,
			"x-neo-csrf": csrf,
			[NEO_UPDATE.OFFSET_HEADER]: String(offset),
			"content-type": "application/octet-stream",
			...headers,
		},
		payload: bytes,
	});

/** begin, send in two chunks, finish: leaves the release pending. */
async function upload(
	build = signedBuild(key, { version: NEW, migrations: 31 }),
) {
	const { tarball } = build;
	const begun = await post("neoUpdate.upload.begin", {
		fileName: NAME,
		sizeBytes: tarball.length,
	});
	expect(begun.statusCode).toBe(200);
	const { uploadId } = data<{ uploadId: string }>(begun);
	const half = Math.floor(tarball.length / 2);
	expect((await put(uploadId, 0, tarball.subarray(0, half))).statusCode).toBe(
		204,
	);
	expect((await put(uploadId, half, tarball.subarray(half))).statusCode).toBe(
		204,
	);
	return {
		uploadId,
		manifest: build.manifest,
		signature: build.signature,
		tarball,
	};
}

describe("access", () => {
	test("everything needs a session; a mutation needs the CSRF token too", async () => {
		await boot();
		expect(
			(await get("neoUpdate.get", undefined, { cookie: "" })).statusCode,
		).toBe(401);
		expect(
			(await post("neoUpdate.discard", {}, { cookie: "" })).statusCode,
		).toBe(401);
		expect(
			(await post("neoUpdate.discard", {}, { "x-neo-csrf": "nope" }))
				.statusCode,
		).toBe(403);
		expect(
			(await put("a".repeat(32), 0, Buffer.alloc(1), { cookie: "" }))
				.statusCode,
		).toBe(401);
		expect(
			(await put("a".repeat(32), 0, Buffer.alloc(1), { "x-neo-csrf": "nope" }))
				.statusCode,
		).toBe(403);
		expect(
			(
				await put("a".repeat(32), 0, Buffer.alloc(1), {
					origin: "https://evil.test",
				})
			).statusCode,
		).toBe(403);
	});

	test("with the updates feature off (Settings on) nothing is there: no procedure, no upload route, no service", async () => {
		await boot(["home", "settings"]);
		expect((await get("neoUpdate.get")).statusCode).toBe(503);
		expect(
			errorOf(
				await post("neoUpdate.upload.begin", { fileName: NAME, sizeBytes: 5 }),
			).message,
		).toContain("not enabled");
		expect((await put("a".repeat(32), 0, Buffer.alloc(1))).statusCode).toBe(
			404,
		);
	});

	test("on a host that cannot update itself the state says so and an upload is refused", async () => {
		await boot(["updates"], false);
		expect(
			data<{ available: boolean }>(await get("neoUpdate.get")).available,
		).toBe(false);
		expect(
			errorOf(
				await post("neoUpdate.upload.begin", { fileName: NAME, sizeBytes: 5 }),
			).message,
		).toContain("cannot update itself");
	});
});

describe("the whole way through the API", () => {
	test("upload, preview, apply with the typed version, and the audit trail", async () => {
		await boot();
		const initial = data<{
			runningVersion: string;
			runningMigrations: number;
			pending: unknown;
			releases: { version: string }[];
		}>(await get("neoUpdate.get"));
		expect(initial).toMatchObject({
			runningVersion: OLD,
			runningMigrations: 28,
			pending: null,
		});
		expect(initial.releases.map((r) => r.version)).toEqual([OLD]);

		const { uploadId, manifest, signature } = await upload();
		const status = data<{ receivedBytes: number; sizeBytes: number }>(
			await get("neoUpdate.upload.status", { uploadId }),
		);
		expect(status.receivedBytes).toBe(status.sizeBytes);

		// no sums any more: a finish without manifest and signature is not a request at all
		const old = await post("neoUpdate.upload.finish", {
			uploadId,
			sums: `${"0".repeat(64)}  ${NAME}`,
		});
		expect(old.statusCode).toBe(400);
		const finished = await post("neoUpdate.upload.finish", {
			uploadId,
			manifest,
			signature,
		});
		expect(finished.statusCode).toBe(200);
		expect(data(finished)).toMatchObject({
			version: NEW,
			arch: "amd64",
			migrations: 31,
			runningVersion: OLD,
			runningMigrations: 28,
		});
		expect(
			data<{ pending: { version: string } }>(await get("neoUpdate.get")).pending
				.version,
		).toBe(NEW);

		expect(
			errorOf(await post("neoUpdate.install", { confirm: "yes" })).message,
		).toContain("Type the version");
		expect(helperCalls).toEqual([]);

		const applied = await post("neoUpdate.install", { confirm: NEW });
		expect(applied.statusCode).toBe(200);
		expect(data(applied)).toMatchObject({
			kind: "update",
			fromVersion: OLD,
			toVersion: NEW,
			state: "preparing",
		});
		// the background steps run: copy, stage, apply
		for (let i = 0; i < 200 && helperCalls.length < 2; i += 1)
			await new Promise((r) => setTimeout(r, 10));
		expect(helperCalls.map((c) => c.op)).toEqual([
			"neo.update.stage",
			"neo.update.apply",
		]);
		for (let i = 0; i < 200; i += 1) {
			const s = data<{ active: { state: string } | null }>(
				await get("neoUpdate.get"),
			);
			if (s.active?.state === "running") break;
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(
			data<{ active: { state: string } }>(await get("neoUpdate.get")).active
				.state,
		).toBe("running");
		expect(existsSync(join(dir, "backups", `pre-update-${OLD}.db`))).toBe(true);

		const actions = db
			.select()
			.from(audit)
			.all()
			.map((r) => r.action);
		expect(actions).toEqual(
			expect.arrayContaining([
				"neo.update.upload begin",
				"neo.update.upload checked",
				"neo.update start",
				"neo.update installer started",
			]),
		);
		const history = data<{ id: string; state: string }[]>(
			await get("neoUpdate.history"),
		);
		expect(history).toHaveLength(1);
		expect(history[0]?.state).toBe("running");
	});

	test("a second upload is refused until the first is discarded", async () => {
		await boot();
		await upload();
		const again = await post("neoUpdate.upload.begin", {
			fileName: NAME,
			sizeBytes: 5,
		});
		expect(again.statusCode).toBe(409);
		expect((await post("neoUpdate.discard", {})).statusCode).toBe(200);
		expect(
			(await post("neoUpdate.upload.begin", { fileName: NAME, sizeBytes: 5 }))
				.statusCode,
		).toBe(200);
	});

	test("hostile upload input is refused by the schema", async () => {
		await boot();
		for (const fileName of ["../x.tar.gz", "a/b", ".hidden", "x\ny"])
			expect(
				(await post("neoUpdate.upload.begin", { fileName, sizeBytes: 5 }))
					.statusCode,
				fileName,
			).toBe(400);
		expect(
			(
				await post("neoUpdate.upload.begin", {
					fileName: NAME,
					sizeBytes: 2 ** 40,
				})
			).statusCode,
		).toBe(400);
		expect((await post("neoUpdate.install", {})).statusCode).toBe(400);
		expect(
			(await post("neoUpdate.rollback", { confirm: "x" })).statusCode,
		).toBe(400);
	});

	test("chunk errors: wrong offset 409 with the true count, too big 413, missing headers 400", async () => {
		await boot();
		const begun = await post("neoUpdate.upload.begin", {
			fileName: NAME,
			sizeBytes: 3000,
		});
		const { uploadId } = data<{ uploadId: string }>(begun);
		const bytes = Buffer.alloc(1000, 7);
		expect((await put(uploadId, 0, bytes)).statusCode).toBe(204);
		const wrongOffset = await put(uploadId, 0, bytes);
		expect(wrongOffset.statusCode).toBe(409);
		expect(wrongOffset.json()).toEqual({ receivedBytes: 1000 });
		expect((await put(uploadId, 1000, Buffer.alloc(3000))).statusCode).toBe(
			413,
		);
		expect((await put("b".repeat(32), 0, bytes)).statusCode).toBe(404);
		expect((await put("../etc", 0, bytes)).statusCode).toBe(404);
		const noOffset = await app.inject({
			method: "PUT",
			url: `${NEO_UPDATE.PATH}${uploadId}`,
			headers: {
				origin: ORIGIN,
				cookie,
				"x-neo-csrf": csrf,
				"content-type": "application/octet-stream",
			},
			payload: bytes,
		});
		expect(noOffset.statusCode).toBe(400);
	});

	test("the log of a run is empty until the installer has written one", async () => {
		await boot();
		const missing = await get("neoUpdate.log", { id: "0123456789abcdef" });
		expect(missing.statusCode).toBe(404);
	});
});
