import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, createMockHelperHandle } from "@neo/host";
import type { FeatureId, Machine } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, job } from "../db/schema.js";
import { createVmStore } from "../maintenance/vm-store.js";
import { createVulnStore } from "../vulns/store.js";
import { type FakeTrivy, makeFakeTrivy } from "../vulns/test-support.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const VM_ID = "7d6f3c0e-8a52-4f0e-9a3b-0c1d2e3f4a5b";
const ALL: FeatureId[] = ["updates", "machines", "terminal", "terminal.vms"];
const DPKG = Buffer.from(
	"Package: openssl\nStatus: install ok installed\nVersion: 3.0.1-1\nArchitecture: amd64\n\n",
);

let dir: string;
let fake: FakeTrivy;
const cleanup: Array<() => Promise<void> | void> = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-vulns-router-"));
	fake = makeFakeTrivy(join(dir, "bin"));
	fake.setVersion(T0 - 3_600_000);
	vi.stubEnv("NEO_TRIVY_BIN", fake.bin);
	vi.stubEnv("NEO_TRIVY_CACHE", join(dir, "cache"));
	vi.stubEnv("NEO_TMP", join(dir, "scratch"));
});
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
});

async function setup(opts: { features?: FeatureId[] } = {}) {
	const db = openDb(":memory:");
	runMigrations(db);
	const clock = { t: T0 };
	const auth = createAuth(db, { now: () => clock.t });
	const helper = createMockHelperHandle({
		now: () => clock.t,
		apt: { manual: true },
	});
	const machines = [
		{
			id: VM_ID,
			name: "dev-vm",
			state: "running",
			os: { family: "linux", label: "Debian" },
			ip: "192.168.1.50",
		} as Machine,
	];
	const app = await createApp({
		db,
		auth,
		host: { ...createHost({ NEO_HOST: "mock" }), helper },
		clock: () => clock.t,
		services: {
			machines: {
				list: () => machines,
				get: async () => ({ nics: [] }),
				start: () => {},
				stop: () => {},
				subscribe: () => () => {},
				events: new EventEmitter(),
			} as never,
		},
		config: {
			origins: [ORIGIN],
			features: opts.features ?? ALL,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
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
	const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	const csrf = login.json().result.data.csrfToken as string;
	// the dev VM was looked into once: its os-release, package list and one waiting update
	createVmStore(db).put({
		machineId: VM_ID,
		collectedAt: T0,
		dataAt: T0,
		status: "ok",
		reason: null,
		osRelease: { ID: "debian", VERSION_ID: "13" },
		listsAgeMs: 1000,
		updates: [
			{
				name: "openssl",
				from: "3.0.1-1",
				to: "3.0.2-1",
				origin: "Debian-Security:13/stable-security",
				security: true,
				sizeBytes: 1,
				restarts: null,
			},
		] as never,
		rebootRequired: false,
		dpkgStatus: DPKG,
	});
	return { app, db, cookie, csrf, clock, store: createVulnStore(db) };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const mutate = (
	c: Ctx,
	path: string,
	body: unknown,
	over: { cookie?: string | null } = {},
) =>
	c.app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			...(over.cookie === null ? {} : { cookie: over.cookie ?? c.cookie }),
			"x-neo-csrf": c.csrf,
			"content-type": "application/json",
		},
		payload: JSON.stringify(body),
	});
const query = (c: Ctx, path: string, input?: unknown, cookie?: string | null) =>
	c.app.inject({
		method: "GET",
		url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
		headers: cookie === null ? {} : { cookie: cookie ?? c.cookie },
	});
const data = (r: { json(): { result: { data: unknown } } }) =>
	r.json().result.data;

const finding = (over: Record<string, unknown> = {}) => ({
	pkg: "openssl",
	installed: "3.0.1-1",
	fixed: "3.0.2-1",
	cve: "CVE-2026-0001",
	severity: "high" as const,
	status: "fixed" as const,
	...over,
});
const HOST = { kind: "host" as const, ref: "host" };
const VM = { kind: "vm" as const, ref: VM_ID };

type Rows = {
	groups: Array<{
		tier: string;
		rows: Array<{
			cve: string;
			targetName: string;
			ignored: boolean;
			ignoreNote: string | null;
		}>;
	}>;
};
const flat = (d: unknown) => (d as Rows).groups.flatMap((g) => g.rows);
const auditsOf = (c: Ctx, prefix: string) =>
	c.db
		.select()
		.from(audit)
		.all()
		.filter((a) => a.action.startsWith(prefix));

describe("access", () => {
	test("the updates feature off answers 503, a call without a session 401, for every procedure", async () => {
		const off = await setup({
			features: ["machines", "terminal", "terminal.vms"],
		});
		expect((await query(off, "maintenance.vulns.list", {})).statusCode).toBe(
			503,
		);
		expect((await query(off, "maintenance.scan.status")).statusCode).toBe(503);
		const c = await setup();
		for (const [path, input] of [
			["maintenance.vulns.list", {}],
			[
				"maintenance.vulns.detail",
				{ cve: "CVE-2026-1", kind: "host", ref: "host" },
			],
			["maintenance.scan.status", undefined],
		] as const)
			expect((await query(c, path, input, null)).statusCode, path).toBe(401);
		for (const [path, body] of [
			[
				"maintenance.vulns.ignore",
				{ kind: "host", ref: "host", cve: "CVE-2026-1" },
			],
			[
				"maintenance.vulns.unignore",
				{ kind: "host", ref: "host", cve: "CVE-2026-1" },
			],
			["maintenance.scan.run", {}],
			["maintenance.image.check", { ref: "nginx:1.25" }],
		] as const)
			expect(
				(await mutate(c, path, body, { cookie: null })).statusCode,
				path,
			).toBe(401);
	});

	test("ignore needs only a session (no 12 h rule)", async () => {
		const c = await setup();
		c.store.replaceFindings(HOST, [finding()], T0);
		c.clock.t += 13 * 60 * 60 * 1000; // past the old 12 h window
		const r = await mutate(c, "maintenance.vulns.ignore", {
			...HOST,
			cve: "CVE-2026-0001",
		});
		expect(r.statusCode).toBe(200);
	});
});

describe("list and detail", () => {
	test("list groups the findings by tier, and detail gives the fix state from the waiting updates", async () => {
		const c = await setup();
		c.store.replaceFindings(HOST, [finding()], T0);
		c.store.replaceFindings(VM, [finding({ cve: "CVE-2026-0002" })], T0);
		const list = data(await query(c, "maintenance.vulns.list", {})) as Rows;
		expect(list.groups.map((g) => g.tier)).toEqual([
			"public",
			"public-access",
			"lan",
			"tailnet",
			"internal",
		]);
		const where = (cve: string) =>
			list.groups.find((g) => g.rows.some((r) => r.cve === cve))?.tier;
		// the host answers on the LAN; a NAT VM with no routes does not reach beyond the host
		expect(where("CVE-2026-0001")).toBe("lan");
		expect(where("CVE-2026-0002")).toBe("internal");

		const d = data(
			await query(c, "maintenance.vulns.detail", {
				cve: "CVE-2026-0002",
				...VM,
			}),
		) as {
			fix: { kind: string };
			target: { tier: string; name: string };
			alsoOn: Array<{ name: string }>;
		};
		expect(d.fix.kind).toBe("apt-waiting");
		expect(d.target).toMatchObject({ tier: "internal", name: "dev-vm" });
		expect(d.alsoOn).toEqual([]);
	});

	test("list takes the filters; unknown fields and bad values are refused", async () => {
		const c = await setup();
		c.store.replaceFindings(
			HOST,
			[finding({ severity: "low", fixed: null, status: "affected" })],
			T0,
		);
		expect(
			flat(data(await query(c, "maintenance.vulns.list", { fixOnly: false }))),
		).toHaveLength(1);
		expect(
			flat(data(await query(c, "maintenance.vulns.list", {}))),
		).toHaveLength(0);
		expect(
			flat(
				data(
					await query(c, "maintenance.vulns.list", {
						fixOnly: false,
						severities: ["critical"],
					}),
				),
			),
		).toHaveLength(0);
		expect(
			(await query(c, "maintenance.vulns.list", { extra: 1 })).statusCode,
		).toBe(400);
		expect(
			(await query(c, "maintenance.vulns.list", { severities: ["nope"] }))
				.statusCode,
		).toBe(400);
	});

	test("detail of a finding that does not exist, and of a malformed id", async () => {
		const c = await setup();
		const detail = (input: unknown) =>
			query(c, "maintenance.vulns.detail", input);
		expect((await detail({ cve: "CVE-2026-0001", ...HOST })).statusCode).toBe(
			404,
		);
		expect((await detail({ cve: "<script>", ...HOST })).statusCode).toBe(400);
		expect(
			(await detail({ cve: "CVE-2026-0001", kind: "neo", ref: "x" }))
				.statusCode,
		).toBe(400);
	});
});

describe("ignore and unignore", () => {
	test("ignoring hides the finding, is audited, and unignoring brings it back", async () => {
		const c = await setup();
		c.store.replaceFindings(HOST, [finding()], T0);
		const r = await mutate(c, "maintenance.vulns.ignore", {
			...HOST,
			cve: "CVE-2026-0001",
			note: "  not reachable  ",
		});
		expect(r.statusCode).toBe(200);
		expect(flat(data(await query(c, "maintenance.vulns.list", {})))).toEqual(
			[],
		);
		expect(
			flat(
				data(await query(c, "maintenance.vulns.list", { showIgnored: true })),
			),
		).toMatchObject([
			{ cve: "CVE-2026-0001", ignored: true, ignoreNote: "not reachable" },
		]);

		expect(
			(
				await mutate(c, "maintenance.vulns.unignore", {
					...HOST,
					cve: "CVE-2026-0001",
				})
			).statusCode,
		).toBe(200);
		expect(
			flat(data(await query(c, "maintenance.vulns.list", {}))).map(
				(x) => x.cve,
			),
		).toEqual(["CVE-2026-0001"]);

		const audits = auditsOf(c, "maintenance.");
		expect(audits.map((a) => [a.action, a.target])).toEqual([
			["maintenance.vuln.ignore", "host:host"],
			["maintenance.vuln.ignore", "host:host"],
		]);
		expect(audits.map((a) => (a.detail as { action: string }).action)).toEqual([
			"ignore",
			"unignore",
		]);
	});

	test("an unknown finding, a finding that is not ignored, a bad note and extra fields are refused", async () => {
		const c = await setup();
		c.store.replaceFindings(HOST, [finding()], T0);
		const ignore = (extra: Record<string, unknown>) =>
			mutate(c, "maintenance.vulns.ignore", {
				...HOST,
				cve: "CVE-2026-0001",
				...extra,
			});
		expect((await ignore({ cve: "CVE-2026-7777" })).statusCode).toBe(404);
		expect(
			(
				await mutate(c, "maintenance.vulns.unignore", {
					...HOST,
					cve: "CVE-2026-0001",
				})
			).statusCode,
		).toBe(404);
		expect((await ignore({ note: "a\u0000b" })).statusCode).toBe(400);
		expect((await ignore({ note: "x".repeat(301) })).statusCode).toBe(400);
		expect((await ignore({ extra: 1 })).statusCode).toBe(400);
		expect(auditsOf(c, "maintenance.")).toEqual([]);
	});
});

describe("scan.status and scan.run", () => {
	test("status before any run: the database is fine, there is no last run", async () => {
		const c = await setup();
		const s = data(await query(c, "maintenance.scan.status")) as {
			db: { state: string };
			lastRun: unknown;
			active: unknown;
		};
		expect(s.db.state).toBe("ok");
		expect(s.lastRun).toBeNull();
		expect(s.active).toBeNull();
	});

	test("run scans the named target, audits it, and status then shows its findings (not as the scan line)", async () => {
		const c = await setup();
		const r = await mutate(c, "maintenance.scan.run", { targets: [VM] });
		expect(r.statusCode).toBe(200);
		const started = data(r) as {
			jobId: string;
			queued: boolean;
			withDbUpdate: boolean;
		};
		expect(started).toMatchObject({ queued: false, withDbUpdate: false });
		// the scan line is the newest scan over every target: a scan of one target does not replace it
		await vi.waitFor(async () => {
			const s = data(await query(c, "maintenance.scan.status")) as {
				lastRun: unknown;
				findings: number;
				active: unknown;
				failures: unknown[];
				notCovered: unknown[];
			};
			expect(s).toMatchObject({
				lastRun: null,
				active: null,
				failures: [],
				notCovered: [],
			});
			expect(s.findings).toBeGreaterThan(0);
		});
		const list = data(
			await query(c, "maintenance.vulns.list", { fixOnly: false }),
		) as Rows;
		expect(flat(list).length).toBeGreaterThan(0);
		expect(fake.calls().filter((l) => l.startsWith("rootfs"))).toHaveLength(1);
		const audits = auditsOf(c, "maintenance.scan");
		expect(audits).toHaveLength(1);
		expect(audits[0]?.detail).toMatchObject({
			targets: 1,
			withDbUpdate: false,
		});
	});

	test("an unknown target is refused before anything starts", async () => {
		const c = await setup();
		const r = await mutate(c, "maintenance.scan.run", {
			targets: [{ kind: "vm", ref: "99999999-9999-4999-8999-999999999999" }],
		});
		expect(r.statusCode).toBe(404);
		expect(c.db.select().from(job).all()).toHaveLength(0);
		expect(auditsOf(c, "maintenance.scan")).toEqual([]);
	});

	test("a database that is too old is updated first", async () => {
		fake.setVersion(T0 - 9 * DAY);
		const c = await setup();
		const r = data(
			await mutate(c, "maintenance.scan.run", { targets: [VM] }),
		) as { jobId: string; withDbUpdate: boolean };
		expect(r.withDbUpdate).toBe(true);
		await vi.waitFor(() =>
			expect(
				c.db
					.select()
					.from(job)
					.all()
					.map((j) => j.kind),
			).toEqual(["vuln.db.update", "vuln.scan"]),
		);
		await vi.waitFor(() =>
			expect(fake.calls().slice(0, 2)).toEqual([
				"image --download-db-only",
				"image --download-java-db-only",
			]),
		);
	});

	test("without the scanner the answer says to run the installer, and nothing starts", async () => {
		rmSync(fake.bin);
		const c = await setup();
		const r = await mutate(c, "maintenance.scan.run", { targets: [VM] });
		expect(r.statusCode).toBe(503);
		expect(JSON.stringify(r.json())).toContain(
			"Scanner not installed; run the installer",
		);
		expect(c.db.select().from(job).all()).toHaveLength(0);
		const s = data(await query(c, "maintenance.scan.status")) as {
			db: { state: string };
		};
		expect(s.db.state).toBe("not-installed");
	});
});

describe("image.check", () => {
	test("an image neod does not know is refused before anything starts, and the digest is not an input", async () => {
		const c = await setup();
		expect(
			(await mutate(c, "maintenance.image.check", { ref: "nginx:1.25" }))
				.statusCode,
		).toBe(404);
		expect(
			(
				await mutate(c, "maintenance.image.check", {
					ref: "nginx:1.25",
					digest: `sha256:${"a".repeat(64)}`,
				})
			).statusCode,
		).toBe(400);
		expect(c.db.select().from(job).all()).toHaveLength(0);
		expect(auditsOf(c, "maintenance.image")).toEqual([]);
	});
});

describe("the badge", () => {
	test("carries the public findings with a fix next to the security targets", async () => {
		const c = await setup();
		c.store.replaceFindings(HOST, [finding()], T0);
		// the host answers on the LAN: not public, nothing counts
		expect(data(await query(c, "maintenance.badge"))).toMatchObject({
			vulns: 0,
		});
	});
});
