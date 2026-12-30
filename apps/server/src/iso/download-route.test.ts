import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { createIsoDownloadJob } from "../jobs/kinds/iso-download.js";
import type { JobImpl } from "../jobs/service.js";
import { JobService } from "../jobs/service.js";
import { DownloadError } from "./download.js";

// 2b.2 at the HTTP boundary: the download and NAS procedures with the mock host, a fake fetch and a temporary NAS root.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

let dir: string;
let nasRoot: string;
let app: FastifyInstance;
let cookie: string;
let csrf: string;
let fetchCalls: URL[] = [];
let fetchFails: string | null = null;
let auditRows: () => Array<{ action: string; target: string | null }>;
const cleanup: Array<() => Promise<void> | void> = [];

async function boot(features: string[]) {
	dir = mkdtempSync(join(tmpdir(), "neo-dlroute-"));
	nasRoot = join(realpathSync(dir), "mnt");
	mkdirSync(join(nasRoot, "share"), { recursive: true });
	writeFileSync(join(nasRoot, "share", "debian.iso"), "x");
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	const host = createHost(
		{ NEO_HOST: "mock" },
		{ mockHelper: { mountRoot: nasRoot } },
	);
	const jobs = new JobService({
		db,
		root: join(dir, "jobs"),
		clock: () => T0,
		mode: "in-process",
		host,
	});
	app = await createApp({
		db,
		auth,
		host,
		clock: () => T0,
		uploads: { dir: join(dir, "uploads") },
		storage: { mountRoot: nasRoot, statusMaxAgeMs: 0 },
		services: { jobs },
		config: {
			origins: [ORIGIN],
			features: features as never,
			version: "9.9.9",
			cookieSecure: "false",
		},
	});
	// The app registered the real job; the fake fetch replaces it so that no test touches the network.
	jobs.register(
		createIsoDownloadJob({
			fetch: async (url, file, opts) => {
				fetchCalls.push(url);
				if (fetchFails) throw new DownloadError(fetchFails);
				writeFileSync(file, Buffer.alloc(2048, 1));
				opts.onProgress(2048, 2048);
				return { bytes: 2048, sha256: "c".repeat(64), lastModified: null };
			},
		}) as JobImpl<unknown>,
	);
	auditRows = () => db.select().from(audit).all();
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
	// The NAS folder lives on a mounted share: add one (the mock helper keeps it as the folder `share` below nasRoot).
	if (features.includes("settings.storage")) {
		const added = await call("storage.mounts.add", {
			spec: {
				name: "share",
				server: "nas.lan",
				export: "/volume1/neo",
				version: "3",
				readOnly: false,
			},
			purposes: ["iso"],
		});
		if (added.statusCode !== 200) throw new Error(added.body);
	}
}

beforeEach(() => {
	fetchCalls = [];
	fetchFails = null;
});
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const call = (
	path: string,
	body: unknown,
	method: "POST" | "GET" = "POST",
	withSession = true,
) =>
	app.inject({
		method,
		url:
			method === "GET"
				? `/trpc/${path}${body === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(body))}`}`
				: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			...(withSession ? { cookie, "x-neo-csrf": csrf } : {}),
			...(method === "POST" ? { "content-type": "application/json" } : {}),
		},
		payload: method === "POST" ? JSON.stringify(body) : undefined,
	});
const data = <T>(res: { json(): unknown }) =>
	(res.json() as { result: { data: T } }).result.data;
const neoCode = (res: { json(): unknown }) =>
	(res.json() as { error?: { data?: { neoCode?: string } } }).error?.data
		?.neoCode;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function finished(jobId: string) {
	for (let i = 0; i < 100; i++) {
		const job = data<{ state: string; message: string }>(
			await call("jobs.get", { id: jobId }, "GET"),
		);
		if (job.state !== "running" && job.state !== "queued") return job;
		await sleep(20);
	}
	throw new Error("job did not finish");
}

const FEATURES = [
	"machines",
	"machines.iso-url",
	"machines.iso-nas",
	"settings.storage",
];
const download = (over: Record<string, unknown> = {}) =>
	call("iso.download", {
		url: "https://203.0.113.50/debian.iso",
		name: "debian.iso",
		allowLan: false,
		...over,
	});

describe("iso.download", () => {
	test("needs its feature", async () => {
		await boot(["machines"]);
		expect(neoCode(await download())).toBe("UNAVAILABLE");
		expect(fetchCalls).toHaveLength(0);
	});

	test("needs a session", async () => {
		await boot(FEATURES);
		const res = await call(
			"iso.download",
			{ url: "https://203.0.113.50/x.iso", name: "x.iso", allowLan: false },
			"POST",
			false,
		);
		expect(res.statusCode).toBe(401);
	});

	test("downloads into the library and says nothing of the address in the audit trail", async () => {
		await boot(FEATURES);
		const res = await download({
			url: "https://203.0.113.50/debian.iso?token=s3cret",
		});
		expect(res.statusCode, res.body).toBe(200);
		const { jobId } = data<{ jobId: string }>(res);
		expect((await finished(jobId)).state).toBe("succeeded");
		const images = data<
			Array<{ name: string; pool: string; sizeBytes: number }>
		>(await call("iso.list", undefined, "GET"));
		expect(images.find((i) => i.name === "debian.iso")).toMatchObject({
			pool: "neo-iso",
			sizeBytes: 2048,
		});
		expect(String(fetchCalls[0])).toBe(
			"https://203.0.113.50/debian.iso?token=s3cret",
		);
		const rows = auditRows();
		expect(
			rows.some(
				(r) => r.action === "iso.download" && r.target === "debian.iso",
			),
		).toBe(true);
		expect(JSON.stringify(rows)).not.toMatch(/s3cret|203\.0\.113/);
	});

	test.each([
		["loopback", "http://127.0.0.1/x.iso"],
		["loopback in IPv6", "http://[::1]/x.iso"],
		["mapped loopback", "http://[::ffff:127.0.0.1]/x.iso"],
		["the metadata address", "http://169.254.169.254/latest/meta-data/"],
		["decimal loopback", "http://2130706433/x.iso"],
		["a private address", "http://192.168.1.10/x.iso"],
		["a shared address", "http://100.64.0.1/x.iso"],
		["a user name and password", "https://user:pw@203.0.113.50/x.iso"],
	])("refuses %s before any job exists", async (_what, url) => {
		await boot(FEATURES);
		const res = await download({ url });
		expect(neoCode(res)).toBe("INVALID");
		expect(fetchCalls).toHaveLength(0);
		expect(data<unknown[]>(await call("jobs.list", {}, "GET"))).toHaveLength(0);
	});

	test("a LAN address is allowed with allowLan, loopback never", async () => {
		await boot(FEATURES);
		const lan = await download({
			url: "http://192.168.1.10/x.iso",
			allowLan: true,
		});
		expect(lan.statusCode, lan.body).toBe(200);
		expect((await finished(data<{ jobId: string }>(lan).jobId)).state).toBe(
			"succeeded",
		);
		expect(
			neoCode(
				await download({
					url: "http://127.0.0.1/y.iso",
					name: "y.iso",
					allowLan: true,
				}),
			),
		).toBe("INVALID");
		expect(
			neoCode(
				await download({
					url: "http://169.254.169.254/",
					name: "z.iso",
					allowLan: true,
				}),
			),
		).toBe("INVALID");
	});

	test("a name that is in the library is CONFLICT", async () => {
		await boot(FEATURES);
		const res = await download({ name: "virtio-win-0.1.266.iso" });
		expect(neoCode(res)).toBe("CONFLICT");
		expect(fetchCalls).toHaveLength(0);
	});

	test("hostile names and addresses are refused by the schema", async () => {
		await boot(FEATURES);
		for (const bad of [
			{ name: "../x.iso" },
			{ name: "a b.iso" },
			{ name: ".hidden" },
			{ url: "ftp://203.0.113.50/x.iso" },
			{ url: "file:///etc/passwd" },
			{ url: `https://203.0.113.50/${"a".repeat(2100)}` },
			{ sha256: "nothex" },
		])
			expect((await download(bad)).statusCode, JSON.stringify(bad)).toBe(400);
		expect(fetchCalls).toHaveLength(0);
	});

	test("a failed download is a failed job with the reason and no image", async () => {
		await boot(FEATURES);
		fetchFails = "Checksum mismatch: expected a, got b";
		const { jobId } = data<{ jobId: string }>(
			await download({ sha256: "a".repeat(64) }),
		);
		const job = await finished(jobId);
		expect(job.state).toBe("failed");
		expect(job.message).toContain("Checksum mismatch");
		const images = data<Array<{ name: string }>>(
			await call("iso.list", undefined, "GET"),
		);
		expect(images.some((i) => i.name === "debian.iso")).toBe(false);
	});
});

describe("iso.nas", () => {
	const SHARE = { mount: "share", folder: "", includeSubfolders: false };

	test("needs its feature", async () => {
		await boot(["machines"]);
		expect(neoCode(await call("iso.nas.get", undefined, "GET"))).toBe(
			"UNAVAILABLE",
		);
	});

	test("starts empty, sets a folder on a share, lists its images, removes it again", async () => {
		await boot(FEATURES);
		expect(data(await call("iso.nas.get", undefined, "GET"))).toEqual({
			mount: null,
			folder: "",
			includeSubfolders: false,
		});
		const set = await call("iso.nas.set", SHARE);
		expect(set.statusCode, set.body).toBe(200);
		expect(data(await call("iso.nas.get", undefined, "GET"))).toEqual(SHARE);
		const listed = await call("iso.list", undefined, "GET");
		expect(listed.statusCode, listed.body).toBe(200);
		const images =
			data<Array<{ name: string; pool: string; folder: null }>>(listed);
		expect(
			images.filter((i) => i.pool === "neo-nas" && i.name === "debian.iso"),
		).toHaveLength(1);
		expect(auditRows().some((r) => r.action === "iso.nas.set")).toBe(true);
		expect(
			data(
				await call("iso.nas.set", {
					mount: null,
					folder: "",
					includeSubfolders: false,
				}),
			),
		).toEqual({ mount: null, folder: "", includeSubfolders: false });
		const after = data<Array<{ pool: string }>>(
			await call("iso.list", undefined, "GET"),
		);
		expect(after.some((i) => i.pool === "neo-nas")).toBe(false);
	});

	test("with subfolders, images of a subfolder carry their folder and their own pool", async () => {
		await boot(FEATURES);
		mkdirSync(join(nasRoot, "share", "linux"));
		writeFileSync(join(nasRoot, "share", "linux", "alpine.iso"), "x");
		const set = await call("iso.nas.set", {
			...SHARE,
			includeSubfolders: true,
		});
		expect(set.statusCode, set.body).toBe(200);
		const images = data<
			Array<{ name: string; pool: string; folder: string | null }>
		>(await call("iso.list", undefined, "GET"));
		const alpine = images.find((i) => i.name === "alpine.iso");
		expect(alpine?.folder).toBe("linux");
		expect(alpine?.pool).toMatch(/^neo-nas-[0-9a-f]{8}$/);
	});

	test.each([
		{ mount: "ghost", folder: "" },
		{ mount: "share", folder: "missing" },
		{ mount: "share", folder: "../x" },
		{ mount: "share", folder: "/etc" },
		{ mount: "share", folder: "a/../b" },
		{ mount: "../share", folder: "" },
		{ path: "/mnt/neo/share" },
	])("the setting %j is refused and changes nothing", async (bad) => {
		await boot(FEATURES);
		const res = await call("iso.nas.set", { includeSubfolders: false, ...bad });
		expect(res.statusCode).not.toBe(200);
		expect(data(await call("iso.nas.get", undefined, "GET"))).toEqual({
			mount: null,
			folder: "",
			includeSubfolders: false,
		});
	});

	test("shares, browse and refresh", async () => {
		await boot(FEATURES);
		const shares = data<Array<{ spec: { name: string } }>>(
			await call("iso.nas.shares", undefined, "GET"),
		);
		expect(shares.map((s) => s.spec.name)).toEqual(["share"]);
		const ok = await call("iso.nas.browse", { name: "share", rel: "" }, "GET");
		expect(data<Array<{ name: string }>>(ok).map((e) => e.name)).toEqual([
			"debian.iso",
		]);
		for (const rel of ["..", "../..", "/etc", "a/../.."])
			expect(
				(await call("iso.nas.browse", { name: "share", rel }, "GET"))
					.statusCode,
			).not.toBe(200);
		expect((await call("iso.nas.refresh", undefined)).statusCode).toBe(200);
	});
});
