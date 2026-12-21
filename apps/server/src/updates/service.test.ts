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
import { type HelperOp, NeoError, type NeoRunStatusFile } from "@neo/shared";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit as auditTable } from "../db/schema.js";
import { releaseTarGz } from "./fixtures.js";
import { NeoUpdateService, type NeoUpdateServiceDeps } from "./service.js";
import { UpdateUploadStore } from "./upload.js";

const NAME = "neo-0.0.0-new0002-linux-amd64.tar.gz";
const WHO = { actor: "owner-1", ip: "10.0.0.5" };
const OLD = "0.0.0-old0001";
const NEW = "0.0.0-new0002";

let dir: string;
let now: number;
let calls: { op: string; args: unknown }[];
let failOp: { op: HelperOp; error: NeoError } | null;
const cleanup: Array<() => void> = [];

const p = (name: string) => join(dir, name);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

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
	const tarball = releaseTarGz({ version: NEW, migrations });
	const { uploadId } = await uploads.begin({
		fileName: NAME,
		sizeBytes: tarball.length,
	});
	await uploads.write(uploadId, 0, Readable.from([tarball]), tarball.length);
	await uploads.finish(uploadId, `${sha(tarball)}  ${NAME}`);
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
