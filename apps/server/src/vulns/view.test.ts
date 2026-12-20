import type { AptPackage, ExposureTier, VulnFinding } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createVulnStore, DAY_MS } from "./store.js";
import { createVulnViews, type VulnViewDeps } from "./view.js";

const NOW = 1_800_000_000_000;
const VM = "11111111-1111-4111-8111-111111111111";
const REMOTE = `sha256:${"a".repeat(64)}`;

const f = (over: Partial<VulnFinding> = {}): VulnFinding => ({
	pkg: "openssl",
	installed: "3.0.1-1",
	fixed: "3.0.2-1",
	cve: "CVE-2026-0001",
	severity: "high",
	status: "fixed",
	...over,
});
const apt = (name: string, to: string): AptPackage => ({
	name,
	from: "1",
	to,
	origin: "Debian-Security:13/stable-security",
	security: true,
	sizeBytes: 1,
	restarts: null,
});

function setup(
	over: Partial<VulnViewDeps> = {},
	tiers: Record<string, ExposureTier> = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const store = createVulnStore(db);
	const deps: VulnViewDeps = {
		store,
		clock: () => NOW,
		dbStatus: async () => ({
			state: "ok",
			dbDate: NOW,
			ageDays: 0,
			message: null,
		}),
		activeJob: () => null,
		queued: () => 0,
		targetName: (kind, ref) =>
			kind === "host" ? "neo-host" : kind === "vm" ? "debian-dev" : ref,
		exposures: async (targets) =>
			new Map(
				targets
					.filter((t) => `${t.kind}:${t.ref}` in tiers)
					.map((t) => [
						`${t.kind}:${t.ref}`,
						tiers[`${t.kind}:${t.ref}`] as ExposureTier,
					]),
			),
		updatesOf: async (kind) =>
			kind === "host" ? [apt("openssl", "3.0.2-1"), apt("curl", "8")] : null,
		imageUpdate: () => null,
		localImageId: async () => "sha256:local",
		needsLogin: () => false,
		knownTargets: async () => [
			{ kind: "host", ref: "host" },
			{ kind: "vm", ref: VM },
			{ kind: "image", ref: "bad:1" },
		],
		...over,
	};
	return { store, views: createVulnViews(deps) };
}

const defaults = { fixOnly: true, severities: [], showIgnored: false };

describe("list", () => {
	function seeded() {
		const s = setup(
			{},
			{
				"host:host": "lan",
				[`vm:${VM}`]: "internal",
				"image:nginx:1": "public",
			},
		);
		s.store.replaceFindings(
			{ kind: "host", ref: "host" },
			[
				f(),
				f({
					pkg: "kernel",
					cve: "CVE-2026-0002",
					severity: "critical",
					fixed: null,
					status: "affected",
				}),
			],
			NOW - 1000,
		);
		s.store.replaceFindings(
			{ kind: "vm", ref: VM },
			[f({ cve: "CVE-2026-0003", severity: "medium" })],
			NOW - 1000,
		);
		s.store.replaceFindings(
			{ kind: "image", ref: "nginx:1" },
			[f({ pkg: "zlib", cve: "CVE-2026-0004", severity: "critical" })],
			NOW - 1000,
		);
		s.store.upsertDetail({
			cve: "CVE-2026-0004",
			title: "zlib overflow",
			description: null,
			cvssScore: 9.8,
			cvssVector: null,
			publishedAt: null,
			primaryUrl: null,
			references: [],
			updatedAt: 1,
		});
		return s;
	}

	test("always five tiers, Public first, each with its findings, the most severe first", async () => {
		const { views } = seeded();
		const v = await views.list({ ...defaults, fixOnly: false });
		expect(v.groups.map((g) => g.tier)).toEqual([
			"public",
			"public-access",
			"lan",
			"tailnet",
			"internal",
		]);
		expect(v.groups.map((g) => g.rows.map((r) => r.cve))).toEqual([
			["CVE-2026-0004"],
			[],
			["CVE-2026-0002", "CVE-2026-0001"],
			[],
			["CVE-2026-0003"],
		]);
	});

	test("rows carry the target name, the score and the title of the detail", async () => {
		const { views } = seeded();
		const row = (await views.list(defaults)).groups[0]?.rows[0];
		expect(row).toMatchObject({
			targetKind: "image",
			targetName: "nginx:1",
			score: 9.8,
			title: "zlib overflow",
			pkg: "zlib",
			ignored: false,
		});
		const host = (await views.list(defaults)).groups[2]?.rows[0];
		expect(host).toMatchObject({
			targetName: "neo-host",
			score: null,
			title: null,
		});
	});

	test("Fix available (on by default) leaves out findings without a fixed version", async () => {
		const { views } = seeded();
		const on = (await views.list(defaults)).groups.flatMap((g) =>
			g.rows.map((r) => r.cve),
		);
		expect(on).not.toContain("CVE-2026-0002");
		const off = (
			await views.list({ ...defaults, fixOnly: false })
		).groups.flatMap((g) => g.rows.map((r) => r.cve));
		expect(off).toContain("CVE-2026-0002");
	});

	test("severity filter", async () => {
		const { views } = seeded();
		const v = await views.list({
			...defaults,
			fixOnly: false,
			severities: ["critical"],
		});
		expect(v.groups.flatMap((g) => g.rows.map((r) => r.cve)).sort()).toEqual([
			"CVE-2026-0002",
			"CVE-2026-0004",
		]);
	});

	test("ignored findings are hidden until Show ignored", async () => {
		const { store, views } = seeded();
		store.ignore({ kind: "vm", ref: VM }, "CVE-2026-0003", "ok", 1);
		const hidden = (await views.list(defaults)).groups.flatMap((g) =>
			g.rows.map((r) => r.cve),
		);
		expect(hidden).not.toContain("CVE-2026-0003");
		const shown = (
			await views.list({ ...defaults, showIgnored: true })
		).groups.flatMap((g) => g.rows);
		expect(shown.find((r) => r.cve === "CVE-2026-0003")).toMatchObject({
			ignored: true,
			ignoreNote: "ok",
		});
	});

	test("a target with no known exposure is placed in LAN, never lower", async () => {
		const s = setup({}, {});
		s.store.replaceFindings({ kind: "host", ref: "host" }, [f()], NOW);
		const v = await s.views.list(defaults);
		expect(v.groups[2]?.rows).toHaveLength(1);
		expect(v.groups[4]?.rows).toHaveLength(0);
	});

	test("what the last day's scans stopped reporting is listed with the target's name", async () => {
		const { store, views } = seeded();
		store.startRun({ id: "r", startedAt: NOW - 3600_000, jobId: null });
		store.finishRun("r", {
			endedAt: NOW - 3000_000,
			dbDate: null,
			targets: [
				{
					kind: "host",
					ref: "host",
					ok: true,
					error: null,
					packages: 3,
					added: 0,
					fixed: [{ pkg: "sudo", cve: "CVE-2026-9", severity: "high" }],
				},
			],
			result: "ok",
		});
		store.startRun({ id: "old", startedAt: NOW - 3 * DAY_MS, jobId: null });
		store.finishRun("old", {
			endedAt: NOW - 3 * DAY_MS + 5,
			dbDate: null,
			targets: [
				{
					kind: "host",
					ref: "host",
					ok: true,
					error: null,
					packages: 3,
					added: 0,
					fixed: [{ pkg: "old", cve: "CVE-OLD", severity: "low" }],
				},
			],
			result: "ok",
		});
		const v = await views.list(defaults);
		expect(v.fixedSince).toEqual([
			{
				targetKind: "host",
				targetRef: "host",
				targetName: "neo-host",
				pkg: "sudo",
				cve: "CVE-2026-9",
				severity: "high",
				at: NOW - 3000_000,
			},
		]);
	});
});

describe("detail", () => {
	test("host: the fix is in the waiting updates", async () => {
		const { store, views } = setup({}, { "host:host": "lan" });
		store.replaceFindings({ kind: "host", ref: "host" }, [f()], NOW - 5000);
		store.replaceFindings({ kind: "vm", ref: VM }, [f()], NOW - 5000);
		const d = await views.detail({
			cve: "CVE-2026-0001",
			kind: "host",
			ref: "host",
		});
		expect(d).toMatchObject({
			cve: "CVE-2026-0001",
			severity: "high",
			target: { kind: "host", ref: "host", name: "neo-host", tier: "lan" },
			fix: {
				kind: "apt-waiting",
				fixedIn: "3.0.2-1",
				candidate: "3.0.2-1",
				waiting: 2,
			},
			ignored: false,
			alsoOn: [{ kind: "vm", ref: VM, name: "debian-dev" }],
			firstSeen: NOW - 5000,
			lastSeen: NOW - 5000,
		});
		expect(d.affected).toEqual([
			{
				pkg: "openssl",
				installed: "3.0.1-1",
				fixed: "3.0.2-1",
				status: "fixed",
				severity: "high",
			},
		]);
		expect(d.detail).toBeNull();
	});

	test("a VM without a collection has no candidates: not yet in Debian", async () => {
		const { store, views } = setup({}, {});
		store.replaceFindings({ kind: "vm", ref: VM }, [f()], NOW);
		const d = await views.detail({ cve: "CVE-2026-0001", kind: "vm", ref: VM });
		expect(d.fix).toEqual({ kind: "upstream-only", fixedIn: "3.0.2-1" });
	});

	test("no fixed version: no fix yet, with Trivy's status", async () => {
		const { store, views } = setup();
		store.replaceFindings(
			{ kind: "host", ref: "host" },
			[f({ fixed: null, status: "will_not_fix" })],
			NOW,
		);
		const d = await views.detail({
			cve: "CVE-2026-0001",
			kind: "host",
			ref: "host",
		});
		expect(d.fix).toEqual({ kind: "none", status: "will_not_fix" });
	});

	test("two packages with the same id: both listed, the best fix shown", async () => {
		const { store, views } = setup();
		store.replaceFindings(
			{ kind: "host", ref: "host" },
			[f({ pkg: "libssl3", fixed: "9.9-1" }), f({ pkg: "openssl" })],
			NOW,
		);
		const d = await views.detail({
			cve: "CVE-2026-0001",
			kind: "host",
			ref: "host",
		});
		expect(d.affected.map((a) => a.pkg).sort()).toEqual(["libssl3", "openssl"]);
		expect(d.fix.kind).toBe("apt-waiting");
	});

	test.each([
		[
			"not checked",
			() => null,
			{ kind: "image-unchecked", remoteDigest: REMOTE },
		],
		[
			"checked, fixed",
			(s: ReturnType<typeof setup>) =>
				s.store.imageCheck.put({
					remoteDigest: REMOTE,
					localDigest: "sha256:local",
					checkedAt: 7,
					fixes: ["CVE-2026-0001"],
					stillAffected: [],
				}),
			{ kind: "image-fixed", remoteDigest: REMOTE, checkedAt: 7 },
		],
		[
			"checked, still affected",
			(s: ReturnType<typeof setup>) =>
				s.store.imageCheck.put({
					remoteDigest: REMOTE,
					localDigest: "sha256:local",
					checkedAt: 7,
					fixes: [],
					stillAffected: ["CVE-2026-0001"],
				}),
			{ kind: "image-still", remoteDigest: REMOTE, checkedAt: 7 },
		],
	])("image, update waiting, %s", async (_name, arrange, expected) => {
		const s = setup({
			imageUpdate: () => ({ available: true, remoteDigest: REMOTE }),
		});
		s.store.replaceFindings(
			{ kind: "image", ref: "nginx:1" },
			[f({ pkg: "zlib" })],
			NOW,
		);
		arrange(s);
		const d = await s.views.detail({
			cve: "CVE-2026-0001",
			kind: "image",
			ref: "nginx:1",
		});
		expect(d.fix).toEqual(expected);
	});

	test("image: no update waiting, and one that needs a login", async () => {
		const a = setup();
		a.store.replaceFindings({ kind: "image", ref: "nginx:1" }, [f()], NOW);
		expect(
			(
				await a.views.detail({
					cve: "CVE-2026-0001",
					kind: "image",
					ref: "nginx:1",
				})
			).fix,
		).toEqual({ kind: "image-none" });
		const b = setup({
			imageUpdate: () => ({ available: true, remoteDigest: REMOTE }),
			needsLogin: () => true,
		});
		b.store.replaceFindings({ kind: "image", ref: "priv:1" }, [f()], NOW);
		expect(
			(
				await b.views.detail({
					cve: "CVE-2026-0001",
					kind: "image",
					ref: "priv:1",
				})
			).fix,
		).toEqual({ kind: "image-private" });
	});

	test("an ignored finding says so, with the note; the detail of the id comes along", async () => {
		const { store, views } = setup();
		store.replaceFindings({ kind: "host", ref: "host" }, [f()], NOW);
		store.upsertDetail({
			cve: "CVE-2026-0001",
			title: "T",
			description: "D",
			cvssScore: 7.5,
			cvssVector: "CVSS:3.1/x",
			publishedAt: 5,
			primaryUrl: "https://a.example/x",
			references: ["https://b.example/y"],
			updatedAt: 1,
		});
		store.ignore(
			{ kind: "host", ref: "host" },
			"CVE-2026-0001",
			"not reachable",
			1,
		);
		const d = await views.detail({
			cve: "CVE-2026-0001",
			kind: "host",
			ref: "host",
		});
		expect(d).toMatchObject({
			ignored: true,
			ignoreNote: "not reachable",
			detail: { title: "T", cvssScore: 7.5 },
		});
	});

	test("an unknown finding is not found", async () => {
		const { views } = setup();
		await expect(
			views.detail({ cve: "CVE-2026-0001", kind: "host", ref: "host" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("the badge and the Home item", () => {
	function seeded() {
		const s = setup(
			{},
			{
				"host:host": "lan",
				"image:pub:1": "public",
				"image:acc:1": "public-access",
				"image:int:1": "internal",
			},
		);
		s.store.replaceFindings(
			{ kind: "host", ref: "host" },
			[f({ severity: "critical" })],
			NOW,
		);
		s.store.replaceFindings(
			{ kind: "image", ref: "pub:1" },
			[
				f({ severity: "critical" }),
				f({ cve: "CVE-2026-0002", severity: "low" }),
				f({ cve: "CVE-2026-0003", fixed: null, status: "affected" }),
			],
			NOW,
		);
		s.store.replaceFindings(
			{ kind: "image", ref: "acc:1" },
			[f({ severity: "high" })],
			NOW,
		);
		s.store.replaceFindings(
			{ kind: "image", ref: "int:1" },
			[f({ severity: "critical" })],
			NOW,
		);
		return s;
	}
	test("the badge counts findings with a fix on Public and Public + Access targets only", async () => {
		expect(await seeded().views.publicFixable()).toBe(3);
	});
	test("an ignored finding is not counted", async () => {
		const s = seeded();
		s.store.ignore({ kind: "image", ref: "acc:1" }, "CVE-2026-0001", null, 1);
		expect(await s.views.publicFixable()).toBe(2);
	});
	test("the Home item names the public targets with a critical finding that has a fix", async () => {
		expect(await seeded().views.criticalPublicTargets()).toEqual(["pub:1"]);
	});
	test("nothing when there are no findings", async () => {
		const s = setup();
		expect(await s.views.publicFixable()).toBe(0);
		expect(await s.views.criticalPublicTargets()).toEqual([]);
	});
});

describe("scanStatus", () => {
	test("no run yet", async () => {
		const { views } = setup();
		expect(await views.scanStatus()).toMatchObject({
			lastRun: null,
			findings: 0,
			targets: 0,
			active: null,
			queued: 0,
		});
	});

	test("the last run with the targets that failed, their names and the package count of the targets that worked", async () => {
		const s = setup({
			activeJob: () => ({ jobId: "j1", kind: "vuln.scan" }),
			queued: () => 2,
		});
		s.store.replaceFindings({ kind: "host", ref: "host" }, [f()], NOW);
		s.store.startRun({ id: "r", startedAt: NOW - 100, jobId: "j0" });
		s.store.finishRun("r", {
			endedAt: NOW - 50,
			dbDate: NOW - DAY_MS,
			targets: [
				{
					kind: "host",
					ref: "host",
					ok: true,
					error: null,
					packages: 256,
					added: 1,
					fixed: [],
				},
				{
					kind: "vm",
					ref: VM,
					ok: true,
					error: null,
					packages: 300,
					added: 0,
					fixed: [],
				},
				{
					kind: "image",
					ref: "bad:1",
					ok: false,
					error: "The scanner failed (exit 1)",
					packages: null,
					added: 0,
					fixed: [],
				},
			],
			result: "partial",
		});
		const st = await s.views.scanStatus();
		expect(st.lastRun).toMatchObject({
			id: "r",
			result: "partial",
			dbDate: NOW - DAY_MS,
			targets: 3,
			packages: 556,
			jobId: "j0",
		});
		expect(st.failures).toEqual([
			{
				kind: "image",
				ref: "bad:1",
				name: "bad:1",
				error: "The scanner failed (exit 1)",
			},
		]);
		expect(st.notCovered).toEqual([]);
		expect(st).toMatchObject({
			active: { jobId: "j1", kind: "vuln.scan" },
			queued: 2,
			findings: 1,
			targets: 1,
		});
		expect(st.db.state).toBe("ok");
	});

	const entry = (over: Record<string, unknown>) => ({
		kind: "host" as const,
		ref: "host",
		ok: true,
		error: null,
		packages: 10,
		added: 0,
		fixed: [],
		...over,
	});
	const run = (
		store: ReturnType<typeof setup>["store"],
		id: string,
		at: number,
		scope: "all" | "targets",
		targets: ReturnType<typeof entry>[],
	) => {
		store.startRun({ id, startedAt: at, jobId: null, scope });
		store.finishRun(id, {
			endedAt: at + 10,
			dbDate: null,
			targets,
			result: "partial",
		});
	};

	test("a full run with one failure, then a scan of one target: the scan line stays the full run's and the failure stays", async () => {
		const { store, views } = setup();
		run(store, "full", NOW - 5000, "all", [
			entry({ packages: 256 }),
			entry({ kind: "vm", ref: VM, packages: 300 }),
			entry({
				kind: "image",
				ref: "bad:1",
				ok: false,
				error: "timeout",
				packages: null,
			}),
		]);
		run(store, "after-upgrade", NOW - 1000, "targets", [
			entry({ packages: 250 }),
		]);
		const st = await views.scanStatus();
		expect(st.lastRun).toMatchObject({
			id: "full",
			scope: "all",
			targets: 3,
			packages: 556,
		});
		expect(st.failures).toEqual([
			{ kind: "image", ref: "bad:1", name: "bad:1", error: "timeout" },
		]);
		// only a later successful scan of that target clears it
		run(store, "image-again", NOW - 500, "targets", [
			entry({ kind: "image", ref: "bad:1", packages: null }),
		]);
		expect((await views.scanStatus()).failures).toEqual([]);
	});

	test("a failure of a target that has failed again is the newest reason; one that is gone from the host is not shown", async () => {
		const { store, views } = setup({
			knownTargets: async () => [{ kind: "host", ref: "host" }],
		});
		run(store, "full", NOW - 5000, "all", [
			entry({ ok: false, error: "first", packages: null }),
			entry({
				kind: "vm",
				ref: VM,
				ok: false,
				error: "deleted vm",
				packages: null,
			}),
		]);
		run(store, "again", NOW - 1000, "targets", [
			entry({ ok: false, error: "second", packages: null }),
		]);
		expect((await views.scanStatus()).failures).toEqual([
			{ kind: "host", ref: "host", name: "neo-host", error: "second" },
		]);
	});

	test("what a scan covers is read once a minute, not on every poll; a new failure asks again", async () => {
		let now = NOW;
		let calls = 0;
		const { store, views } = setup({
			clock: () => now,
			knownTargets: async () => {
				calls += 1;
				return [
					{ kind: "host", ref: "host" },
					{ kind: "image", ref: "new:1" },
				];
			},
		});
		run(store, "full", NOW - 5000, "all", [
			entry({ ok: false, error: "boom", packages: null }),
		]);
		for (let i = 0; i < 5; i++)
			expect((await views.scanStatus()).failures).toHaveLength(1);
		expect(calls).toBe(1);
		// a minute later: asked again
		now = NOW + 61_000;
		await views.scanStatus();
		expect(calls).toBe(2);
		// a target that failed after the list was taken is not judged by it: the list is read again, and the failure shows
		run(store, "later", NOW + 62_000, "targets", [
			entry({
				kind: "image",
				ref: "new:1",
				ok: false,
				error: "late",
				packages: null,
			}),
		]);
		now = NOW + 63_000;
		const st = await views.scanStatus();
		expect(calls).toBe(3);
		expect(st.failures.map((x) => x.ref).sort()).toEqual(["host", "new:1"]);
	});

	test("when what a scan covers cannot be read, every failure is still shown", async () => {
		const { store, views } = setup({
			knownTargets: async () => {
				throw new Error("docker is down");
			},
		});
		run(store, "full", NOW - 5000, "all", [
			entry({ ok: false, error: "boom", packages: null }),
		]);
		expect((await views.scanStatus()).failures).toHaveLength(1);
	});

	test("targets that are not covered are listed with the reason, apart from the failures and not counted in the scan line", async () => {
		const { store, views } = setup();
		run(store, "full", NOW - 5000, "all", [
			entry({}),
			entry({
				kind: "vm",
				ref: VM,
				ok: false,
				packages: null,
				notCovered: "Ubuntu is not scanned",
			}),
		]);
		const st = await views.scanStatus();
		expect(st.notCovered).toEqual([
			{
				kind: "vm",
				ref: VM,
				name: "debian-dev",
				reason: "Ubuntu is not scanned",
			},
		]);
		expect(st.failures).toEqual([]);
		expect(st.lastRun).toMatchObject({ targets: 1, packages: 10 });
		// scanned later (the VM became Debian): the line goes
		run(store, "later", NOW - 100, "targets", [entry({ kind: "vm", ref: VM })]);
		expect((await views.scanStatus()).notCovered).toEqual([]);
	});
});
