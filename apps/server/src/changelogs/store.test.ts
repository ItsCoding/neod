import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createReportStore, type NewReport, REPORT_KEEP_MS } from "./store.js";

const opened: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.$client.close();
});

function setup() {
	const db = openDb(":memory:");
	opened.push(db);
	runMigrations(db);
	return { db, store: createReportStore(db) };
}

const report = (over: Partial<NewReport> = {}): NewReport => ({
	targetKind: "vm",
	targetRef: "11111111-1111-4111-8111-111111111111",
	title: "debian-dev: 4 packages",
	updateHash: "a".repeat(64),
	status: "ok",
	risk: "low",
	summary: "Nothing restarts.",
	breaking: ["one"],
	actions: ["two"],
	sources: [{ url: "https://example.org/x", note: "notes" }],
	read: { items: 4, bytes: 1000, notes: ["GitHub rate limit; skipped"] },
	model: "claude-sonnet-5-5",
	inputTokens: 10,
	outputTokens: 20,
	webSearches: 1,
	webFetches: 2,
	costMicros: 12345,
	createdAt: 1000,
	jobId: "job1",
	...over,
});

describe("report store", () => {
	test("put returns the report with an id, and get reads every column back", () => {
		const { store } = setup();
		const put = store.put(report());
		expect(put.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(store.get(put.id)).toEqual(put);
		expect(put).toMatchObject({
			breaking: ["one"],
			sources: [{ url: "https://example.org/x", note: "notes" }],
			read: { items: 4, bytes: 1000, notes: ["GitHub rate limit; skipped"] },
			costMicros: 12345,
			jobId: "job1",
		});
		expect(store.get("nope")).toBeNull();
	});

	test("latest is the newest report of the target, byHash the newest of that update set", () => {
		const { store } = setup();
		store.put(report({ createdAt: 1000, updateHash: "h1", summary: "old" }));
		store.put(report({ createdAt: 2000, updateHash: "h2", summary: "new" }));
		store.put(report({ createdAt: 3000, updateHash: "h1", summary: "again" }));
		store.put(report({ targetRef: "other", createdAt: 9000 }));
		expect(store.latest("vm", report().targetRef)?.summary).toBe("again");
		expect(store.byHash("vm", report().targetRef, "h2")?.summary).toBe("new");
		expect(store.byHash("vm", report().targetRef, "h1")?.summary).toBe("again");
		expect(store.byHash("vm", report().targetRef, "h3")).toBeNull();
		expect(store.byHash("image", report().targetRef, "h1")).toBeNull();
		expect(store.latest("host", "host")).toBeNull();
	});

	test("list is newest first and honours the limit", () => {
		const { store } = setup();
		for (const at of [1, 3, 2]) store.put(report({ createdAt: at }));
		expect(store.list().map((r) => r.createdAt)).toEqual([3, 2, 1]);
		expect(store.list(2).map((r) => r.createdAt)).toEqual([3, 2]);
	});

	test("prune deletes reports older than the cut and keeps the rest", () => {
		const { store } = setup();
		const now = 400 * 86_400_000;
		store.put(report({ createdAt: now - REPORT_KEEP_MS - 1 }));
		store.put(report({ createdAt: now - REPORT_KEEP_MS }));
		store.put(report({ createdAt: now }));
		expect(store.prune(now - REPORT_KEEP_MS)).toBe(1);
		expect(store.list()).toHaveLength(2);
		expect(REPORT_KEEP_MS).toBe(180 * 86_400_000);
	});
});
