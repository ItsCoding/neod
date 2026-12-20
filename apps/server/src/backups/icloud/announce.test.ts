import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import {
	ICLOUD_ITEM_ID,
	ICloudContent,
	ICloudDestination,
	ICloudImmich,
	ICloudNote,
	ICloudProblem,
	ICloudSkip,
	ICloudTestResult,
	type JobView,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import type { NotifyEvent } from "../../notify/service.js";
import { SecretStore } from "../../secrets/store.js";
import type { ItemsService } from "../items/service.js";
import { wireBackupItems } from "../items/wiring.js";
import {
	ANNOUNCE_BODY,
	ANNOUNCE_TITLE,
	type AnnounceResult,
	type Announcer,
	createAnnouncer,
} from "./announce.js";
import type { ICloudService } from "./service.js";
import { wireICloud } from "./wiring.js";

// The heads-up before a scheduled iCloud run: announce, wait, then start; Stop during the wait; a message that cannot be sent never
// blocks the run; the switch on the item; a run the owner starts is never announced. The wait is a fake clock the test releases.

let base: string;
let db: Db;
let jobs: JobService;
let items: ItemsService;
let icloud: ICloudService;
let order: string[];
let result: AnnounceResult;
let release: (() => void) | null;
let waitingSignal: AbortSignal | null;

const content = {
	photos: true,
	sharedLibrary: false,
	hidden: false,
	sharedAlbums: false,
	edited: true,
	drive: false,
	driveFolders: [],
};
const destination = { share: null, folder: "me" };
const account = {
	email: "me@example.com",
	password: "apple-secret-pw",
	destination,
	content,
	immich: null,
};

// The schemas of the release before this one (copied from it): it parses the item's config and the account state strictly, so what
// this release writes there must still pass them, or a rollback would make iCloud look disconnected and empty.
const OldSettings = z.strictObject({
	email: z.string(),
	destination: ICloudDestination,
	content: ICloudContent,
	immich: ICloudImmich.nullable(),
});
const OldLastRun = z.strictObject({
	at: z.number(),
	checked: z.number(),
	downloaded: z.number(),
	bytes: z.number(),
	skippedCount: z.number(),
	skipped: z.array(ICloudSkip).max(100),
	versionsBytes: z.number().nullable(),
	notes: z.array(ICloudNote).max(10),
	immich: z
		.strictObject({
			pending: z.number().nullable(),
			error: ICloudProblem.nullable(),
		})
		.nullable(),
});
const OldState = z.object({
	initialised: z.boolean(),
	signIn: z.object({ code: z.string(), at: z.number() }).nullable(),
	lastTest: ICloudTestResult.nullable(),
	lastRun: OldLastRun.nullable(),
});

/** True: a wait is over at once (a test that goes through several of them). */
let autoRelease = false;

const announcer: Announcer = {
	waitMs: 60_000,
	async send() {
		order.push("send");
		return result;
	},
	reach: () => "ready",
	wait: (ms, signal) =>
		new Promise<void>((resolve) => {
			order.push(`wait:${ms}`);
			waitingSignal = signal;
			const done = () => resolve();
			release = done;
			if (autoRelease || signal.aborted) done();
			else signal.addEventListener("abort", done, { once: true });
		}),
};

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-icloud-announce-")));
	for (const dir of ["local", "jobs"]) mkdirSync(join(base, dir));
	db = openDb(":memory:");
	runMigrations(db);
	const host = createHost({ NEO_HOST: "mock" });
	jobs = new JobService({
		db,
		root: join(base, "jobs"),
		clock: Date.now,
		mode: "in-process",
		host,
	});
	items = wireBackupItems({
		db,
		clock: Date.now,
		zone: () => "UTC",
		jobs,
		restoredRoot: join(base, "restored"),
	});
	order = [];
	result = "sent";
	autoRelease = false;
	announcer.waitMs = 60_000;
	release = null;
	waitingSignal = null;
	icloud = wireICloud({
		db,
		secrets: new SecretStore(db, randomBytes(32), Date.now),
		clock: Date.now,
		zone: () => "UTC",
		jobs,
		items,
		docker: host.docker,
		repositoryDir: async () => null,
		mock: {
			localRoot: join(base, "local"),
			statfs: async () => ({ blocks: 1e9, bsize: 4096, bavail: 9e8 }),
			systemPaths: [base],
		},
		retryMs: [1, 1],
		announce: announcer,
	});
	// the worker, as seen from outside: when it starts
	const runOnce = host.docker.runOnce.bind(host.docker);
	host.docker.runOnce = async (...args) => {
		order.push("worker");
		return runOnce(...args);
	};
});

afterEach(async () => {
	items.stop();
	await jobs.stop();
	rmSync(base, { recursive: true, force: true });
});

const ended = (id: string) =>
	new Promise<JobView>((resolve) => {
		const off = jobs.watch(id, (view) => {
			if (!isFinal(view.state)) return;
			queueMicrotask(() => off());
			resolve(view);
		});
	});

async function until<T>(read: () => Promise<T | null | undefined | false>) {
	for (let i = 0; i < 300; i += 1) {
		const value = await read();
		if (value) return value as T;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("it never happened");
}

async function connect(password = account.password, notifyBefore?: boolean) {
	await icloud.createFolder(destination);
	await icloud.connect({
		...account,
		password,
		...(notifyBefore === undefined ? {} : { notifyBefore }),
	});
}

const start = (trigger: "scheduled" | "manual" = "scheduled") =>
	items.registry.require("icloud").start(ICLOUD_ITEM_ID, trigger);
const log = (id: string) => jobs.logLines(id, 0, 200, true).lines.join("\n");
const stepStates = (id: string) =>
	jobs.get(id)?.steps.map((s) => `${s.label}:${s.state}`);

describe("the heads-up before a scheduled run", () => {
	it("announces, waits one minute, then signs in: in that order, as steps of the job", async () => {
		await connect();
		const run = await start();
		await until(async () => release);
		// during the wait: the job says so, the page says so, and no worker runs
		expect(order).toEqual(["send", "wait:60000"]);
		expect(stepStates(run.jobId)).toEqual([
			"Check the archive:done",
			"Prepare the worker:done",
			"Announce:running",
			"Sign in to Apple:pending",
			"Copy from iCloud:pending",
		]);
		expect(jobs.get(run.jobId)?.message).toBe("Starts in 1 minute");
		const active = (await icloud.view()).active;
		expect(active?.steps).toEqual([
			{ id: "announce", label: "Starts in 1 minute", state: "running" },
		]);
		release?.();
		await ended(run.jobId);
		expect(order).toEqual(["send", "wait:60000", "worker"]);
		expect(log(run.jobId)).toContain(
			"Told you that the backup starts in 1 minute",
		);
		expect(stepStates(run.jobId)?.slice(0, 4)).toEqual([
			"Check the archive:done",
			"Prepare the worker:done",
			"Announce:done",
			"Sign in to Apple:failed",
		]);
	});

	it("Stop during the wait ends the job at once and leaves nothing running", async () => {
		await connect();
		const run = await start();
		await until(async () => release);
		await jobs.cancel(run.jobId);
		await jobs.ended(run.jobId);
		expect(waitingSignal?.aborted).toBe(true);
		expect(order).toEqual(["send", "wait:60000"]);
		expect(jobs.get(run.jobId)?.state).toBe("cancelled");
		expect(stepStates(run.jobId)).toContain("Announce:failed");
		expect(stepStates(run.jobId)?.some((s) => s.endsWith(":running"))).toBe(
			false,
		);
		expect((await icloud.view()).active).toBeNull();
		expect(items.runs({ itemId: ICLOUD_ITEM_ID, limit: 1 })[0]).toMatchObject({
			result: "skipped",
			error: "Stopped",
		});
		// the schedule goes on: nothing paused it
		expect((await icloud.view()).account?.signIn).toBeNull();
	});

	it("a message that cannot be sent is said in the log and does not hold the run", async () => {
		result = "none";
		await connect();
		const run = await start();
		const done = await ended(run.jobId);
		expect(order).toEqual(["send", "worker"]);
		expect(log(run.jobId)).toContain("No notification could be sent");
		// the run itself went on (a first sign-in on the schedule pauses for a code, which is not the announce's doing)
		expect(done.message).not.toContain("notification");
		expect(stepStates(run.jobId)?.[2]).toBe("Announce:done");
	});

	it("a message the owner switched off says nothing and waits for nothing", async () => {
		result = "off";
		await connect();
		const run = await start();
		await ended(run.jobId);
		expect(order).toEqual(["send", "worker"]);
		expect(log(run.jobId)).not.toContain("No notification");
		expect(log(run.jobId)).not.toContain("starts in 1 minute");
		expect(log(run.jobId)).toContain(
			"switched off in Settings › Notifications",
		);
		// nothing was announced: the step is not "done"
		expect(stepStates(run.jobId)?.[2]).toBe("Announce:pending");
	});

	it("the setting off skips the announcement and the wait, and the job has no such step", async () => {
		await connect(account.password, false);
		expect((await icloud.view()).account?.notifyBefore).toBe(false);
		const run = await start();
		await ended(run.jobId);
		expect(order).toEqual(["worker"]);
		expect(stepStates(run.jobId)?.some((s) => s.startsWith("Announce"))).toBe(
			false,
		);
	});

	it("is on by default, and an update that does not mention it keeps what it was", async () => {
		await connect();
		expect((await icloud.view()).account?.notifyBefore).toBe(true);
		await icloud.update({
			destination,
			content,
			immich: null,
			notifyBefore: false,
		});
		expect((await icloud.view()).account?.notifyBefore).toBe(false);
		await icloud.update({ destination, content, immich: null });
		expect((await icloud.view()).account?.notifyBefore).toBe(false);
		await icloud.update({
			destination,
			content,
			immich: null,
			notifyBefore: true,
		});
		expect((await icloud.view()).account?.notifyBefore).toBe(true);
	});

	it("a run the owner starts is not announced and does not wait", async () => {
		await connect();
		const run = await start("manual");
		await until(async () => (await icloud.view()).active?.code);
		expect(order).toEqual(["worker"]);
		expect(stepStates(run.jobId)?.some((s) => s.startsWith("Announce"))).toBe(
			false,
		);
		await jobs.cancel(run.jobId);
		await jobs.ended(run.jobId);
	});

	it("a try again after Apple could not be reached is announced too: every sign-in makes Apple ask", async () => {
		autoRelease = true;
		await connect("no-network");
		const run = await start();
		const done = await ended(run.jobId);
		expect(done.message).toContain("could not be reached");
		// three tries (the first and two after the waits), each one after its own heads-up and its minute
		expect(order).toEqual([
			"send",
			"wait:60000",
			"worker",
			"send",
			"wait:60000",
			"worker",
			"send",
			"wait:60000",
			"worker",
		]);
		expect(
			log(run.jobId).match(/Told you that the backup starts/g),
		).toHaveLength(3);
	});

	it("a try again shows the heads-up's wait on the page, and Stop during it ends the run", async () => {
		await connect("no-network");
		const run = await start();
		await until(async () => release);
		release?.();
		// the first try failed; the second one waits one minute after its message
		await until(
			async () => order.filter((o) => o.startsWith("wait")).length >= 2,
		);
		expect((await icloud.view()).active?.steps).toEqual([
			{ id: "announce", label: "Starts in 1 minute", state: "running" },
		]);
		expect((await icloud.view()).active?.retryAt).toBeNull();
		await jobs.cancel(run.jobId);
		await jobs.ended(run.jobId);
		expect(order.filter((o) => o === "worker")).toHaveLength(1);
		expect(jobs.get(run.jobId)?.state).toBe("cancelled");
		expect((await icloud.view()).active).toBeNull();
	});

	it("a try again that nobody could be told about still waits as long as it was meant to", async () => {
		result = "none";
		announcer.waitMs = 5;
		await connect("no-network");
		const run = await start();
		await ended(run.jobId);
		expect(order).toEqual([
			"send",
			"worker",
			"send",
			"worker",
			"send",
			"worker",
		]);
		expect(log(run.jobId).match(/No notification could be sent/g)).toHaveLength(
			3,
		);
	});

	it("keeps the heads-up and the run summary out of what the release before this one reads strictly", async () => {
		await connect("big-summary", false);
		const run = await start("manual");
		await until(async () => (await icloud.view()).active?.code);
		await icloud.verifyCode(run.jobId, "123456");
		await ended(run.jobId);
		expect(
			(await icloud.view()).account?.lastRun?.summary?.photos,
		).toBeTruthy();
		const config = JSON.parse(
			(
				db.$client
					.prepare("select config from backup_item where id = 'icloud'")
					.get() as { config: string }
			).config,
		);
		const state = JSON.parse(
			(
				db.$client
					.prepare(
						"select value from setting where key = 'backups.icloud.account'",
					)
					.get() as { value: string }
			).value,
		);
		expect(OldSettings.safeParse(config).success).toBe(true);
		expect(OldState.safeParse(state).success).toBe(true);
		expect(state.lastRun).not.toBeNull();
	});

	it("a job of an older neod has no `announce` parameter: no Announce step, it starts at once", async () => {
		await connect();
		const old = await jobs.start("icloud.sync", {
			runId: "old-run",
			trigger: "scheduled",
			interactive: false,
			path: join(base, "local", "me"),
			root: join(base, "local"),
			immich: false,
		});
		await ended(old.id);
		expect(order).toEqual(["worker"]);
		expect(stepStates(old.id)?.some((s) => s.startsWith("Announce"))).toBe(
			false,
		);
	});
});

describe("createAnnouncer", () => {
	const fake = (over: {
		on?: boolean;
		delivered?: number;
		fail?: boolean;
		devices?: number;
	}) => {
		const sent: { event: NotifyEvent; only: string | undefined }[] = [];
		const notify = {
			eventOn: vi.fn(() => over.on !== false),
			deviceCount: vi.fn(() => over.devices ?? 1),
			send: vi.fn(async (event: NotifyEvent, opts?: { only?: string }) => {
				if (over.fail) throw new Error("boom");
				sent.push({ event, only: opts?.only });
				return {
					idle: false,
					delivered: over.delivered ?? 1,
					failed: 0,
					held: 0,
				};
			}),
		};
		return { sent, announcer: createAnnouncer(notify as never, 60_000) };
	};

	it("says it to the devices only, with the words of the owner's request and no account name", async () => {
		const { sent, announcer } = fake({});
		expect(await announcer.send()).toBe("sent");
		expect(announcer.waitMs).toBe(60_000);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.only).toBe("push");
		expect(sent[0]?.event).toEqual({
			key: "icloud.starting:icloud",
			kind: "icloud.starting",
			title: "iCloud backup starts in 1 minute",
			body: "Apple will ask you to confirm the sign-in. That request is from neod.",
			href: "/backups/item/icloud",
		});
		expect(ANNOUNCE_TITLE).toBe(sent[0]?.event.title);
		expect(ANNOUNCE_BODY).not.toMatch(/@|password/i);
	});

	it("is off when the owner switched the message off, none when nobody got it or sending broke", async () => {
		const off = fake({ on: false });
		expect(await off.announcer.send()).toBe("off");
		expect(off.sent).toHaveLength(0);
		expect(await fake({ delivered: 0 }).announcer.send()).toBe("none");
		expect(await fake({ fail: true }).announcer.send()).toBe("none");
	});

	it("says for the page whether a message could arrive: the switch of the kind, and a device that gets push messages", () => {
		expect(fake({}).announcer.reach()).toBe("ready");
		expect(fake({ on: false }).announcer.reach()).toBe("kind-off");
		expect(fake({ devices: 0 }).announcer.reach()).toBe("no-device");
	});
});

describe("what this release stores under keys of its own is read tolerantly", () => {
	const put = (key: string, value: unknown) =>
		db.$client
			.prepare(
				"insert into setting (key, value, updated_at) values (?, ?, 1) on conflict(key) do update set value = excluded.value",
			)
			.run(key, JSON.stringify(value));

	it("falls back to the heads-up on and no summary for what is missing, old or not in this shape", async () => {
		await connect();
		const view = async () => (await icloud.view()).account;
		expect((await view())?.notifyBefore).toBe(true);
		for (const odd of [null, 5, "off", [], { notifyBefore: "no" }, {}])
			put("backups.icloud.notify", odd);
		expect((await view())?.notifyBefore).toBe(true);
		put("backups.icloud.notify", { notifyBefore: false, later: 1 });
		expect((await view())?.notifyBefore).toBe(false);
	});

	it("shows the saved summary only for the run it belongs to, and ignores what it does not know", async () => {
		await connect("big-summary");
		const run = await start("manual");
		await until(async () => (await icloud.view()).active?.code);
		await icloud.verifyCode(run.jobId, "123456");
		await ended(run.jobId);
		const at = (await icloud.view()).account?.lastRun?.at ?? 0;
		const saved = (await icloud.view()).account?.lastRun;
		expect(saved?.summary?.photos?.items).toBe(12_480);
		// another run's: not shown
		put("backups.icloud.saved", { at: at + 1, durationMs: 5, summary: {} });
		expect((await icloud.view()).account?.lastRun?.summary).toBeUndefined();
		// a later release's shape: unknown keys are ignored, a part of a shape this one does not know is dropped
		put("backups.icloud.saved", {
			at,
			durationMs: 7,
			later: true,
			summary: { photos: { items: 1, fresh: 0, bytes: 2, more: 1 }, extra: 1 },
		});
		expect((await icloud.view()).account?.lastRun).toMatchObject({
			durationMs: 7,
			summary: { photos: { items: 1, fresh: 0, bytes: 2 } },
		});
		for (const odd of [null, "x", [], { at, durationMs: "long", summary: 5 }])
			put("backups.icloud.saved", odd);
		const lastRun = (await icloud.view()).account?.lastRun;
		expect(lastRun?.downloaded).toBeGreaterThanOrEqual(0);
		expect(lastRun?.summary).toBeUndefined();
		expect(lastRun?.durationMs).toBeUndefined();
	});
});
