import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { HelperClient } from "@neo/host";
import {
	type HelperOp,
	NeoError,
	type NeoRunStatusFile,
	type NeoUpdateCheck,
} from "@neo/shared";
import Database from "better-sqlite3";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "vitest";
import {
	makeReleaseTestKey,
	type ReleaseTestKey,
} from "../../../../tests/support/release-test-key.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit as auditTable } from "../db/schema.js";
import type { ReleaseFeed } from "./feed.js";
import {
	CheckTooSoon,
	NeoUpdateService,
	type NeoUpdateServiceDeps,
} from "./service.js";
import {
	asReleaseKey,
	type SignedBuild,
	signedBuild,
} from "./signed-fixtures.js";
import { UpdateUploadStore } from "./upload.js";

const NAME = "neo-1.1.0-linux-amd64.tar.gz";
const WHO = { actor: "owner-1", ip: "10.0.0.5" };
const OLD = "1.0.0";
const NEW = "1.1.0";

let dir: string;
let now: number;
let calls: { op: string; args: unknown }[];
let failOp: { op: HelperOp; error: NeoError } | null;
const cleanup: Array<() => void> = [];

const p = (name: string) => join(dir, name);

let key: ReleaseTestKey;
beforeAll(() => {
	key = makeReleaseTestKey("node");
});

function release(version: string, migrations: number) {
	const meta = p(`opt/releases/${version}/app/drizzle/meta`);
	mkdirSync(meta, { recursive: true });
	writeFileSync(
		join(meta, "_journal.json"),
		JSON.stringify({
			entries: Array.from({ length: migrations }, (_, idx) => ({ idx })),
		}),
	);
}
function activate(version: string, at: number) {
	rmSync(p("opt/current"), { force: true });
	symlinkSync(`releases/${version}`, p("opt/current"));
	const when = new Date(at);
	utimesSync(p(`opt/releases/${version}`), when, when);
}

const fakeHelper: HelperClient = {
	async available() {
		return true;
	},
	async call(op, args) {
		calls.push({ op, args });
		if (failOp?.op === op) throw failOp.error;
		if (op === "neo.update.stage")
			return {
				version: NEW,
				arch: "amd64",
				migrations: 31,
				entries: 5,
				unpackedBytes: 5,
			} as never;
		return { runId: "0123456789abcdef" } as never;
	},
};

function make(
	over: Partial<NeoUpdateServiceDeps> = {},
	running = { version: OLD, migrations: 28 },
) {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const uploads = new UpdateUploadStore({
		db,
		dir: p("var/updates"),
		clock: () => now,
		running: () => ({ ...running, arch: "amd64" }),
		installed: async () => [],
		freeBytes: async () => 2 ** 40,
		keys: async () => [asReleaseKey(key)],
		highest: async () => null,
	});
	const service = new NeoUpdateService({
		db,
		clock: () => now,
		helper: fakeHelper,
		uploads,
		running: { ...running, arch: "amd64" },
		folders: { releasesDir: p("opt/releases"), currentLink: p("opt/current") },
		backupsDir: p("var/backups"),
		rootDir: p("root"),
		enabled: true,
		...over,
	});
	return { db, uploads, service };
}

/** Uploads and checks the release `NEW`, so that it is the pending one. */
async function pend(uploads: UpdateUploadStore, migrations = 31) {
	const b = signedBuild(key, { version: NEW, migrations });
	const { tarball } = b;
	const { uploadId } = await uploads.begin({
		fileName: NAME,
		sizeBytes: tarball.length,
	});
	await uploads.write(uploadId, 0, Readable.from([tarball]), tarball.length);
	await uploads.finish(uploadId, b.manifest, b.signature);
	return { tarball, uploadId };
}

const until = async (fn: () => boolean | Promise<boolean>) => {
	for (let i = 0; i < 400; i += 1) {
		if (await fn()) return;
		await new Promise((r) => setTimeout(r, 5));
	}
	throw new Error("timed out");
};

const statusFile = (over: Partial<NeoRunStatusFile>) =>
	writeFileSync(
		p("root/status.json"),
		JSON.stringify({
			runId: "0123456789abcdef",
			kind: "update",
			state: "running",
			exitCode: null,
			version: NEW,
			message: null,
			at: 1,
			...over,
		}),
	);

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-update-service-"));
	mkdirSync(p("root"), { recursive: true });
	now = 1_800_000_000_000;
	calls = [];
	failOp = null;
	release(OLD, 28);
	activate(OLD, now - 1000);
});
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	rmSync(dir, { recursive: true, force: true });
});

describe("apply", () => {
	test("copies the database, stages, starts the installer, and ends with the run `running`", async () => {
		const { db, uploads, service } = make();
		db.$client
			.prepare(
				"insert into setting (key, value, updated_at) values ('k', '\"v\"', 1)",
			)
			.run();
		const { uploadId } = await pend(uploads);
		const started = await service.apply(NEW, WHO);
		expect(started).toMatchObject({
			kind: "update",
			fromVersion: OLD,
			toVersion: NEW,
			state: "preparing",
			fromMigrations: 28,
			toMigrations: 31,
		});
		await service.settled();
		expect(uploads.pending()).toBeNull();

		expect(calls.map((c) => c.op)).toEqual([
			"neo.update.stage",
			"neo.update.apply",
		]);
		// the root check takes no argument: the files have fixed names
		expect(calls[0]?.args).toEqual({});
		const state = await service.state();
		expect(state.active).toMatchObject({
			id: started.id,
			state: "running",
			dbCopy: `pre-update-${OLD}.db`,
		});
		// the copy is a real, readable SQLite file of the live database, private to neo
		const copyPath = p(`var/backups/pre-update-${OLD}.db`);
		expect(statSync(copyPath).mode & 0o777).toBe(0o600);
		const copy = new Database(copyPath, { readonly: true });
		expect(
			copy.prepare("select value from setting where key = 'k'").pluck().get(),
		).toBe('"v"');
		copy.close();
		expect(readdirSync(p("var/backups"))).toEqual([`pre-update-${OLD}.db`]);
		expect(existsSync(p("var/updates/pending.tar.gz"))).toBe(false);
		void uploadId;
		const rows = db
			.select()
			.from(auditTable)
			.all()
			.map((r) => r.action);
		expect(rows).toEqual(
			expect.arrayContaining([
				"neo.update start",
				"neo.update installer started",
			]),
		);
		expect(
			db
				.select()
				.from(auditTable)
				.all()
				.every((r) => r.actor === "owner-1" || r.actor === null),
		).toBe(true);
	});

	test("the typed version must match, and there must be an upload", async () => {
		const { uploads, service } = make();
		await expect(service.apply(NEW, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await pend(uploads);
		await expect(service.apply("something else", WHO)).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(service.apply("", WHO)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toEqual([]);
		expect((await service.state()).active).toBeNull();
	});

	test("a second apply while a run is going is refused", async () => {
		const { uploads, service } = make();
		await pend(uploads);
		await service.apply(NEW, WHO);
		await expect(service.apply(NEW, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await service.settled();
	});

	test("a failing helper ends the run as failed with its message, and keeps the upload for another try", async () => {
		failOp = {
			op: "neo.update.stage",
			error: new NeoError(
				"INVALID",
				"The checksum does not match the uploaded file",
			),
		};
		const { uploads, service } = make();
		await pend(uploads);
		const started = await service.apply(NEW, WHO);
		await service.settled();
		const last = (await service.state()).last;
		expect(last).toMatchObject({
			id: started.id,
			state: "failed",
			message: "The checksum does not match the uploaded file",
		});
		expect(uploads.pending()).not.toBeNull();
		failOp = null;
		await service.apply(NEW, WHO);
		await service.settled();
		expect(calls.filter((c) => c.op === "neo.update.apply")).toHaveLength(1);
		expect((await service.state()).active?.state).toBe("running");
	});

	test("an unexpected error shows the owner a plain sentence, not the error", async () => {
		failOp = {
			op: "neo.update.apply",
			error: new Error("ENOENT: /secret/path") as unknown as NeoError,
		};
		const { uploads, service } = make();
		await pend(uploads);
		await service.apply(NEW, WHO);
		await service.settled();
		const last = (await service.state()).last;
		expect(last?.message).not.toContain("/secret");
		expect(last?.state).toBe("failed");
	});

	test("a host that cannot update itself says so", async () => {
		const { service } = make({ enabled: false });
		await expect(service.apply(NEW, WHO)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect((await service.state()).available).toBe(false);
	});

	test("only the newest three copies of the database are kept", async () => {
		const { service } = make();
		for (const [i, v] of ["v1", "v2", "v3", "v4"].entries()) {
			await service.backupDatabase("pre-update", v);
			const when = new Date(Date.now() - 100_000 + i * 1000);
			utimesSync(p(`var/backups/pre-update-${v}.db`), when, when);
		}
		await service.backupDatabase("pre-update", "v5");
		expect(readdirSync(p("var/backups")).sort()).toEqual([
			"pre-update-v3.db",
			"pre-update-v4.db",
			"pre-update-v5.db",
		]);
		await service.backupDatabase("pre-rollback", "x");
		expect(readdirSync(p("var/backups")).length).toBe(4);
	});
});

describe("following a run (reconcile)", () => {
	async function running(
		over: Partial<NeoUpdateServiceDeps> = {},
		version = { version: OLD, migrations: 28 },
	) {
		const made = make(over, version);
		await pend(made.uploads);
		const row = await made.service.apply(NEW, WHO);
		await made.service.settled();
		return { ...made, row };
	}

	test("a successful installer, and neod now running the new version, is success", async () => {
		const a = await running();
		statusFile({ state: "succeeded", exitCode: 0 });
		// the server that starts after the update is the new release
		const next = new NeoUpdateService({
			...(a.service as unknown as { d: NeoUpdateServiceDeps }).d,
			running: { version: NEW, migrations: 31, arch: "amd64" },
		});
		await next.reconcile();
		expect((await next.state()).last).toMatchObject({
			state: "succeeded",
			message: null,
		});
		expect((await next.state()).active).toBeNull();
	});

	test("an installer that says succeeded while neod still runs the old release is not a success", async () => {
		const a = await running();
		statusFile({ state: "succeeded", exitCode: 0 });
		await a.service.reconcile();
		expect((await a.service.state()).last).toMatchObject({
			state: "failed",
			message: expect.stringContaining(`still runs ${OLD}`),
		});
	});

	test("a failed installer carries its message", async () => {
		const a = await running();
		statusFile({
			state: "failed",
			exitCode: 1,
			message: "The installer failed (exit code 1)",
		});
		await a.service.reconcile();
		expect((await a.service.state()).last).toMatchObject({
			state: "failed",
			message: "The installer failed (exit code 1)",
		});
	});

	test("a run still going stays active; the status of another run does not count", async () => {
		const a = await running();
		statusFile({ state: "running" });
		await a.service.reconcile();
		expect((await a.service.state()).active?.state).toBe("running");
		statusFile({ runId: "ffffffffffffffff", state: "failed", exitCode: 1 });
		await a.service.reconcile();
		expect((await a.service.state()).active?.state).toBe("running");
	});

	test("no result for 20 minutes: failed, with the reason", async () => {
		const a = await running();
		now += 21 * 60_000;
		await a.service.reconcile();
		expect((await a.service.state()).last).toMatchObject({
			state: "failed",
			message: expect.stringContaining("no result within 20 minutes"),
		});
	});

	test("a run that was only preparing when neod ended is failed on the next start, and nothing was changed", async () => {
		const { db, service } = make();
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at) values ('aaaaaaaaaaaaaaaa', 'update', ?, ?, 'preparing', 28, 31, 'owner', ?)",
			)
			.run(OLD, NEW, now);
		await service.reconcile();
		expect((await service.state()).last).toMatchObject({
			state: "failed",
			message: expect.stringContaining("nothing was changed"),
		});
	});

	test("garbage in the status file is ignored", async () => {
		const a = await running();
		writeFileSync(p("root/status.json"), "{not json");
		await a.service.reconcile();
		expect((await a.service.state()).active?.state).toBe("running");
		writeFileSync(p("root/status.json"), "x".repeat(20_000));
		await a.service.reconcile();
		expect((await a.service.state()).active?.state).toBe("running");
	});
});

describe("the installer log", () => {
	test("is the tail of the file, redacted and without control characters, for the newest run only", async () => {
		const { uploads, service, db } = make();
		await pend(uploads);
		const row = await service.apply(NEW, WHO);
		await service.settled();
		statusFile({ state: "running" });
		writeFileSync(
			p("root/install.log"),
			`stage 10\n\u001b[32mgreen\u001b[0m\nTOKEN=abcd1234efgh ok\nline\u0007bell\nhttps://user:hunter2@example.org/x\n${"x\n".repeat(600)}`,
		);
		const log = await service.log(row.id);
		expect(log.truncated).toBe(true);
		expect(log.lines.length).toBe(400);
		writeFileSync(
			p("root/install.log"),
			"stage 10\n\u001b[32mgreen\u001b[0m\nTOKEN=abcd1234efgh ok\nline\u0007bell\nhttps://user:hunter2@example.org/x\n",
		);
		const short = await service.log(row.id);
		expect(short.lines).toEqual([
			"stage 10",
			"green",
			"TOKEN=[redacted] ok",
			"line bell",
			"https://[redacted]@example.org/x",
		]);
		await expect(service.log("0000000000000000")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		// an older run has no log of its own
		db.$client
			.prepare(
				"update neo_update set started_at = started_at - 1000 where id = ?",
			)
			.run(row.id);
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at) values ('bbbbbbbbbbbbbbbb', 'update', ?, ?, 'failed', 1, 1, 'o', ?)",
			)
			.run(NEW, "x", now);
		expect(await service.log(row.id)).toEqual({ lines: [], truncated: false });
	});
});

describe("rollback", () => {
	function twoReleases(newMigrations = 31) {
		release(NEW, newMigrations);
		activate(NEW, now);
		utimesSync(
			p(`opt/releases/${OLD}`),
			new Date(now - 10_000),
			new Date(now - 10_000),
		);
	}

	test("offers the release the last successful update replaced, with the database copy it made", async () => {
		twoReleases();
		const { db, service } = make({}, { version: NEW, migrations: 31 });
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at, finished_at, db_copy) values ('cccccccccccccccc', 'update', ?, ?, 'succeeded', 28, 31, 'o', ?, ?, ?)",
			)
			.run(OLD, NEW, now - 5000, now - 4000, `pre-update-${OLD}.db`);
		mkdirSync(p("var/backups"), { recursive: true });
		writeFileSync(p(`var/backups/pre-update-${OLD}.db`), "x", { mode: 0o600 });
		const state = await service.state();
		expect(state.rollback).toEqual({
			version: OLD,
			migrations: 28,
			needsDatabaseCopy: true,
			dbCopy: `pre-update-${OLD}.db`,
		});
		expect(state.releases.map((r) => [r.version, r.active])).toEqual([
			[NEW, true],
			[OLD, false],
		]);
	});

	test("an older release with fewer migrations is refused unless the database copy goes with it", async () => {
		twoReleases();
		const { db, service } = make({}, { version: NEW, migrations: 31 });
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at, finished_at) values ('cccccccccccccccc', 'update', ?, ?, 'succeeded', 28, 31, 'o', ?, ?)",
			)
			.run(OLD, NEW, now - 5000, now - 4000);
		await expect(service.rollback(OLD, false, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("database copy"),
		});
		await expect(service.rollback(OLD, true, WHO)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(service.rollback("wrong", true, WHO)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toEqual([]);
	});

	test("a rollback waits for work that a restart would cut off", async () => {
		twoReleases(28);
		const why = "A disk is being set up or formatted. Wait until that is done.";
		const { db, service } = make(
			{ restartBlocked: () => why },
			{ version: NEW, migrations: 28 },
		);
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at, finished_at) values ('cccccccccccccccc', 'update', ?, ?, 'succeeded', 28, 28, 'o', ?, ?)",
			)
			.run(OLD, NEW, now - 5000, now - 4000);
		await expect(service.rollback(OLD, false, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
			message: why,
		});
		expect(calls).toEqual([]);
	});

	test("with the same number of migrations, rollback needs no copy; the helper is asked with exactly the release", async () => {
		twoReleases(28);
		const { db, service } = make({}, { version: NEW, migrations: 28 });
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at, finished_at) values ('cccccccccccccccc', 'update', ?, ?, 'succeeded', 28, 28, 'o', ?, ?)",
			)
			.run(OLD, NEW, now - 5000, now - 4000);
		const started = await service.rollback(OLD, false, WHO);
		expect(started).toMatchObject({
			kind: "rollback",
			fromVersion: NEW,
			toVersion: OLD,
			state: "preparing",
		});
		await service.settled();
		expect(calls[0]).toEqual({
			op: "neo.update.rollback",
			args: { release: OLD, restoreDatabase: false },
		});
		expect((await service.state()).active).toMatchObject({
			kind: "rollback",
			state: "running",
		});
	});

	test("with the database copy: the current data is kept first, then the helper restores the older copy", async () => {
		twoReleases();
		const { db, service } = make({}, { version: NEW, migrations: 31 });
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at, finished_at) values ('cccccccccccccccc', 'update', ?, ?, 'succeeded', 28, 31, 'o', ?, ?)",
			)
			.run(OLD, NEW, now - 5000, now - 4000);
		mkdirSync(p("var/backups"), { recursive: true });
		writeFileSync(p(`var/backups/pre-update-${OLD}.db`), "x", { mode: 0o600 });
		await service.rollback(OLD, true, WHO);
		await service.settled();
		expect(calls[0]?.args).toEqual({ release: OLD, restoreDatabase: true });
		expect(existsSync(p(`var/backups/pre-rollback-${NEW}.db`))).toBe(true);
		expect(statSync(p(`var/backups/pre-rollback-${NEW}.db`)).mode & 0o777).toBe(
			0o600,
		);
	});

	const updated = (db: ReturnType<typeof make>["db"], migrations = 31) =>
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at, finished_at) values ('cccccccccccccccc', 'update', ?, ?, 'succeeded', 28, ?, 'o', ?, ?)",
			)
			.run(OLD, NEW, migrations, now - 5000, now - 4000);

	test("what an older neod would not know on the data disks refuses the way back, on the page and here", async () => {
		twoReleases();
		let why: string | null = "Move this back first: the data of shop";
		const asked: (string | null)[] = [];
		const { db, service } = make(
			{
				leftBehind: async (copy) => {
					asked.push(copy);
					return why;
				},
			},
			{ version: NEW, migrations: 31 },
		);
		updated(db);
		mkdirSync(p("var/backups"), { recursive: true });
		writeFileSync(p(`var/backups/pre-update-${OLD}.db`), "x", { mode: 0o600 });
		expect((await service.state()).rollback).toMatchObject({ refused: why });
		await expect(service.rollback(OLD, true, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
			message: why,
		});
		expect(asked).toEqual([`pre-update-${OLD}.db`, `pre-update-${OLD}.db`]);
		expect(service.lastRun()?.kind).toBe("update");
		expect(calls).toEqual([]);
		why = null;
		expect((await service.state()).rollback).not.toHaveProperty("refused");
		await service.rollback(OLD, true, WHO);
		await service.settled();
		expect(calls[0]?.args).toEqual({ release: OLD, restoreDatabase: true });
	});

	test("something moved to a disk while the database is copied stops it before anything changed", async () => {
		twoReleases();
		let asked = 0;
		const { db, service } = make(
			{ leftBehind: async () => (++asked > 1 ? "Moved meanwhile" : null) },
			{ version: NEW, migrations: 31 },
		);
		updated(db);
		mkdirSync(p("var/backups"), { recursive: true });
		writeFileSync(p(`var/backups/pre-update-${OLD}.db`), "x", { mode: 0o600 });
		await service.rollback(OLD, true, WHO);
		await service.settled();
		expect(calls).toEqual([]);
		expect(service.lastRun()).toMatchObject({
			state: "failed",
			message: "Moved meanwhile",
		});
	});

	test("without the database copy nothing is forgotten, so nothing is asked; what cannot be told refuses", async () => {
		twoReleases(28);
		const { db, service } = make(
			{
				leftBehind: async () => {
					throw new Error("no answer");
				},
			},
			{ version: NEW, migrations: 28 },
		);
		updated(db, 28);
		mkdirSync(p("var/backups"), { recursive: true });
		writeFileSync(p(`var/backups/pre-update-${OLD}.db`), "x", { mode: 0o600 });
		expect((await service.state()).rollback).not.toHaveProperty("refused");
		await expect(service.rollback(OLD, true, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("neod cannot tell now"),
		});
		await service.rollback(OLD, false, WHO);
		await service.settled();
		expect(calls[0]?.args).toEqual({ release: OLD, restoreDatabase: false });
	});

	test.each([
		["it changed the database and there is a data disk", 31, true, true],
		["there is no data disk", 31, false, false],
		["the database is as it was", 28, true, false],
	])(
		"after an update that was undone the page and Home say what not to do when %s",
		async (_what, migrations, disks, says) => {
			const { db, service } = make({ hasDataDisks: () => disks });
			updated(db, migrations);
			expect((await service.state()).careful).toBeUndefined();
			db.$client.prepare("update neo_update set state = 'rolled-back'").run();
			const item = service
				.attention()
				.find((i) => i.id.startsWith("neo-update-careful"));
			expect(item?.title ?? null).toBe(
				says ? "Do not deploy apps until neod is up to date again" : null,
			);
			const { careful } = await service.state();
			if (says) expect(careful).toContain("Until neod is up to date again");
			else expect(careful).toBeUndefined();
			// also long after the failed run has left Home
			now += 30 * 24 * 60 * 60 * 1000;
			expect(
				service.attention().some((i) => i.id.startsWith("neo-update-careful")),
			).toBe(says);
		},
	);

	test("after a successful rollback there is no earlier release to offer", async () => {
		twoReleases(28);
		activate(OLD, now + 1000);
		const { db, service } = make({}, { version: OLD, migrations: 28 });
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at, finished_at) values ('dddddddddddddddd', 'rollback', ?, ?, 'succeeded', 28, 28, 'o', ?, ?)",
			)
			.run(NEW, OLD, now - 5000, now - 4000);
		expect((await service.state()).rollback).toBeNull();
		await expect(service.rollback(NEW, false, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("a host with no history offers the release activated just before the running one", async () => {
		twoReleases(28);
		const { service } = make({}, { version: NEW, migrations: 28 });
		expect((await service.state()).rollback).toMatchObject({
			version: OLD,
			needsDatabaseCopy: false,
			dbCopy: null,
		});
	});

	test("with only one release there is nothing to roll back to", async () => {
		const { service } = make();
		expect((await service.state()).rollback).toBeNull();
	});
});

// ---- the feed: check, channel, "Update now" ----

describe("after a rollback with the database copy", () => {
	test("the next start takes the notes over from the replaced database, once", async () => {
		const { db, service } = make();
		mkdirSync(p("var/backups"), { recursive: true });
		const copy = p(`var/backups/pre-rollback-${NEW}.db`);
		await db.$client.backup(copy);
		const old = new Database(copy);
		old
			.prepare(
				"insert into backup_note (run_id, item_id, note, keep, updated_at) values ('r1', 'neo', null, 'forever', 5)",
			)
			.run();
		old.close();
		const notes = () =>
			db.$client.prepare("select run_id from backup_note").all();
		service.start();
		service.stop();
		expect(notes()).toEqual([{ run_id: "r1" }]);
		// removed by the owner afterwards: it does not come back
		db.$client.exec("delete from backup_note");
		service.start();
		service.stop();
		expect(notes()).toEqual([]);
	});

	/** A copy of a rollback that holds one choice, taken at `at`. */
	const rollbackCopy = async (
		db: ReturnType<typeof make>["db"],
		at: number,
	) => {
		mkdirSync(p("var/backups"), { recursive: true });
		const copy = p(`var/backups/pre-rollback-${NEW}.db`);
		await db.$client.backup(copy);
		const old = new Database(copy);
		old
			.prepare(
				"insert into backup_note (run_id, item_id, note, keep, updated_at) values ('r1', 'neo', null, '7d', 5)",
			)
			.run();
		old.close();
		utimesSync(copy, new Date(at), new Date(at));
	};
	const rows = (db: ReturnType<typeof make>["db"]) =>
		db.$client.prepare("select run_id from backup_note").all();

	test("a restore that replaces the database does not bring a removed choice back", async () => {
		const { db, service } = make();
		await rollbackCopy(db, now);
		service.start();
		service.stop();
		// the owner removes it, then neod is restored from a backup older than the rollback
		db.$client.exec("delete from backup_note; delete from setting");
		service.start();
		service.stop();
		expect(rows(db)).toEqual([]);
	});

	test("a rollback that never replaced the database gives nothing to take over", async () => {
		const { db, service } = make({}, { version: NEW, migrations: 31 });
		// the run of the rollback is still here: a replaced database would not hold it
		db.$client
			.prepare(
				"insert into neo_update (id, kind, from_version, to_version, state, from_migrations, to_migrations, actor, started_at) values ('dddddddddddddddd', 'rollback', ?, ?, 'failed', 31, 28, 'o', ?)",
			)
			.run(NEW, OLD, now - 1000);
		await rollbackCopy(db, now);
		service.start();
		service.stop();
		expect(rows(db)).toEqual([]);
	});

	test("a copy of a version without notes is passed over", async () => {
		const errors: string[] = [];
		const { service } = make({ onError: (what) => errors.push(what) });
		mkdirSync(p("var/backups"), { recursive: true });
		const old = new Database(p(`var/backups/pre-rollback-${OLD}.db`));
		old.exec("create table setting (key text)");
		old.close();
		service.start();
		service.stop();
		expect(errors.filter((e) => e.includes("notes"))).toEqual([]);
	});
});

describe("the feed", () => {
	interface FakeFeed extends ReleaseFeed {
		checks: number;
		downloads: string[];
		result: NeoUpdateCheck;
		/** Bytes the download writes instead of the real tarball. */
		bytes: Buffer | null;
	}

	function fakeFeed(candidate: SignedBuild | null): FakeFeed {
		const feed: FakeFeed = {
			checks: 0,
			downloads: [],
			bytes: null,
			result: {
				checkedAt: now,
				ok: true,
				channel: "release",
				...(candidate
					? {
							latestSeen: {
								version: candidate.version,
								channel: "release",
								published: "2027-01-12T10:04:11Z",
							},
							candidate: {
								version: candidate.version,
								channel: "release",
								published: "2027-01-12T10:04:11Z",
								security: false,
								notes: "",
								size: candidate.tarball.length,
								keyId: key.keyId,
								manifest: candidate.manifest,
								signature: candidate.signature,
							},
						}
					: {}),
			},
			async check() {
				feed.checks += 1;
				return feed.result;
			},
			async download(c, into, onProgress) {
				feed.downloads.push(c.version);
				const data = feed.bytes ?? candidate?.tarball ?? Buffer.alloc(0);
				writeFileSync(into, data);
				onProgress(data.length);
				return {
					bytes: data.length,
					sha256: createHash("sha256").update(data).digest("hex"),
				};
			},
		};
		return feed;
	}

	const withFeed = (
		feed: ReleaseFeed,
		over: Partial<NeoUpdateServiceDeps> = {},
	) =>
		make({
			feed,
			keys: async () => [asReleaseKey(key)],
			highest: async () => null,
			...over,
		});

	test("check stores what the feed said, and a second check within a minute is refused", async () => {
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		const { service } = withFeed(feed);
		const first = await service.check();
		expect(first?.candidate?.version).toBe(NEW);
		expect((await service.state()).feed).toMatchObject({
			channel: "release",
			autoCheck: true,
			check: { ok: true, candidate: { version: NEW } },
			keys: [],
		});
		await expect(service.check()).rejects.toBeInstanceOf(CheckTooSoon);
		now += 61_000;
		await service.check();
		expect(feed.checks).toBe(2);
	});

	/** A look that offers at once and finishes when the test says so. */
	function heldFeed() {
		const looks: {
			finish: (result: NeoUpdateCheck) => void;
			offer: (result: NeoUpdateCheck) => void;
		}[] = [];
		const feed = fakeFeed(null);
		feed.check = (offer) =>
			new Promise((finish) => {
				looks.push({ finish, offer: offer ?? (() => undefined) });
			});
		return { feed, looks };
	}
	/** An offer of `version` whose one skipped release is in `state`. */
	function offering(
		version: string,
		state: "loading" | "checked",
		channel: "release" | "beta" = "release",
	): NeoUpdateCheck {
		const base = fakeFeed(signedBuild(key, { version })).result;
		return {
			...base,
			channel,
			candidate: base.candidate && {
				...base.candidate,
				skipped: {
					releases: [
						{
							version: "1.0.1",
							channel: "release",
							security: false,
							state,
							notes: state === "checked" ? "older" : "",
						},
					],
					more: 0,
					moreNightly: 0,
					older: false,
				},
			},
		};
	}
	const storedState = async (service: NeoUpdateService) => {
		const check = (await service.state()).feed.check;
		return [
			check?.candidate?.version,
			check?.candidate?.skipped?.releases[0]?.state,
		];
	};

	test("check answers with the offer and keeps it while the skipped notes still load", async () => {
		const { feed, looks } = heldFeed();
		const { service } = withFeed(feed);
		const asked = service.check();
		looks[0]?.offer(offering(NEW, "loading"));
		expect((await asked)?.candidate?.version).toBe(NEW);
		expect(await storedState(service)).toEqual([NEW, "loading"]);
		looks[0]?.finish(offering(NEW, "checked"));
		await service.settled();
		expect(await storedState(service)).toEqual([NEW, "checked"]);
	});

	test("rows that no look is loading any more read as unchecked", async () => {
		const { feed, looks } = heldFeed();
		const { service } = withFeed(feed);
		const asked = service.check();
		looks[0]?.finish(offering(NEW, "loading"));
		await asked;
		await service.settled();
		expect(await storedState(service)).toEqual([NEW, "unchecked"]);
	});

	test("an earlier look never writes over a later one", async () => {
		const { feed, looks } = heldFeed();
		const { service } = withFeed(feed);
		const first = service.check();
		const second = service.setChannel("release", WHO);
		looks[1]?.finish(offering("1.3.0", "checked"));
		await second;
		looks[0]?.finish(offering("1.2.0", "checked"));
		await first;
		await service.settled();
		expect(await storedState(service)).toEqual(["1.3.0", "checked"]);
	});

	test("a look of a channel that was left writes nothing", async () => {
		const { feed, looks } = heldFeed();
		const { service } = withFeed(feed);
		const first = service.check();
		const switched = service.setChannel("beta", WHO);
		looks[0]?.offer(offering("1.2.0", "loading"));
		looks[0]?.finish(offering("1.2.0", "checked"));
		await first;
		expect((await service.state()).feed.check).toBeNull();
		looks[1]?.finish(offering("1.3.0-beta.1", "checked", "beta"));
		await switched;
		expect(await storedState(service)).toEqual(["1.3.0-beta.1", "checked"]);
	});

	test("the scheduled look runs only while 'check automatically' is on", async () => {
		const feed = fakeFeed(null);
		const { service, db } = withFeed(feed);
		await service.scheduledCheck();
		expect(feed.checks).toBe(1);
		service.setAutoCheck(false, WHO);
		await service.scheduledCheck();
		expect(feed.checks).toBe(1);
		service.setAutoCheck(true, WHO);
		await service.scheduledCheck();
		expect(feed.checks).toBe(2);
		expect(
			db
				.select()
				.from(auditTable)
				.all()
				.map((r) => r.action),
		).toEqual(
			expect.arrayContaining([
				"neo.update autocheck off",
				"neo.update autocheck on",
			]),
		);
		service.stop();
	});

	test("a new channel is stored, audited, and looked at at once", async () => {
		const feed = fakeFeed(null);
		const { service, db } = withFeed(feed);
		expect(service.channel()).toBe("release");
		await service.setChannel("beta", WHO);
		expect(service.channel()).toBe("beta");
		expect(feed.checks).toBe(1);
		expect(
			db
				.select()
				.from(auditTable)
				.all()
				.map((r) => r.action),
		).toContain("neo.update channel beta");
	});

	test("Update now downloads, checks, copies the database and starts the installer; the run says where it came from", async () => {
		const build = signedBuild(key, { version: NEW, migrations: 31 });
		const feed = fakeFeed(build);
		const { service, uploads } = withFeed(feed);
		await service.check();
		const started = await service.update(NEW, WHO);
		expect(started).toMatchObject({
			kind: "update",
			toVersion: NEW,
			state: "preparing",
			source: "feed",
			channel: "release",
			signedBy: key.keyId,
		});
		await service.settled();
		expect(feed.downloads).toEqual([NEW]);
		expect(calls.map((c) => c.op)).toEqual([
			"neo.update.stage",
			"neo.update.apply",
		]);
		expect((await service.state()).active?.state).toBe("running");
		expect(uploads.pending()).toBeNull();
	});

	test("a download that does not match its manifest is thrown away: failed, nothing handed to the helper", async () => {
		const build = signedBuild(key, { version: NEW });
		const feed = fakeFeed(build);
		feed.bytes = Buffer.concat([
			build.tarball.subarray(0, -1),
			Buffer.from([1]),
		]);
		const { service, uploads } = withFeed(feed);
		await service.check();
		const started = await service.update(NEW, WHO);
		await service.settled();
		expect((await service.state()).last).toMatchObject({
			id: started.id,
			state: "failed",
		});
		expect(calls).toEqual([]);
		expect(uploads.pending()).toBeNull();
		expect(uploads.inProgress()).toBeNull();
		expect(
			existsSync(p("var/updates")) ? readdirSync(p("var/updates")) : [],
		).toEqual([]);
	});

	test("only the build the last check offered can be updated to", async () => {
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		const { service } = withFeed(feed);
		await expect(service.update(NEW, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await service.check();
		await expect(service.update("9.9.9", WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(feed.downloads).toEqual([]);
	});

	test("a check that failed still holds the last candidate, but it cannot be installed", async () => {
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		feed.result = { ...feed.result, ok: false, error: "The check failed" };
		const { service } = withFeed(feed);
		await service.check();
		expect((await service.state()).feed?.check?.candidate?.version).toBe(NEW);
		await expect(service.update(NEW, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(feed.downloads).toEqual([]);
	});

	test("a nightly build left in the stored check is refused on a host that follows the release channel", async () => {
		const nightly = "1.1.0-nightly.202701141000.g1234567";
		const feed = fakeFeed(signedBuild(key, { version: nightly }));
		const { service } = withFeed(feed);
		expect(service.channel()).toBe("release");
		await service.check();
		await expect(service.update(nightly, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("channel"),
		});
		expect(feed.downloads).toEqual([]);
		expect(calls).toEqual([]);
	});

	test("a switch of channel since the check refuses the old offer", async () => {
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		const { service } = withFeed(feed);
		await service.check();
		// the feed (a fake) keeps answering for the release channel, like a look that failed after the switch
		await service.setChannel("beta", WHO);
		await expect(service.update(NEW, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("channel"),
		});
		expect(feed.downloads).toEqual([]);
	});

	test("the stored manifest is checked again: a key that is gone since the check refuses the update", async () => {
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		let trusted = true;
		const { service } = withFeed(feed, {
			keys: async () => (trusted ? [asReleaseKey(key)] : []),
		});
		await service.check();
		trusted = false;
		await expect(service.update(NEW, WHO)).rejects.toBeTruthy();
		expect(feed.downloads).toEqual([]);
	});

	test("a build that the rules no longer allow (the running release moved on) is refused", async () => {
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		const { service } = withFeed(feed, { highest: async () => "2.0.0" });
		await service.check();
		await expect(service.update(NEW, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(feed.downloads).toEqual([]);
	});

	test("an automatic update of a stack or an app that is running holds it back", async () => {
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		const { service } = withFeed(feed, { autoUpdateBusy: () => true });
		await service.check();
		await expect(service.update(NEW, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(feed.downloads).toEqual([]);
	});

	test("work that a restart would cut off holds an update and a rollback back, up to the moment the run is written down", async () => {
		const why = "A disk is being set up or formatted. Wait until that is done.";
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		let reason: string | null = why;
		const { service } = withFeed(feed, { restartBlocked: () => reason });
		await service.check();
		await expect(service.update(NEW, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
			message: why,
		});
		expect(feed.downloads).toEqual([]);
		// it starts between the first question and the row of the run
		let asked = 0;
		const late = withFeed(feed, {
			restartBlocked: () => (++asked > 1 ? why : null),
		});
		await late.service.check();
		await expect(late.service.update(NEW, WHO)).rejects.toMatchObject({
			message: why,
		});
		expect(late.service.underWay()).toBe(false);
		reason = null;
		await service.update(NEW, WHO);
		expect(service.underWay()).toBe(true);
	});

	test("an update refused after its download was given a place gives that place back", async () => {
		const why = "A disk is being set up or formatted. Wait until that is done.";
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		let asked = 0;
		const { service } = withFeed(feed, {
			restartBlocked: () => (++asked === 2 ? why : null),
		});
		await service.check();
		await expect(service.update(NEW, WHO)).rejects.toMatchObject({
			message: why,
		});
		await service.update(NEW, WHO);
		expect(service.underWay()).toBe(true);
	});

	test("a hardware check on the box holds neod's own update back, with the reason, and lets it go when the check is over", async () => {
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		let reason: string | null =
			"busy: a hardware check is running on this server";
		const { service } = withFeed(feed, { startBlocked: () => reason });
		await service.check();
		await expect(service.update(NEW, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "busy: a hardware check is running on this server",
		});
		expect(feed.downloads).toEqual([]);
		reason = null;
		await service.update(NEW, WHO);
		expect(feed.downloads.length).toBeGreaterThan(0);
	});

	test("an uploaded build that waits blocks Update now; a second update while one runs is refused", async () => {
		const feed = fakeFeed(signedBuild(key, { version: NEW }));
		const { service, uploads } = withFeed(feed);
		await service.check();
		await pend(uploads);
		await expect(service.update(NEW, WHO)).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("a rolled-back run: the installer's reason, the key and the state `rolled-back` are kept", async () => {
		const build = signedBuild(key, { version: NEW });
		const feed = fakeFeed(build);
		const { service } = withFeed(feed);
		await service.check();
		await service.update(NEW, WHO);
		await service.settled();
		statusFile({
			state: "rolled-back",
			exitCode: 1,
			reason: "The new release did not answer after the switch",
			keyId: key.keyId,
			channel: "release",
		});
		await service.reconcile();
		const last = (await service.state()).last;
		expect(last).toMatchObject({
			state: "rolled-back",
			reason: "The new release did not answer after the switch",
			signedBy: key.keyId,
		});
		expect((await service.state()).active).toBeNull();
		const items = service.attention();
		expect(items.map((i) => i.id)).toContain(`neo-update-failed:${last?.id}`);
	});
});
