import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import {
	ICLOUD_ERROR_TEXT,
	ICLOUD_ITEM_ID,
	ICloudErrorCode,
	type JobView,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import { SecretStore } from "../../secrets/store.js";
import type { ItemsService } from "../items/service.js";
import { wireBackupItems } from "../items/wiring.js";
import { parseEvent } from "./events.js";
import { readSession, stateFile } from "./jobs.js";
import { checkArchive } from "./paths.js";
import type { ICloudService } from "./service.js";
import { wireICloud } from "./wiring.js";

// The whole way through the server with the mock host's worker: connect, test, sign in, copy, sign-in failures, stop.

let base: string;
let db: Db;
let jobs: JobService;
let items: ItemsService;
let icloud: ICloudService;
let secrets: SecretStore;
let repositoryDir: string | null;
const GiB = 2 ** 30;
const disk = (totalGiB: number, freeGiB: number) => ({
	blocks: (totalGiB * GiB) / 4096,
	bsize: 4096,
	bavail: (freeGiB * GiB) / 4096,
});
let space = disk(1000, 900);

const content = {
	photos: true,
	sharedLibrary: true,
	hidden: true,
	sharedAlbums: true,
	edited: true,
	drive: true,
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
const folder = () => join(base, "local", "me");

beforeEach(async () => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-icloud-")));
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
	secrets = new SecretStore(db, randomBytes(32), Date.now);
	items = wireBackupItems({
		db,
		clock: Date.now,
		zone: () => "UTC",
		jobs,
		restoredRoot: join(base, "restored"),
	});
	repositoryDir = null;
	space = disk(1000, 900);
	icloud = wireICloud({
		db,
		secrets,
		clock: Date.now,
		zone: () => "UTC",
		jobs,
		items,
		docker: host.docker,
		repositoryDir: async () => repositoryDir,
		mock: {
			localRoot: join(base, "local"),
			// the disk of the archive also holds neo's own folders, and is as big as the test says
			statfs: async () => space,
			systemPaths: [base],
		},
		retryMs: [1, 1],
	});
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

async function until<T>(read: () => Promise<T | null | undefined>): Promise<T> {
	for (let i = 0; i < 300; i += 1) {
		const value = await read();
		if (value) return value;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("it never happened");
}

const view = async () => (await icloud.view()).account;
const item = () => items.get(ICLOUD_ITEM_ID);

async function connect(password = account.password) {
	await icloud.createFolder(destination);
	await icloud.connect({ ...account, password });
}

/** Signs in: waits for the code prompt and answers it. */
async function signIn(jobId: string, code = "123456") {
	await until(async () => (await icloud.view()).active?.code);
	await icloud.verifyCode(jobId, code);
	return ended(jobId);
}

describe("connecting", () => {
	it("needs an existing, empty folder outside the backup repository", async () => {
		await expect(icloud.connect(account)).rejects.toThrow(/does not exist/);
		await icloud.createFolder(destination);
		writeFileSync(join(folder(), "mine.txt"), "x");
		await expect(icloud.connect(account)).rejects.toThrow(/empty folder/);
		rmSync(join(folder(), "mine.txt"));
		repositoryDir = join(base, "local");
		await expect(icloud.connect(account)).rejects.toThrow(/repository/);
		repositoryDir = null;
		await icloud.connect(account);
		expect((await view())?.path).toBe(folder());
		await expect(icloud.connect(account)).rejects.toThrow(/connected already/);
		expect(await icloud.folders(null, "")).toMatchObject({ folders: ["me"] });
		expect(item()).toMatchObject({ group: "cloud", state: "never" });
	});

	it("takes only an Immich server that is a container of this host", async () => {
		await icloud.createFolder(destination);
		await expect(
			icloud.connect({
				...account,
				immich: {
					container: "web-1",
					project: null,
					service: null,
					port: 2283,
					library: "",
					key: "k",
				},
			}),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("not an Immich server"),
		});
		expect(await view()).toBeNull();
	});

	it("keeps the password sealed and out of jobs, logs and the view", async () => {
		await connect();
		const { jobId } = await icloud.test();
		await signIn(jobId);
		expect(JSON.stringify(await icloud.view())).not.toContain("apple-secret");
		const rows = db.$client
			.prepare("select * from job")
			.all()
			.concat(db.$client.prepare("select * from sealed_secret").all())
			.concat(db.$client.prepare("select * from setting").all())
			.concat(db.$client.prepare("select * from backup_item").all());
		expect(JSON.stringify(rows)).not.toContain("apple-secret");
		const dir = jobs.dirOf(jobId);
		expect(existsSync(join(dir, "work"))).toBe(false);
		for (const name of readdirSync(dir))
			if (statSync(join(dir, name)).isFile())
				expect(readFileSync(join(dir, name), "utf8")).not.toContain(
					"apple-secret",
				);
		expect(secrets.has("icloud/session")).toBe(true);
	});
});

describe("the folder check inside neo.service's read-only sandbox", () => {
	const readOnly = async () => {
		throw Object.assign(new Error("read-only"), { code: "EROFS" });
	};
	const check = (sandboxed: boolean) =>
		checkArchive(
			{
				roots: { local: join(base, "local"), shares: join(base, "shares") },
				access: readOnly,
				sandboxed,
			},
			destination,
			{ email: account.email, initialised: false },
		);

	it("lets the server choose it; the job, which can write, still refuses", async () => {
		await icloud.createFolder(destination);
		await expect(check(true)).resolves.toMatchObject({ path: folder() });
		await expect(check(false)).rejects.toThrow(/cannot write/);
	});
});

describe("a new archive folder", () => {
	it("stays readable for the group also under a job's umask", async () => {
		const umask = process.umask(0o077);
		try {
			await icloud.createFolder(destination);
		} finally {
			process.umask(umask);
		}
		expect(statSync(folder()).mode & 0o777).toBe(0o750);
	});
});

describe("test connection", () => {
	it("says what is wrong and pauses only for a sign-in failure", async () => {
		await connect("web-access-off");
		await ended((await icloud.test()).jobId);
		expect((await view())?.lastTest?.error?.code).toBe("web_access_disabled");
		expect((await view())?.signIn).toBeNull();

		icloud.setPassword("wrong-password");
		const failed = await ended((await icloud.test()).jobId);
		expect(failed.state).toBe("failed");
		expect(failed.message).toContain("did not accept");
		expect((await view())?.signIn?.code).toBe("invalid_credentials");
		expect(item()).toMatchObject({ state: "signin", nextRunAt: null });

		icloud.setPassword("right");
		const { jobId } = await icloud.test();
		await until(async () => (await icloud.view()).active?.code);
		await icloud.verifyCode(jobId, "000000");
		await until(async () => (await icloud.view()).active?.code?.rejected);
		await signIn(jobId);
		expect((await view())?.signIn).toBeNull();
		expect((await view())?.lastTest).toMatchObject({
			error: null,
			driveFolders: ["Documents", "Work"],
			sharedLibrary: true,
			sharedAlbums: 2,
		});
		await expect(icloud.verifyCode(jobId, "123456")).rejects.toThrow(/waiting/);
	});
});

describe("a run", () => {
	it("is a job with a run row, and the next one needs no code", async () => {
		await connect();
		const first = await items.runNow(ICLOUD_ITEM_ID);
		await expect(items.runNow(ICLOUD_ITEM_ID)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(icloud.test()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(() => icloud.disconnect()).toThrow(/running/);
		expect((await signIn(first.jobId)).state).toBe("succeeded");
		expect(existsSync(join(folder(), "Photos/2026/12/picture.jpg"))).toBe(true);
		expect(items.runs({ itemId: ICLOUD_ITEM_ID, limit: 5 })[0]).toMatchObject({
			result: "succeeded",
			addedBytes: 8,
			jobId: first.jobId,
		});
		expect(item().state).toBe("protected");
		expect((await view())?.lastRun).toMatchObject({ downloaded: 2 });

		const second = await items.runNow(ICLOUD_ITEM_ID);
		expect((await ended(second.jobId)).state).toBe("succeeded");
		expect(jobs.logLines(second.jobId, 0, 100, true).lines.join()).toContain(
			"Signed in",
		);
	});

	it("keeps what the archive holds, how long the run took, and nothing of it for a run of an older worker", async () => {
		await connect("big-summary");
		await signIn((await items.runNow(ICLOUD_ITEM_ID)).jobId);
		const run = (await view())?.lastRun;
		expect(run?.durationMs).toBeGreaterThanOrEqual(0);
		expect(run?.summary?.photos).toEqual({
			items: 12_480,
			fresh: 1,
			bytes: 38_400_000_000,
		});
		expect(run?.summary?.albums?.count).toBe(27);
		expect(run?.summary?.albums?.names).toHaveLength(20);
		// plain text: a name with markup stays that text
		expect(run?.summary?.albums?.names[0]).toBe("<b>Summer</b> 2026");
		expect(run?.summary?.drive?.top).toHaveLength(20);
		expect(run?.summary?.drive?.topCount).toBe(26);
		expect(JSON.stringify(await icloud.view())).not.toContain("apple-secret");
		// the next run changes nothing: nothing is new
		const again = await items.runNow(ICLOUD_ITEM_ID);
		await ended(again.jobId);
		expect((await view())?.lastRun?.summary?.photos?.fresh).toBe(0);

		// a run saved by an older neo has no summary and no duration: the view still reads
		db.$client
			.prepare("delete from setting where key = 'backups.icloud.saved'")
			.run();
		const old = (await view())?.lastRun;
		expect(old).toBeTruthy();
		expect(old?.summary).toBeUndefined();
		expect(old?.durationMs).toBeUndefined();
		expect(old?.downloaded).toBeGreaterThanOrEqual(0);
	});

	it("shows the disk of an archive on this host, and keeps a tenth of it free where neod lives", async () => {
		await connect();
		const expected = {
			freeBytes: 900 * GiB,
			totalBytes: 1000 * GiB,
			reserveBytes: 100 * GiB,
			withNeo: true,
		};
		expect((await view())?.disk).toEqual(expected);
		expect((await icloud.folders(null, "")).disk).toEqual(expected);
	});

	it("does not start, nor sign in, when the disk is below what neod keeps free", async () => {
		await connect();
		space = disk(1000, 50);
		const run = await items.runNow(ICLOUD_ITEM_ID);
		const done = await ended(run.jobId);
		expect(done.state).toBe("failed");
		expect(done.message).toContain("has 53.7 GB free and neod keeps 107.4 GB");
		expect((await icloud.view()).active).toBeNull();
		expect((await view())?.signIn).toBeNull();
	});

	it("is started by Back up all without being waited for, and never asks for a code", async () => {
		await connect();
		const all = await items.runAll();
		expect(all.started).toBe(1);
		const job = await until(async () => jobs.list({ kind: "icloud.sync" })[0]);
		const done = await ended(job.id);
		expect(done.state).toBe("failed");
		// nobody is at the iCloud page: Apple's code would go to the phone for nothing
		expect((await view())?.signIn?.code).toBe("mfa_required");
		expect(jobs.logLines(job.id, 0, 100, true).lines.join("\n")).not.toContain(
			"Waiting for the verification code",
		);
	});

	it("is started once by two Back up all pressed at the same moment", async () => {
		await connect();
		// a start that takes a moment: the second press comes while the first still waits for it
		const driver = items.registry.require("icloud");
		const start = driver.start.bind(driver);
		const slow = vi
			.spyOn(driver, "start")
			.mockImplementation(async (...args) => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				return start(...args);
			});
		const [first, second] = await Promise.all([items.runAll(), items.runAll()]);
		expect([first.started, second.started]).toEqual([1, 0]);
		expect(slow).toHaveBeenCalledTimes(1);
		slow.mockRestore();
	});

	it("is left out of a Back up all that the panel did not press", async () => {
		await connect();
		expect(await items.runAll({ skip: ["icloud"] })).toEqual({
			started: 0,
			queued: 0,
		});
		expect(jobs.list({ kind: "icloud.sync" })).toEqual([]);
	});

	it("is incomplete when items could not be saved, and names them only for the panel", async () => {
		await connect("one-bad-item");
		const run = await items.runNow(ICLOUD_ITEM_ID);
		await signIn(run.jobId);
		expect(item()).toMatchObject({
			state: "incomplete",
			missing: ["1 item (named on the iCloud page)"],
		});
		// the account view is the panel's; the item view and the job log are read by API tokens and the Assistant
		expect((await view())?.lastRun?.skipped).toEqual([
			{ path: "Drive/odd", reason: "unknown_type" },
		]);
		const log = jobs.logLines(run.jobId, 0, 200, true).lines.join("\n");
		expect(log).toContain("was not saved (unknown_type)");
		expect(log).not.toContain("Drive/odd");
		expect(items.runs({ itemId: ICLOUD_ITEM_ID, limit: 1 })[0]?.error).toBe(
			"1 item could not be saved",
		);
	});

	it("never takes an empty mount point for the archive", async () => {
		await connect();
		await signIn((await items.runNow(ICLOUD_ITEM_ID)).jobId);
		rmSync(folder(), { recursive: true });
		(await import("node:fs")).mkdirSync(folder());
		const again = await ended((await items.runNow(ICLOUD_ITEM_ID)).jobId);
		expect(again.message).toContain("not in its folder");
		expect(readdirSync(folder())).toEqual([]);
		expect((await view())?.signIn).toBeNull();
	});

	it("stopped by the owner is not a failure", async () => {
		await connect();
		const run = await items.runNow(ICLOUD_ITEM_ID);
		await until(async () => (await icloud.view()).active?.code);
		await jobs.cancel(run.jobId);
		await jobs.ended(run.jobId);
		expect(items.runs({ itemId: ICLOUD_ITEM_ID, limit: 1 })[0]).toMatchObject({
			result: "skipped",
			error: "Stopped",
		});
		expect((await view())?.signIn).toBeNull();
		expect(item().state).toBe("never");
	});

	it("on the schedule never asks for a code: it pauses and says so", async () => {
		await connect();
		const scheduled = await items.registry
			.require("icloud")
			.start(ICLOUD_ITEM_ID, "scheduled");
		await ended(scheduled.jobId);
		expect((await view())?.signIn?.code).toBe("mfa_required");
		expect(items.registry.require("icloud").canRun?.(ICLOUD_ITEM_ID)).toBe(
			false,
		);
	});

	it("on the schedule tries again when Apple cannot be reached, and stays on", async () => {
		await connect("no-network");
		const run = await items.registry
			.require("icloud")
			.start(ICLOUD_ITEM_ID, "scheduled");
		const done = await ended(run.jobId);
		const log = jobs.logLines(run.jobId, 0, 100, true).lines.join("\n");
		expect(log.match(/Trying again/g)).toHaveLength(2);
		expect(done.message).toContain("could not be reached");
		expect((await view())?.signIn).toBeNull();
		expect(items.registry.require("icloud").canRun?.(ICLOUD_ITEM_ID)).toBe(
			true,
		);
	});
});

describe("what a running job shows", () => {
	const states = (steps: { id: string; state: string }[]) =>
		steps.map((s) => `${s.id}:${s.state}`);

	it("names the steps of a sign-in with a code, and finishes them all", async () => {
		await connect();
		const { jobId } = await icloud.test();
		const waiting = await until(async () => {
			const active = (await icloud.view()).active;
			return active?.code ? active : null;
		});
		expect(states(waiting.steps)).toEqual([
			"container:done",
			"signin:running",
			"code:running",
		]);
		expect(waiting.phase).toBe("signin");
		const mid = jobs.get(jobId);
		expect(mid?.steps.map((s) => s.state)).toEqual([
			"done",
			"done",
			"running",
			"pending",
		]);
		expect(mid?.steps[2]?.label).toBe("Sign in to Apple");

		const done = await signIn(jobId);
		expect(done.steps.map((s) => s.label)).toEqual([
			"Check the archive",
			"Prepare the worker",
			"Sign in to Apple",
			"Look around",
		]);
		expect(done.steps.every((s) => s.state === "done")).toBe(true);
	});

	it("marks the step a refused sign-in failed, and nothing stays running", async () => {
		await connect("wrong-password");
		const failed = await ended((await icloud.test()).jobId);
		expect(failed.state).toBe("failed");
		expect(failed.steps.map((s) => s.state)).toEqual([
			"done",
			"done",
			"failed",
			"pending",
		]);
	});

	it("shows the phase, the count and the place of a copy, and a Stop leaves no step running", async () => {
		await connect("slow-copy");
		const run = await items.runNow(ICLOUD_ITEM_ID);
		await until(async () => (await icloud.view()).active?.code);
		await icloud.verifyCode(run.jobId, "123456");
		const active = await until(async () => {
			const now = (await icloud.view()).active;
			return now?.percent ? now : null;
		});
		expect(active.percent).toBe(50);
		expect(active.phase).toBe("library");
		expect(active.progress).toMatchObject({
			items: 2,
			total: 4,
			where: "2026-03",
		});
		expect(states(active.steps)).toEqual([
			"container:done",
			"signin:done",
			"code:done",
			"drive:done",
			"counting:done",
			"library:running",
		]);
		expect(active.lines).toContain("Half of the photos are copied");
		const mid = jobs.get(run.jobId);
		expect(mid?.progress).toBe(50);
		expect(mid?.message).toContain("2 of 4 photos");
		expect(mid?.steps.map((s) => s.state)).toEqual([
			"done",
			"done",
			"done",
			"running",
		]);
		// what the page is told holds neither the Apple ID nor the password
		const said = readFileSync(stateFile(jobs.dirOf(run.jobId)), "utf8");
		expect(said).not.toMatch(/apple-secret|me@example/);

		await jobs.cancel(run.jobId);
		await jobs.ended(run.jobId);
		// the job writes its last step a moment after the Stop was recorded
		const stopped = await until(async () => {
			const now = jobs.get(run.jobId);
			return now?.steps.some((s) => s.state === "running") ? null : now;
		});
		expect(stopped.state).toBe("cancelled");
		expect(stopped.steps.map((s) => s.state)).toEqual([
			"done",
			"done",
			"done",
			"failed",
		]);
		expect((await icloud.view()).active).toBeNull();
	});
});

describe("what the job writes down", () => {
	const PRIVATE =
		/example\.com|123456789|ABCD1234|dsid=999|17\.253|other\.person|hunter/i;

	it("holds neither the Apple ID nor an address nor a session value: not in the log, the saved test, nor the page", async () => {
		await connect("leaky");
		const { jobId } = await icloud.test();
		const failed = await ended(jobId);
		expect(failed.state).toBe("failed");
		const log = jobs.logLines(jobId, 0, 500, true).lines.join("\n");
		// the worker did speak: something of it is in the log, cleaned
		expect(log).toContain("warning for");
		expect(log).toContain("Traceback");
		expect(log).not.toMatch(PRIVATE);
		const test = (await view())?.lastTest;
		expect(test?.error?.code).toBe("internal");
		expect(test?.error?.detail).toContain("boom for");
		expect(JSON.stringify(test)).not.toMatch(PRIVATE);
		expect(readFileSync(stateFile(jobs.dirOf(jobId)), "utf8")).not.toMatch(
			PRIVATE,
		);
		expect(JSON.stringify(failed)).not.toMatch(PRIVATE);
	});

	it("keeps the last lines of the container in the log, also when it crashes after hundreds of lines", async () => {
		await connect("chatty");
		const { jobId } = await icloud.test();
		await ended(jobId);
		const lines = jobs.logLines(jobId, 0, 2000, true).lines;
		expect(lines.at(-1)).toContain("Traceback: the closing line");
		expect(lines.join("\n")).toContain("lines left out");
		expect(lines.filter((l) => l.trim() === "").length).toBe(0);
		expect(lines.length).toBeLessThan(400);
	});

	it("writes the kept lines before the stage and the error that followed them", async () => {
		await connect("chatty-error");
		const { jobId } = await icloud.test();
		await ended(jobId);
		const lines = jobs.logLines(jobId, 0, 2000, true).lines;
		const at = (text: string) => lines.findIndex((l) => l.includes(text));
		expect(at("noise 299")).toBeGreaterThan(-1);
		expect(at("noise 299")).toBeLessThan(at("Counting the photos"));
		expect(at("Counting the photos")).toBeLessThan(at("(1 line left out)"));
		expect(at("(1 line left out)")).toBeLessThan(at("more 1"));
		expect(at("more 0")).toBe(-1);
		expect(at("Traceback: the closing line")).toBeLessThan(
			at(ICLOUD_ERROR_TEXT.internal),
		);
	});

	it("writes a burst of thousands of odd items a few times, not once per event", async () => {
		await connect("many-skipped");
		const run = await items.runNow(ICLOUD_ITEM_ID);
		let changes = 0;
		const off = jobs.watch(run.jobId, () => {
			changes += 1;
		});
		await until(async () => (await icloud.view()).active?.code);
		await icloud.verifyCode(run.jobId, "123456");
		const done = await ended(run.jobId);
		off();
		expect(done.state).toBe("succeeded");
		expect(changes).toBeLessThan(120);
		// the job log keeps its own cap
		expect(jobs.logLines(run.jobId, 0, 2000, true).lines.length).toBeLessThan(
			600,
		);
	});
});

describe("the item", () => {
	it("is switched off and scheduled without a backup repository", async () => {
		await connect();
		expect((await items.setEnabled(ICLOUD_ITEM_ID, false)).enabled).toBe(false);
		expect((await items.setEnabled(ICLOUD_ITEM_ID, true)).enabled).toBe(true);
		await expect(
			items.setConfig(ICLOUD_ITEM_ID, await items.getConfig(ICLOUD_ITEM_ID)),
		).rejects.toThrow(/item's page/);
	});

	it("can always be disconnected, also when the secrets cannot be opened", async () => {
		await connect();
		db.$client.prepare("update sealed_secret set blob = 'broken'").run();
		expect((await view())?.secretsReadable).toBe(false);
		await icloud.createFolder({ share: null, folder: "other" });
		icloud.disconnect();
		expect(await view()).toBeNull();
		expect(secrets.list("icloud/")).toEqual([]);
		expect(existsSync(folder())).toBe(true);
		expect(items.list().some((i) => i.id === ICLOUD_ITEM_ID)).toBe(false);
	});
});

describe("what a worker leaves behind", () => {
	it("is not read through a link the worker made", async () => {
		mkdirSync(join(base, "outside"));
		writeFileSync(join(base, "outside", "data.key"), "x");
		symlinkSync(join(base, "outside"), join(base, "session"));
		expect(await readSession(join(base, "session")).catch(() => ({}))).toEqual(
			{},
		);
	});

	it("is removed by the sweep once its job is over", async () => {
		await connect();
		const run = await items.runNow(ICLOUD_ITEM_ID);
		await signIn(run.jobId);
		// as after a power cut: the job could not remove its folder with the sign-in
		const work = join(jobs.dirOf(run.jobId), "work");
		mkdirSync(join(work, "session"), { recursive: true });
		await icloud.sweep();
		expect(existsSync(work)).toBe(false);
	});
});

describe("the worker's protocol", () => {
	it("is understood: every event the worker's tests produced", () => {
		const lines = readFileSync(
			new URL(
				"../../../../../tests/icloud-worker/events.jsonl",
				import.meta.url,
			),
			"utf8",
		)
			.trim()
			.split("\n");
		expect(lines.length).toBeGreaterThan(8);
		for (const line of lines) expect(parseEvent(line), line).not.toBeNull();
		expect(parseEvent("Traceback (most recent call last):")).toBeNull();
		expect(
			parseEvent('{"event":"error","code":"new_thing","detail":""}'),
		).toMatchObject({ code: ICloudErrorCode.parse("internal") });
	});
});
