import type { VulnDetail, VulnFinding, VulnScanTarget } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createVulnStore, DAY_MS } from "./store.js";

const opened: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.$client.close();
});
function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	opened.push(db);
	return { db, store: createVulnStore(db) };
}

const finding = (over: Partial<VulnFinding> = {}): VulnFinding => ({
	pkg: "openssl",
	installed: "3.0.1-1",
	fixed: "3.0.2-1",
	cve: "CVE-2026-0001",
	severity: "high",
	status: "fixed",
	...over,
});
const HOST = { kind: "host", ref: "host" } as const;
const VM = { kind: "vm", ref: "11111111-1111-4111-8111-111111111111" } as const;
const IMG = { kind: "image", ref: "nginx:1.25" } as const;

describe("replaceFindings", () => {
	test("inserts, keeps firstSeen, updates the rest and deletes what is no longer reported", () => {
		const { store } = setup();
		const first = store.replaceFindings(
			HOST,
			[
				finding(),
				finding({ pkg: "libc6", cve: "CVE-2026-0002", severity: "low" }),
			],
			1000,
		);
		expect(first.added.map((a) => a.cve)).toEqual([
			"CVE-2026-0001",
			"CVE-2026-0002",
		]);
		expect(first.fixed).toEqual([]);

		const second = store.replaceFindings(
			HOST,
			[
				finding({ installed: "3.0.1-2", fixed: null, status: "affected" }),
				finding({ pkg: "curl", cve: "CVE-2026-0003", severity: "critical" }),
			],
			5000,
		);
		expect(second.added).toEqual([
			{ pkg: "curl", cve: "CVE-2026-0003", severity: "critical" },
		]);
		expect(second.fixed).toEqual([
			{ pkg: "libc6", cve: "CVE-2026-0002", severity: "low" },
		]);

		const rows = store.list({ targetKind: "host" });
		expect(rows.map((r) => [r.pkg, r.cve])).toEqual([
			["curl", "CVE-2026-0003"],
			["openssl", "CVE-2026-0001"],
		]);
		const openssl = rows.find((r) => r.pkg === "openssl");
		expect(openssl).toMatchObject({
			firstSeen: 1000,
			lastSeen: 5000,
			installed: "3.0.1-2",
			fixed: null,
			status: "affected",
		});
		expect(rows.find((r) => r.pkg === "curl")?.firstSeen).toBe(5000);
	});

	test("one target's scan leaves the other targets alone", () => {
		const { store } = setup();
		store.replaceFindings(HOST, [finding()], 1);
		store.replaceFindings(VM, [finding()], 1);
		store.replaceFindings(HOST, [], 2);
		expect(store.list().map((r) => r.targetKind)).toEqual(["vm"]);
	});

	test("the same package and id twice in one report is one row", () => {
		const { store } = setup();
		const r = store.replaceFindings(
			HOST,
			[finding({ installed: "1" }), finding({ installed: "2" })],
			1,
		);
		expect(r.added).toHaveLength(1);
		expect(store.list()).toHaveLength(1);
		expect(store.list()[0]?.installed).toBe("2");
	});

	test("the same id in two packages is two rows", () => {
		const { store } = setup();
		store.replaceFindings(
			HOST,
			[finding({ pkg: "libssl3" }), finding({ pkg: "openssl" })],
			1,
		);
		expect(store.list()).toHaveLength(2);
	});

	test("an empty report deletes everything of the target", () => {
		const { store } = setup();
		store.replaceFindings(IMG, [finding()], 1);
		const r = store.replaceFindings(IMG, [], 2);
		expect(r.fixed).toHaveLength(1);
		expect(store.list()).toEqual([]);
	});
});

describe("list", () => {
	function seeded() {
		const s = setup();
		s.store.replaceFindings(
			HOST,
			[
				finding({ cve: "CVE-2026-0001", severity: "medium" }),
				finding({
					pkg: "curl",
					cve: "CVE-2026-0002",
					severity: "critical",
					fixed: null,
					status: "will_not_fix",
				}),
			],
			1,
		);
		s.store.replaceFindings(
			IMG,
			[finding({ pkg: "zlib", cve: "CVE-2026-0001", severity: "medium" })],
			1,
		);
		return s;
	}

	test("most severe first", () => {
		const { store } = seeded();
		expect(store.list().map((r) => r.severity)).toEqual([
			"critical",
			"medium",
			"medium",
		]);
	});

	test("filters: fix, severity, target, id", () => {
		const { store } = seeded();
		expect(store.list({ hasFix: true }).map((r) => r.pkg)).toEqual([
			"openssl",
			"zlib",
		]);
		expect(store.list({ severities: ["critical"] }).map((r) => r.cve)).toEqual([
			"CVE-2026-0002",
		]);
		expect(store.list({ targetKind: "image" })).toHaveLength(1);
		expect(store.list({ targetRef: "nginx:1.25" })).toHaveLength(1);
		expect(store.list({ cve: "CVE-2026-0001" })).toHaveLength(2);
	});

	test("ignored findings are left out unless asked for, and carry their note", () => {
		const { store } = seeded();
		store.ignore(HOST, "CVE-2026-0002", "not reachable", 10);
		expect(store.list().map((r) => r.cve)).not.toContain("CVE-2026-0002");
		const all = store.list({ showIgnored: true });
		const ignored = all.find((r) => r.cve === "CVE-2026-0002");
		expect(ignored).toMatchObject({
			ignored: true,
			ignoreNote: "not reachable",
		});
		expect(all.filter((r) => r.ignored)).toHaveLength(1);
	});

	test("an ignore is per target: the same id elsewhere stays visible", () => {
		const { store } = seeded();
		store.ignore(HOST, "CVE-2026-0001", null, 10);
		const visible = store.list().filter((r) => r.cve === "CVE-2026-0001");
		expect(visible.map((r) => r.targetKind)).toEqual(["image"]);
	});

	test("unignore brings it back and says whether there was one", () => {
		const { store } = seeded();
		store.ignore(HOST, "CVE-2026-0002", null, 10);
		expect(store.unignore(HOST, "CVE-2026-0002")).toBe(true);
		expect(store.unignore(HOST, "CVE-2026-0002")).toBe(false);
		expect(store.list().map((r) => r.cve)).toContain("CVE-2026-0002");
	});

	test("an ignore survives a rescan and a vanished finding", () => {
		const { store } = seeded();
		store.ignore(HOST, "CVE-2026-0002", "x", 10);
		store.replaceFindings(HOST, [], 20);
		store.replaceFindings(
			HOST,
			[finding({ pkg: "curl", cve: "CVE-2026-0002", severity: "critical" })],
			30,
		);
		expect(store.list().map((r) => r.cve)).not.toContain("CVE-2026-0002");
		expect(store.list({ showIgnored: true }).map((r) => r.cve)).toContain(
			"CVE-2026-0002",
		);
	});

	test("ignoring twice updates the note", () => {
		const { store } = seeded();
		store.ignore(HOST, "CVE-2026-0002", "a", 10);
		store.ignore(HOST, "CVE-2026-0002", "b", 11);
		expect(
			store.list({ showIgnored: true }).find((r) => r.cve === "CVE-2026-0002")
				?.ignoreNote,
		).toBe("b");
	});
});

describe("targets", () => {
	test("pruneTargets removes the findings of targets that are gone, only for the kinds named", () => {
		const { store } = setup();
		store.replaceFindings(HOST, [finding()], 1);
		store.replaceFindings(VM, [finding()], 1);
		store.replaceFindings(IMG, [finding()], 1);
		store.replaceFindings({ kind: "image", ref: "old:1" }, [finding()], 1);
		const removed = store.pruneTargets(["image"], [IMG]);
		expect(removed).toEqual([{ kind: "image", ref: "old:1" }]);
		expect(
			store
				.targets()
				.map((t) => t.kind)
				.sort(),
		).toEqual(["host", "image", "vm"]);
		expect(store.counts()).toEqual({ findings: 3, targets: 3 });
	});

	test("deleteTarget", () => {
		const { store } = setup();
		store.replaceFindings(
			VM,
			[finding(), finding({ cve: "CVE-2026-0009" })],
			1,
		);
		expect(store.deleteTarget(VM)).toBe(2);
		expect(store.counts()).toEqual({ findings: 0, targets: 0 });
	});
});

describe("details", () => {
	const detail = (over: Partial<VulnDetail> = {}): VulnDetail => ({
		cve: "CVE-2026-0001",
		title: "Buffer overflow",
		description: "x".repeat(100),
		cvssScore: 7.5,
		cvssVector: "CVSS:3.1/AV:N",
		publishedAt: 1700000000000,
		primaryUrl: "https://avd.aquasec.com/nvd/cve-2026-0001",
		references: ["https://example.com/a"],
		updatedAt: 5,
		...over,
	});

	test("round trip and replace", () => {
		const { store } = setup();
		expect(store.detail("CVE-2026-0001")).toBeNull();
		store.upsertDetail(detail());
		expect(store.detail("CVE-2026-0001")).toEqual(detail());
		store.upsertDetail(detail({ title: "New title", updatedAt: 9 }));
		expect(store.detail("CVE-2026-0001")?.title).toBe("New title");
	});

	test("prune drops the details no finding names", () => {
		const { store } = setup();
		store.replaceFindings(HOST, [finding()], 1);
		store.upsertDetail(detail());
		store.upsertDetail(detail({ cve: "CVE-2026-7777" }));
		store.prune(10);
		expect(store.detail("CVE-2026-0001")).not.toBeNull();
		expect(store.detail("CVE-2026-7777")).toBeNull();
	});
});

describe("image checks", () => {
	test("put and get by remote digest, replaced by a newer check", () => {
		const { store } = setup();
		expect(store.imageCheck.get("sha256:aaa")).toBeNull();
		store.imageCheck.put({
			remoteDigest: "sha256:aaa",
			localDigest: "sha256:old",
			checkedAt: 5,
			fixes: ["CVE-2026-0001"],
			stillAffected: ["CVE-2026-0002"],
		});
		expect(store.imageCheck.get("sha256:aaa")).toEqual({
			remoteDigest: "sha256:aaa",
			localDigest: "sha256:old",
			checkedAt: 5,
			fixes: ["CVE-2026-0001"],
			stillAffected: ["CVE-2026-0002"],
		});
		store.imageCheck.put({
			remoteDigest: "sha256:aaa",
			localDigest: "sha256:old",
			checkedAt: 9,
			fixes: [],
			stillAffected: [],
		});
		expect(store.imageCheck.get("sha256:aaa")?.fixes).toEqual([]);
	});

	test("prune drops checks older than 60 days", () => {
		const { store } = setup();
		const now = 100 * DAY_MS;
		for (const [d, at] of [
			["sha256:old", now - 61 * DAY_MS],
			["sha256:new", now - 1 * DAY_MS],
		] as const)
			store.imageCheck.put({
				remoteDigest: d,
				localDigest: null,
				checkedAt: at,
				fixes: [],
				stillAffected: [],
			});
		store.prune(now);
		expect(store.imageCheck.get("sha256:old")).toBeNull();
		expect(store.imageCheck.get("sha256:new")).not.toBeNull();
	});
});

describe("runs", () => {
	const target = (over: Partial<VulnScanTarget> = {}): VulnScanTarget => ({
		kind: "host",
		ref: "host",
		ok: true,
		error: null,
		packages: 400,
		added: 0,
		fixed: [],
		...over,
	});

	test("start, finish, newest first, lastEndedRun skips a running one", () => {
		const { store } = setup();
		store.startRun({ id: "r1", startedAt: 100, jobId: "j1" });
		store.finishRun("r1", {
			endedAt: 200,
			dbDate: 50,
			targets: [target()],
			result: "ok",
		});
		store.startRun({ id: "r2", startedAt: 300, jobId: null });
		expect(store.runs().map((r) => [r.id, r.result])).toEqual([
			["r2", "running"],
			["r1", "ok"],
		]);
		expect(store.lastEndedRun()).toMatchObject({
			id: "r1",
			dbDate: 50,
			jobId: "j1",
			targets: [target()],
		});
	});

	test("lastOkEntry is the newest successful entry of the target, whatever the later attempts did", () => {
		const { store } = setup();
		const image = { kind: "image" as const, ref: "registry:3" };
		const end = (id: string, at: number, t: VulnScanTarget) => {
			store.startRun({ id, startedAt: at, jobId: null });
			store.finishRun(id, {
				endedAt: at + 1,
				dbDate: null,
				targets: [t],
				result: t.ok ? "ok" : "failed",
			});
		};
		expect(store.lastOkEntry(image)).toBeNull();
		end("r1", 100, target({ ...image, packages: null, os: "alpine" }));
		end(
			"r2",
			200,
			target({ ...image, ok: false, error: "boom", os: undefined }),
		);
		end("r3", 300, target({ kind: "host", ref: "host" }));
		expect(store.lastOkEntry(image)).toMatchObject({ os: "alpine" });
		end("r4", 400, target({ ...image, packages: null, os: null }));
		expect(store.lastOkEntry(image)?.os).toBeNull();
	});

	test("the fixed-since list covers one day of runs and nothing older", () => {
		const { store } = setup();
		const now = 10 * DAY_MS;
		const fixed = (cve: string) => ({
			pkg: "openssl",
			cve,
			severity: "high" as const,
		});
		store.startRun({ id: "old", startedAt: now - 2 * DAY_MS, jobId: null });
		store.finishRun("old", {
			endedAt: now - 2 * DAY_MS + 1000,
			dbDate: null,
			targets: [target({ fixed: [fixed("CVE-OLD")] })],
			result: "ok",
		});
		store.startRun({ id: "recent", startedAt: now - 3600_000, jobId: null });
		store.finishRun("recent", {
			endedAt: now - 3000_000,
			dbDate: null,
			targets: [
				target({ fixed: [fixed("CVE-A")] }),
				target({ kind: "vm", ref: VM.ref, fixed: [fixed("CVE-B")] }),
			],
			result: "ok",
		});
		store.startRun({ id: "running", startedAt: now - 100, jobId: null });
		const list = store.fixedSince(now);
		expect(list.map((f) => [f.targetKind, f.cve])).toEqual([
			["host", "CVE-A"],
			["vm", "CVE-B"],
		]);
		expect(list[0]?.at).toBe(now - 3000_000);
		expect(store.fixedSince(now, 3 * DAY_MS).map((f) => f.cve)).toContain(
			"CVE-OLD",
		);
	});

	test("a damaged targets column reads as no targets", () => {
		const { store, db } = setup();
		store.startRun({ id: "r", startedAt: 1, jobId: null });
		db.$client
			.prepare("UPDATE vuln_scan_run SET targets = ? WHERE id = ?")
			.run('[{"kind":"nope"}]', "r");
		expect(store.runs()[0]?.targets).toEqual([]);
	});

	test("prune drops old runs but always keeps the newest 20", () => {
		const { store } = setup();
		const now = 400 * DAY_MS;
		for (let i = 0; i < 25; i++)
			store.startRun({
				id: `r${i}`,
				startedAt: now - (100 - i) * DAY_MS,
				jobId: null,
			});
		store.startRun({ id: "fresh", startedAt: now - 1000, jobId: null });
		store.prune(now);
		const ids = store.runs(100).map((r) => r.id);
		expect(ids).toHaveLength(20);
		expect(ids[0]).toBe("fresh");
	});
});

describe("run scope", () => {
	const entry = (over: Partial<VulnScanTarget>): VulnScanTarget => ({
		kind: "host",
		ref: "host",
		ok: true,
		error: null,
		packages: 1,
		added: 0,
		fixed: [],
		...over,
	});
	const run = (
		store: ReturnType<typeof setup>["store"],
		id: string,
		at: number,
		scope: "all" | "targets",
		targets: VulnScanTarget[],
	) => {
		store.startRun({ id, startedAt: at, jobId: null, scope });
		store.finishRun(id, {
			endedAt: at + 10,
			dbDate: null,
			targets,
			result: "ok",
		});
	};

	test("lastEndedRun(scope) skips a newer scan of a few targets", () => {
		const { store } = setup();
		run(store, "full", 100, "all", [entry({})]);
		run(store, "one", 200, "targets", [entry({})]);
		expect(store.lastEndedRun()?.id).toBe("one");
		expect(store.lastEndedRun("all")?.id).toBe("full");
		expect(store.lastEndedRun("targets")?.id).toBe("one");
	});

	test("latestAttempts: each target's newest attempt, whatever the run, so a failure stays until that target is scanned again", () => {
		const { store } = setup();
		run(store, "full", 100, "all", [
			entry({}),
			entry({ kind: "vm", ref: "v1", ok: false, error: "timeout" }),
		]);
		run(store, "one", 200, "targets", [entry({ packages: 7 })]);
		let attempts = store.latestAttempts();
		expect(attempts.get("host:host")?.packages).toBe(7);
		expect(attempts.get("vm:v1")).toMatchObject({
			ok: false,
			error: "timeout",
		});
		run(store, "vm-again", 300, "targets", [
			entry({ kind: "vm", ref: "v1", packages: 3 }),
		]);
		attempts = store.latestAttempts();
		expect(attempts.get("vm:v1")).toMatchObject({ ok: true, packages: 3 });
		// a run that has not ended does not count
		store.startRun({ id: "running", startedAt: 400, jobId: null });
		expect(store.latestAttempts().size).toBe(2);
	});

	test("lastFullRunStartedAt counts only runs over all targets", () => {
		const { store } = setup();
		expect(store.lastFullRunStartedAt()).toBeNull();
		store.startRun({ id: "a", startedAt: 100, jobId: null, scope: "all" });
		store.startRun({ id: "b", startedAt: 200, jobId: null, scope: "targets" });
		store.startRun({ id: "c", startedAt: 150, jobId: null });
		expect(store.lastFullRunStartedAt()).toBe(150);
		expect(store.runs().map((r) => [r.id, r.scope])).toEqual([
			["b", "targets"],
			["c", "all"],
			["a", "all"],
		]);
	});
});
