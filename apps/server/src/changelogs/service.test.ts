import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type RunScriptOptions } from "@neo/host";
import type {
	AptPackage,
	ChangelogReport,
	JobView,
	Machine,
	OverviewRow,
} from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	type FakeAnthropic,
	type FakeBlock,
	startFakeAnthropic,
} from "../../../../tests/support/fake-anthropic/server.js";
import { createUsage } from "../assistant/usage.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createChangelogRunJob } from "../jobs/kinds/changelog-run.js";
import { JobService } from "../jobs/service.js";
import { createAnalyzer } from "./analyze.js";
import { CHANGELOG_SCRIPT } from "./debian.js";
import { NO_VERSIONS, OCI_VERSION } from "./images.js";
import { type Changelogs, createChangelogs } from "./service.js";
import { createReportStore, REPORT_KEEP_MS } from "./store.js";

const T0 = 1_800_000_000_000;
const VM_ID = "7d6f3c0e-8a52-4f0e-9a3b-0c1d2e3f4a5b";

const closers: Array<() => unknown> = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const pkg = (
	name: string,
	to: string,
	over: Partial<AptPackage> = {},
): AptPackage => ({
	name,
	from: "1.0",
	to,
	origin: "Debian:13/stable",
	security: false,
	sizeBytes: null,
	restarts: null,
	...over,
});

const row = (
	over: Partial<OverviewRow> & Pick<OverviewRow, "kind" | "ref" | "name">,
): OverviewRow => ({
	summary: "x",
	state: "updates",
	exposure: "lan",
	updates: null,
	reason: null,
	action: null,
	...over,
});

const REPORT = {
	risk: "low",
	summary: "Nothing restarts.",
	breaking: [],
	actions: ["Install."],
	sources: [],
};
const submit = (input: Record<string, unknown> = REPORT): FakeBlock => ({
	type: "tool_use",
	name: "submit_report",
	input,
});

interface Rig {
	svc: Changelogs;
	jobs: JobService;
	fake: FakeAnthropic;
	db: ReturnType<typeof openDb>;
	clock: { t: number };
	rows: { current: OverviewRow[] };
	scripts: RunScriptOptions[];
	images: {
		local: Record<string, string>;
		remote: Record<string, string> | Error;
	};
	store: ReturnType<typeof createReportStore>;
	/** Runs the job to its end. */
	run(
		spec: Parameters<Changelogs["runNow"]>[0],
	): Promise<{ view: JobView; log: string }>;
}

async function setup(opts: { key?: string | undefined } = {}): Promise<Rig> {
	const fake = await startFakeAnthropic();
	closers.push(() => fake.close());
	const db = openDb(":memory:");
	closers.push(() => db.$client.close());
	runMigrations(db);
	const dir = mkdtempSync(join(tmpdir(), "neo-changelogs-"));
	closers.push(() => rmSync(dir, { recursive: true, force: true }));
	const clock = { t: T0 };
	const jobs = new JobService({
		db,
		root: dir,
		clock: () => clock.t,
		mode: "in-process",
		host: createHost({ NEO_HOST: "mock" }),
	});
	const usage = createUsage(db, () => clock.t);
	const key = "key" in opts ? opts.key : "sk-test";
	const rows = { current: [] as OverviewRow[] };
	const scripts: RunScriptOptions[] = [];
	const images = {
		local: {} as Record<string, string>,
		remote: {} as Record<string, string> | Error,
	};
	const store = createReportStore(db);
	const svc = createChangelogs({
		db,
		clock: () => clock.t,
		store,
		analyzer: createAnalyzer({
			apiKey: () => key,
			model: () => "claude-sonnet-5-5",
			usage,
			baseURL: `${fake.url}/v1`,
			maxRetries: 0,
		}),
		model: () => "claude-sonnet-5-5",
		usage,
		jobs,
		overviewRows: async () => rows.current,
		terminal: {
			async runScript(o: RunScriptOptions) {
				scripts.push(o);
				expect(o.script).toBe(CHANGELOG_SCRIPT);
				const [nonce, ...names] = o.args ?? [];
				for (const name of names) {
					o.onLine?.(`== neo-${nonce} package ${name}`);
					for (const line of [
						`${name} (9.9) stable; urgency=low`,
						"",
						`  * change in ${name}`,
						"",
						" -- A <a@example.org>  Mon, 01 Jan 2026 00:00:00 +0000",
						"",
						`${name} (1.0) stable; urgency=low`,
						"",
						"  * already installed",
					])
						o.onLine?.(line);
					o.onLine?.(`== neo-${nonce} end`);
				}
				o.onLine?.(`== neo-${nonce} done`);
				return { code: 0, stdout: "", stderr: "" };
			},
		},
		machines: () => [{ id: VM_ID, name: "dev-vm" } as Machine],
		images: {
			localLabels: async () => images.local,
			remoteLabels: async () => {
				if (images.remote instanceof Error) throw images.remote;
				return images.remote;
			},
		},
		zone: () => "UTC",
	});
	jobs.register(
		createChangelogRunJob(() => ({ run: (ctx) => svc.run(ctx) })) as never,
	);
	return {
		svc,
		jobs,
		fake,
		db,
		clock,
		rows,
		scripts,
		images,
		store,
		async run(spec) {
			// Each run is a minute after the one before: the list is newest first.
			clock.t += 60_000;
			const started = await svc.runNow(spec);
			await jobs.ended(started.id);
			return {
				view: jobs.get(started.id) as JobView,
				log: jobs.logLines(started.id, 0, 10_000, true).lines.join("\n"),
			};
		},
	};
}

const vmRow = (packages: AptPackage[] = [pkg("curl", "2.0")]) =>
	row({ kind: "vm", ref: VM_ID, name: "dev-vm", updates: packages });
const hostRow = (packages: AptPackage[] = [pkg("apt", "3.0")]) =>
	row({ kind: "host", ref: "host", name: "neo-host", updates: packages });

describe("the changelog run", () => {
	test("pending reads every group without a report for its current update set, and only those", async () => {
		const r = await setup();
		r.rows.current = [hostRow(), vmRow()];
		r.fake.script([
			{ content: [submit()] },
			{ content: [submit({ ...REPORT, risk: "none" })] },
		]);
		const first = await r.run("pending");
		expect(first.view.state).toBe("succeeded");
		expect(first.view.result).toMatchObject({
			ok: 2,
			failed: 0,
			incomplete: 0,
		});
		expect(r.fake.requests()).toHaveLength(2);
		const reports = r.svc.list();
		expect(reports.map((x) => x.title).sort()).toEqual([
			"dev-vm: 1 Debian package",
			"neo-host: 1 Debian package",
		]);
		expect(
			reports.every((x) => x.status === "ok" && x.jobId === first.view.id),
		).toBe(true);
		expect(first.log).toMatch(/== neo-host: 1 Debian package ==/);
		expect(first.log).toMatch(/Read 1 text, \d+ KB/);
		expect(first.log).toMatch(/claude-sonnet-5-5: \d+ in, \d+ out/);

		// Nothing changed: no model call.
		const second = await r.run("pending");
		expect(second.log).toMatch(/Nothing to read: every group has a report/);
		expect(r.fake.requests()).toHaveLength(2);

		// One package of the host got a new version: that group is pending again, the VM's is not.
		r.rows.current = [hostRow([pkg("apt", "3.1")]), vmRow()];
		r.fake.script([{ content: [submit()] }]);
		await r.run("pending");
		expect(r.fake.requests()).toHaveLength(3);
		expect(r.svc.list()).toHaveLength(3);
		expect(JSON.stringify(r.fake.requests()[2]?.body)).toContain(
			"apt 1.0 -> 3.1",
		);
	});

	test("the groups view shows each group's current report; force makes another one, a named group without force keeps its report", async () => {
		const r = await setup();
		r.rows.current = [vmRow()];
		r.fake.script([{ content: [submit()] }]);
		await r.run("pending");
		const [group] = await r.svc.groups();
		expect(group).toMatchObject({
			kind: "vm",
			ref: VM_ID,
			name: "dev-vm",
			current: { risk: "low", status: "ok" },
		});

		const kept = await r.run([{ kind: "vm", ref: VM_ID }]);
		expect(kept.log).toMatch(/a report exists already/);
		expect(r.svc.list()).toHaveLength(1);

		r.fake.script([{ content: [submit({ ...REPORT, risk: "medium" })] }]);
		await r.run([{ kind: "vm", ref: VM_ID, force: true }]);
		expect(r.svc.list().map((x) => x.risk)).toEqual(["medium", "low"]);
		// the newest report is the group's current one
		expect((await r.svc.groups())[0]?.current?.risk).toBe("medium");

		const gone = await r.run([
			{ kind: "vm", ref: "11111111-1111-4111-8111-111111111111" },
		]);
		expect(gone.log).toMatch(/Skipped vm:1111.* no waiting updates/);
	});

	test("an image that changed only by digest gets a no-versions report without a model call; an unreadable registry gives a failed one", async () => {
		const r = await setup();
		const image = (ref: string) =>
			row({
				kind: "image",
				ref,
				name: ref,
				updates: {
					ref,
					localDigest: "sha256:a",
					remoteDigest: `sha256:${"b".repeat(64)}`,
					checkedAt: 1,
					error: null,
					usedBy: ["web"],
					containers: 1,
				},
			});
		r.rows.current = [image("nginx:1.27")];
		const done = await r.run("pending");
		expect(done.view.result).toMatchObject({ none: 1, costMicros: 0 });
		expect(r.fake.requests()).toHaveLength(0);
		expect(r.svc.list()[0]).toMatchObject({
			status: "no-versions",
			risk: "unknown",
			summary: NO_VERSIONS,
			title: "nginx:1.27 (digest only)",
			model: null,
			costMicros: 0,
		});
		// covered: not read again
		await r.run("pending");
		expect(r.svc.list()).toHaveLength(1);

		r.rows.current = [image("broken:1")];
		r.images.remote = new Error("the registry's rate limit");
		await r.run("pending");
		expect(r.svc.list()[0]).toMatchObject({
			status: "failed",
			risk: "unknown",
			summary: "couldn't read the new image: the registry's rate limit",
		});
		expect(r.fake.requests()).toHaveLength(0);
		// a failed report does not cover the update set: the next run tries again
		r.images.remote = { [OCI_VERSION]: "2.0" };
		r.images.local = { [OCI_VERSION]: "1.0" };
		r.fake.script([{ content: [submit()] }]);
		await r.run("pending");
		expect(r.svc.list()[0]).toMatchObject({
			status: "ok",
			title: "broken:1 1.0 → 2.0",
		});
		expect(r.fake.requests()).toHaveLength(1);
	});

	test("a model that gives no report is stored as incomplete with the reason, and is tried again next time", async () => {
		const r = await setup();
		r.rows.current = [vmRow()];
		r.fake.script([
			{ content: [{ type: "text", text: "no" }], stopReason: "refusal" },
		]);
		const done = await r.run("pending");
		expect(done.view.state).toBe("succeeded");
		expect(r.svc.list()[0]).toMatchObject({
			status: "incomplete",
			risk: "unknown",
			summary: "The model declined to read this changelog",
		});
		r.fake.script([{ content: [submit()] }]);
		await r.run("pending");
		expect(r.svc.list().map((x) => x.status)).toEqual(["ok", "incomplete"]);
	});

	test("the cost of a report is what the model call cost, and the month shows it", async () => {
		const r = await setup();
		r.rows.current = [vmRow()];
		r.fake.script([
			{
				content: [submit()],
				usage: {
					input_tokens: 1000,
					output_tokens: 500,
					cache_creation_input_tokens: 0,
					cache_read_input_tokens: 0,
				},
			},
		]);
		await r.run("pending");
		expect(r.svc.list()[0]?.costMicros).toBe(2000 + 5000);
		expect(r.svc.status().monthMicros).toBe(7000);
		expect(r.svc.status()).toMatchObject({
			keyAvailable: true,
			model: "claude-sonnet-5-5",
			running: null,
		});
	});

	test("the estimate reads the text but calls nothing; the run after it does not collect again", async () => {
		const r = await setup();
		r.rows.current = [vmRow([pkg("curl", "2.0"), pkg("zlib", "2.0")])];
		const estimate = await r.svc.estimate("pending");
		expect(estimate).toMatchObject({
			groups: 1,
			withoutModel: 0,
			model: "claude-sonnet-5-5",
			searches: 3,
		});
		expect(estimate.textBytes).toBeGreaterThan(500);
		// text/4 tokens at $2 per million, 1500 output tokens at $10 per million, 3 searches at $0.01
		expect(estimate.micros).toBe(
			Math.ceil(estimate.textBytes / 4) * 2 + 1500 * 10 + 3 * 10_000,
		);
		expect(r.fake.requests()).toHaveLength(0);
		expect(r.scripts).toHaveLength(1);
		r.fake.script([{ content: [submit()] }]);
		await r.run("pending");
		expect(r.scripts).toHaveLength(1);
		// a group that needs no model call is counted apart and costs nothing
		r.rows.current = [
			row({
				kind: "image",
				ref: "nginx:1",
				name: "nginx:1",
				updates: {
					ref: "nginx:1",
					localDigest: null,
					remoteDigest: `sha256:${"c".repeat(64)}`,
					checkedAt: 1,
					error: null,
					usedBy: [],
					containers: 1,
				},
			}),
		];
		expect(await r.svc.estimate("pending")).toMatchObject({
			groups: 1,
			withoutModel: 1,
			micros: 0,
			searches: 0,
		});
	});

	test("only one run at a time, and no run without a key", async () => {
		const r = await setup();
		r.rows.current = [vmRow()];
		const hold = r.fake.holdNext();
		r.fake.script([{ content: [submit()] }]);
		const first = await r.svc.runNow("pending");
		await expect(r.svc.runNow("pending")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(r.svc.status().running).toEqual({ jobId: first.id });
		hold.release();
		await r.jobs.ended(first.id);
		expect(r.svc.status().running).toBeNull();

		const none = await setup({ key: undefined });
		none.rows.current = [vmRow()];
		expect(none.svc.available()).toBe(false);
		await expect(none.svc.runNow("pending")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: "Set up the Assistant's API key",
		});
		expect(none.svc.status().keyAvailable).toBe(false);
	});

	test("attention: a high-risk report is a warning while it still matches the waiting updates", async () => {
		const r = await setup();
		r.rows.current = [vmRow()];
		r.fake.script([
			{
				content: [
					submit({ ...REPORT, risk: "high", summary: "The schema changes." }),
				],
			},
		]);
		await r.run("pending");
		expect(r.svc.attention()).toEqual([
			{
				id: `maintenance-changelog:vm:${VM_ID}`,
				level: "warn",
				title: "High-risk changes in waiting updates for dev-vm",
				detail: "The schema changes.",
				href: "/maintenance/changelogs",
			},
		]);
		// other risks are no warning
		r.rows.current = [vmRow([pkg("curl", "2.1")])];
		await r.svc.refresh();
		// the waiting updates moved on: the old report no longer applies
		expect(r.svc.attention()).toEqual([]);
		r.fake.script([{ content: [submit({ ...REPORT, risk: "medium" })] }]);
		await r.run("pending");
		expect(r.svc.attention()).toEqual([]);
	});

	test("reports older than 180 days are removed when a run ends", async () => {
		const r = await setup();
		r.rows.current = [];
		r.store.put({
			targetKind: "host",
			targetRef: "host",
			title: "old",
			updateHash: "x",
			status: "ok",
			risk: "low",
			summary: "old",
			breaking: [],
			actions: [],
			sources: [],
			read: { items: 0, bytes: 0, notes: [] },
			model: null,
			inputTokens: 0,
			outputTokens: 0,
			webSearches: 0,
			webFetches: 0,
			costMicros: 0,
			createdAt: T0 - REPORT_KEEP_MS - 1,
			jobId: null,
		});
		const done = await r.run("pending");
		expect(done.log).toMatch(/Removed 1 report older than 180 days/);
		expect(r.svc.list()).toEqual([]);
	});

	test("what is read from the VM is fenced data in the prompt, with the hash-free title in the report", async () => {
		const r = await setup();
		r.rows.current = [vmRow()];
		r.fake.script([{ content: [submit()] }]);
		await r.run("pending");
		const body = JSON.stringify(r.fake.requests()[0]?.body.messages);
		expect(body).toContain("<changelog source=");
		expect(body).toContain("change in curl");
		expect(body).not.toContain("already installed");
		const report = r.svc.list()[0] as ChangelogReport;
		expect(report.read.items).toBe(1);
		expect(report.read.bytes).toBeGreaterThan(10);
	});
});
