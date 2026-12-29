import { EventEmitter } from "node:events";
import {
	createHost,
	createMockHelperHandle,
	createMockTerminal,
	type RunScriptOptions,
	type TerminalDriver,
} from "@neo/host";
import type { FeatureId, Machine } from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import {
	type FakeAnthropic,
	startFakeAnthropic,
} from "../../../../tests/support/fake-anthropic/server.js";
import { knownDevice, sessionCookieOf } from "../../test/signin.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { CHANGELOG_SCRIPT } from "../changelogs/debian.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, job } from "../db/schema.js";
import { answerWith, SECURITY_SIMULATE } from "../maintenance/test-answers.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const VM_ID = "7d6f3c0e-8a52-4f0e-9a3b-0c1d2e3f4a5b";
const ALL: FeatureId[] = ["updates", "machines", "terminal", "terminal.vms"];

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	options: { features?: FeatureId[]; key?: string | undefined } = {},
) {
	const fake: FakeAnthropic = await startFakeAnthropic();
	cleanup.push(() => fake.close());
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
			os: { family: "linux", label: "Debian" },
			state: "running",
			ip: "192.168.1.50",
		} as Machine,
	];
	let changelogCalls = 0;
	const terminal = {
		...createMockTerminal(() => clock.t),
		async runScript(o: RunScriptOptions) {
			if (o.script === CHANGELOG_SCRIPT) {
				changelogCalls += 1;
				const [nonce, ...names] = o.args ?? [];
				for (const name of names) {
					o.onLine?.(`== neo-${nonce} package ${name}`);
					o.onLine?.(`${name} (9.9) stable; urgency=high`);
					o.onLine?.("");
					o.onLine?.(`  * change in ${name}`);
					o.onLine?.("");
					o.onLine?.(" -- A <a@example.org>  Mon, 01 Jan 2026 00:00:00 +0000");
					o.onLine?.(`== neo-${nonce} end`);
				}
				o.onLine?.(`== neo-${nonce} done`);
				return { code: 0, stdout: "", stderr: "" };
			}
			for (const line of answerWith({ simulate: SECURITY_SIMULATE }).split(
				"\n",
			))
				o.onLine?.(line);
			return { code: 0, stdout: "", stderr: "" };
		},
	} as TerminalDriver;
	db.$client
		.prepare(
			"insert into vm_terminal_target (machine_uuid, machine_name, user, port, enrolled_at, host_key_alias) values (?, ?, 'user', 22, 1, ?)",
		)
		.run(VM_ID, "dev-vm", "alias-dev-vm");
	const key = "key" in options ? options.key : "sk-ant-test";
	const app = await createApp({
		db,
		auth,
		host: { ...createHost({ NEO_HOST: "mock" }), helper, terminal },
		clock: () => clock.t,
		assistant: { apiKey: () => key, baseURL: `${fake.url}/v1` },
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
			features: options.features ?? ALL,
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
	return {
		app,
		db,
		fake,
		cookie,
		csrf,
		clock,
		changelogCalls: () => changelogCalls,
	};
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const mutate = (
	c: Ctx,
	path: string,
	body: unknown,
	cookie: string | null = c.cookie,
) =>
	c.app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		headers: {
			origin: ORIGIN,
			...(cookie === null ? {} : { cookie }),
			"x-neo-csrf": c.csrf,
			"content-type": "application/json",
		},
		payload: JSON.stringify(body),
	});

const query = (
	c: Ctx,
	path: string,
	input?: unknown,
	cookie: string | null = c.cookie,
) =>
	c.app.inject({
		method: "GET",
		url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
		headers: cookie === null ? {} : { cookie },
	});

const data = <T = unknown>(r: { json(): { result: { data: unknown } } }) =>
	r.json().result.data as T;

const REPORT = {
	risk: "high",
	summary: "The schema changes.",
	breaking: ["A migration cannot be undone."],
	actions: ["Back up first."],
	sources: [{ url: "https://example.org/notes", note: "notes" }],
};
const submit = {
	type: "tool_use" as const,
	name: "submit_report",
	input: REPORT,
};

/** The VM has to be collected before it has waiting updates. */
const collectVm = (c: Ctx) =>
	mutate(c, "maintenance.vm.collect", { machineId: VM_ID });

const waitJob = async (c: Ctx, id: string) => {
	for (let i = 0; i < 300; i++) {
		const row = c.db.select().from(job).where(eq(job.id, id)).get();
		if (
			row &&
			["succeeded", "failed", "cancelled", "interrupted"].includes(row.state)
		)
			return row;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("the job did not end");
};

describe("maintenance.changelogs", () => {
	test("the updates feature off answers UNAVAILABLE, and a call without a session is refused", async () => {
		const off = await setup({
			features: ["machines", "terminal", "terminal.vms"],
		});
		expect((await query(off, "maintenance.changelogs.status")).statusCode).toBe(
			503,
		);
		expect(
			(await mutate(off, "maintenance.changelogs.run", { groups: "pending" }))
				.statusCode,
		).toBe(503);
		const c = await setup();
		expect(
			(await query(c, "maintenance.changelogs.list", undefined, null))
				.statusCode,
		).toBe(401);
		expect(
			(await query(c, "maintenance.changelogs.groups", undefined, null))
				.statusCode,
		).toBe(401);
	});

	test("status shows the key, the model, the default schedule and no run", async () => {
		const c = await setup();
		const status = data<Record<string, unknown>>(
			await query(c, "maintenance.changelogs.status"),
		);
		expect(status).toMatchObject({
			keyAvailable: true,
			model: "claude-sonnet-5-6",
			schedule: { enabled: true, weekday: "sun", time: "06:00" },
			running: null,
			monthMicros: 0,
		});
		expect(typeof status.nextRunAt).toBe("number");
		const none = await setup({ key: undefined });
		expect(
			data<{ keyAvailable: boolean }>(
				await query(none, "maintenance.changelogs.status"),
			).keyAvailable,
		).toBe(false);
	});

	test("groups, estimate, run: a report is made, the audit row carries the estimate, nothing secret is in it", async () => {
		const c = await setup();
		await collectVm(c);
		const groups = data<
			Array<{ kind: string; name: string; current: unknown }>
		>(await query(c, "maintenance.changelogs.groups"));
		expect(groups.find((g) => g.kind === "vm")).toMatchObject({
			name: "dev-vm",
			current: null,
		});

		const estimate = data<{
			groups: number;
			micros: number;
			model: string;
			searches: number;
		}>(
			await query(c, "maintenance.changelogs.estimate", { groups: "pending" }),
		);
		expect(estimate.groups).toBeGreaterThanOrEqual(1);
		expect(estimate.micros).toBeGreaterThan(30_000 - 1);
		expect(c.fake.requests()).toHaveLength(0);

		c.fake.script([{ content: [submit] }]);
		const run = await mutate(c, "maintenance.changelogs.run", {
			groups: "pending",
		});
		expect(run.statusCode, run.body).toBe(200);
		const started = data<{ id: string; kind: string }>(run);
		expect(started.kind).toBe("changelog.run");
		const done = await waitJob(c, started.id);
		expect(done.state).toBe("succeeded");

		const reports = data<
			Array<{
				id: string;
				risk: string;
				status: string;
				title: string;
				jobId: string;
			}>
		>(await query(c, "maintenance.changelogs.list"));
		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatchObject({
			risk: "high",
			status: "ok",
			title: "dev-vm: 2 Debian packages",
			jobId: started.id,
		});
		const one = data<{ breaking: string[]; sources: unknown[] }>(
			await query(c, "maintenance.changelogs.get", { id: reports[0]?.id }),
		);
		expect(one.breaking).toEqual(["A migration cannot be undone."]);
		expect(one.sources).toEqual([
			{ url: "https://example.org/notes", note: "notes" },
		]);

		const rows = c.db
			.select()
			.from(audit)
			.all()
			.filter((a) => a.action === "maintenance.changelog.run");
		expect(rows).toHaveLength(1);
		expect(JSON.stringify(rows[0]?.detail)).toContain("estimateMicros");
		expect(JSON.stringify(rows[0])).not.toContain("sk-ant-test");
		// the groups view now points at the report
		const after = data<
			Array<{ kind: string; current: { risk: string } | null }>
		>(await query(c, "maintenance.changelogs.groups"));
		expect(after.find((g) => g.kind === "vm")?.current?.risk).toBe("high");
		// the changelog collected for the estimate was used for the run
		expect(c.changelogCalls()).toBe(1);
		// the month's cost shows in the status
		const status = data<{ monthMicros: number }>(
			await query(c, "maintenance.changelogs.status"),
		);
		expect(status.monthMicros).toBeGreaterThan(0);
	});

	test("run refuses without a key, for a target with nothing waiting, and with unknown fields", async () => {
		const none = await setup({ key: undefined });
		await collectVm(none);
		const noKey = await mutate(none, "maintenance.changelogs.run", {
			groups: "pending",
		});
		expect(noKey.statusCode).toBe(503);
		expect(noKey.body).toMatch(/Set up the Assistant's API key/);
		expect(none.db.select().from(job).all()).toHaveLength(0);

		const c = await setup();
		await collectVm(c);
		const gone = await mutate(c, "maintenance.changelogs.run", {
			groups: [{ kind: "vm", ref: "11111111-1111-4111-8111-111111111111" }],
		});
		expect(gone.statusCode).toBe(404);
		const extra = await mutate(c, "maintenance.changelogs.run", {
			groups: "pending",
			cmd: "x",
		});
		expect(extra.statusCode).toBe(400);
		const empty = await mutate(c, "maintenance.changelogs.run", { groups: [] });
		expect(empty.statusCode).toBe(400);
		expect(c.db.select().from(job).all()).toHaveLength(0);
	});

	test("a second run while one is going is refused", async () => {
		const c = await setup();
		await collectVm(c);
		const hold = c.fake.holdNext();
		c.fake.script([{ content: [submit] }]);
		const first = await mutate(c, "maintenance.changelogs.run", {
			groups: "pending",
		});
		expect(first.statusCode).toBe(200);
		const second = await mutate(c, "maintenance.changelogs.run", {
			groups: "pending",
		});
		expect(second.statusCode).toBe(409);
		expect(
			data<{ running: { jobId: string } | null }>(
				await query(c, "maintenance.changelogs.status"),
			).running?.jobId,
		).toBe(data<{ id: string }>(first).id);
		hold.release();
		await waitJob(c, data<{ id: string }>(first).id);
	});

	test("get answers NOT_FOUND for an unknown report; the schedule can be read and changed with a fresh login", async () => {
		const c = await setup();
		expect(
			(await query(c, "maintenance.changelogs.get", { id: "nope" })).statusCode,
		).toBe(404);
		const set = await mutate(c, "maintenance.changelogs.schedule.set", {
			enabled: true,
			weekday: "mon",
			time: "07:30",
		});
		expect(set.statusCode, set.body).toBe(200);
		expect(data(await query(c, "maintenance.changelogs.schedule.get"))).toEqual(
			{ enabled: true, weekday: "mon", time: "07:30" },
		);
		expect(
			c.db
				.select()
				.from(audit)
				.all()
				.some((a) => a.action === "maintenance.changelog.schedule"),
		).toBe(true);
		for (const bad of [
			{ enabled: true, weekday: "funday", time: "07:30" },
			{ enabled: true, weekday: "mon", time: "25:00" },
			{ enabled: true, weekday: "mon", time: "07:30", extra: 1 },
		])
			expect(
				(await mutate(c, "maintenance.changelogs.schedule.set", bad))
					.statusCode,
			).toBe(400);
	});
});
