import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { SleepStore } from "../../sleep/store.js";
import { opId } from "../../stacks/test-support.js";
import {
	DB_COMPOSE,
	type DockerBackupRig,
	dockerBackupRig,
} from "../docker/test-support.js";
import {
	ENV_KEYS_SCRIPT,
	MYSQL_DUMP_SCRIPT,
	MYSQL_LOAD_SCRIPT,
	POSTGRES_DUMP_SCRIPT,
	POSTGRES_LOAD_SCRIPT,
	shArgv,
} from "./scripts.js";

let rig: DockerBackupRig;
beforeEach(async () => {
	rig = await dockerBackupRig();
});
afterEach(async () => {
	await rig.close();
});

/** A database stack that is set up for backups, with the dump of `db` switched on. */
async function dbStack(enabled = true) {
	await rig.setUp();
	await rig.deploy("pg", DB_COMPOSE);
	const row = rig.service.requireStack("pg");
	await rig.service.dumps.set(row, [
		{ service: "db", engine: "postgres", enabled },
	]);
	return row;
}

const dbContainer = async () =>
	(await rig.h.host.docker.containers({ project: "pg", all: true }))[0];

describe("a backup with a database dump", () => {
	test("the dump is taken before the stack is stopped and is backed up from a private folder mounted at /dumps", async () => {
		await dbStack();
		let seen: {
			mode: number;
			dirMode: number;
			text: string;
			states: string[];
		} | null = null;
		rig.restic.onBackup = async (spec) => {
			const mount = spec.mounts.find((m) => m.target === "/dumps");
			const file = join(mount?.source ?? "", "db.sql.gz");
			seen = {
				mode: statSync(file).mode & 0o777,
				dirMode: statSync(mount?.source ?? "").mode & 0o777,
				text: gunzipSync(readFileSync(file)).toString(),
				states: (
					await rig.h.host.docker.containers({ project: "pg", all: true })
				).map((c) => c.state),
			};
		};
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		const job = rig.h.jobs.get(jobId);
		expect(job?.state).toBe("succeeded");
		// the dump ran while the database was up; the files were copied while it was stopped
		expect(rig.databases.calls.filter((c) => c.kind === "dump")).toMatchObject([
			{ state: "running" },
		]);
		expect(seen).toMatchObject({
			mode: 0o600,
			dirMode: 0o700,
			states: ["exited"],
		});
		expect((seen as unknown as { text: string }).text).toContain(
			"PostgreSQL database cluster dump",
		);
		expect(job?.steps.map((s) => s.label)).toEqual([
			"Check target",
			"Database dumps",
			"Stop stack",
			"Back up",
			"Start stack",
			"Retention",
		]);
		const [call] = rig.restic.calledWith("backup");
		expect(call?.spec.mounts.find((m) => m.target === "/dumps")).toMatchObject({
			readOnly: true,
			type: "bind",
		});
		expect(rig.restic.repo?.snapshots[0]).toMatchObject({
			paths: expect.arrayContaining(["/dumps"]),
			tags: expect.arrayContaining(["dump:db", "stopped"]),
		});
		expect(job?.result).toMatchObject({ dumps: [{ service: "db" }] });
	});

	test("the staging folder is gone afterwards", async () => {
		await dbStack();
		let staged = "";
		rig.restic.onBackup = (spec) => {
			staged = spec.mounts.find((m) => m.target === "/dumps")?.source ?? "";
		};
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		expect(staged).not.toBe("");
		expect(existsSync(staged)).toBe(false);
	});

	test("a dump that is switched off is not taken", async () => {
		await dbStack(false);
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		expect(rig.databases.calls.filter((c) => c.kind === "dump")).toHaveLength(
			0,
		);
		const [call] = rig.restic.calledWith("backup");
		expect(call?.spec.mounts.map((m) => m.target)).not.toContain("/dumps");
		expect(rig.h.jobs.get(jobId)?.steps.map((s) => s.label)).not.toContain(
			"Database dumps",
		);
	});

	test("a failed dump: the files still back up and the run is failed with the sentence of the dump", async () => {
		await dbStack();
		rig.databases.fail.set("*", {
			code: 1,
			stderr: "pg_dumpall: error: connection to server failed\n",
		});
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(rig.restic.calledWith("backup")).toHaveLength(1);
		expect(rig.restic.repo?.snapshots).toHaveLength(1);
		const [run] = rig.service.runs({ limit: 5 });
		expect(run).toMatchObject({ result: "failed" });
		expect(run?.error).toBe(
			"The dump of db failed: pg_dumpall: error: connection to server failed",
		);
		// no dump in that snapshot, and the stack runs again
		expect(rig.restic.repo?.snapshots[0]?.tags).not.toContain("dump:db");
		expect(rig.restic.repo?.snapshots[0]?.paths).not.toContain("/dumps");
		expect((await dbContainer())?.state).toBe("running");
		// the retention of the files still ran
		expect(rig.h.jobs.get(jobId)?.steps.at(-1)).toMatchObject({
			label: "Retention",
			state: "done",
		});
		// and the settings say why
		expect(await rig.service.dumps.view(row())).toMatchObject([
			{
				service: "db",
				lastError:
					"The dump of db failed: pg_dumpall: error: connection to server failed",
			},
		]);
	});

	test("the next good backup clears the failure and records the size", async () => {
		await dbStack();
		rig.databases.fail.set("*", { code: 1, stderr: "boom\n" });
		await rig.done((await rig.service.runNow("pg")).jobId);
		rig.databases.fail.clear();
		rig.h.now.value += 60_000;
		await rig.done((await rig.service.runNow("pg")).jobId);
		const [db] = await rig.service.dumps.view(row());
		expect(db).toMatchObject({ lastError: null, lastAt: expect.any(Number) });
		expect(db?.lastBytes).toBeGreaterThan(0);
	});

	test("a dump that has no room on this disk fails and says so, the files are still backed up", async () => {
		await dbStack();
		// the whole disk is the reserve: nothing may be written
		rig.jobDeps.statfs = () => ({ capacityBytes: 2 ** 40, availableBytes: 0 });
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		expect(await rig.service.dumps.view(row())).toMatchObject([
			{
				service: "db",
				lastError: expect.stringMatching(
					/The dump of db failed: .*free disk space/,
				),
			},
		]);
		expect(rig.restic.repo?.snapshots[0]?.tags).not.toContain("dump:db");
	});

	test("a service with no running container fails its dump, not the whole run's files", async () => {
		await dbStack();
		const c = await dbContainer();
		await rig.h.host.docker.containerAction(c?.id as string, "stop");
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(rig.service.runs({ limit: 1 })[0]?.error).toMatch(
			/^The dump of db failed: /,
		);
		expect(rig.restic.calledWith("backup")).toHaveLength(1);
	});

	test("only the fixed scripts reach the container, and no credential is anywhere", async () => {
		const { password } = await rig.setUp();
		await rig.deploy("pg", DB_COMPOSE);
		await rig.service.dumps.set(rig.service.requireStack("pg"), [
			{ service: "db", engine: "postgres", enabled: true },
		]);
		await rig.service.dumps.view(rig.service.requireStack("pg"));
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		const allowed = new Set(
			[
				ENV_KEYS_SCRIPT,
				POSTGRES_DUMP_SCRIPT,
				MYSQL_DUMP_SCRIPT,
				POSTGRES_LOAD_SCRIPT,
				MYSQL_LOAD_SCRIPT,
			].map((script) => JSON.stringify(shArgv(script))),
		);
		expect(rig.databases.calls.length).toBeGreaterThan(0);
		for (const call of rig.databases.calls)
			expect(allowed.has(JSON.stringify(call.argv))).toBe(true);
		const text = [
			JSON.stringify(rig.h.jobs.get(jobId)),
			readFileSync(join(rig.h.dirs.jobs, jobId, "log"), "utf8"),
		].join("\n");
		expect(text).not.toContain(password);
	});
});

function row() {
	return rig.service.requireStack("pg");
}

const ASLEEP = (mode: "stop" | "pause") => ({
	settings: {
		idleMinutes: 30 as const,
		mode,
		readyPath: "/",
		readyTimeout: 120,
		ignorePaths: [],
		policies: {},
	},
	state: "asleep" as const,
	stateSince: 1,
	lastActivityAt: 1,
	keepUntil: 0,
	lastError: null,
});

describe("a sleeping stack", () => {
	test.each([
		["stop", "exited"],
		["pause", "paused"],
	] as const)(
		"(%s) its database runs for the dump and is put back",
		async (mode, asleep) => {
			const row = await dbStack();
			const { jobId: slept } = await rig.h.service.sleepAction(
				"pg",
				mode,
				opId(),
			);
			await rig.h.jobs.ended(slept);
			new SleepStore(rig.h.db).save(row.id, ASLEEP(mode));
			const { jobId } = await rig.service.runNow("pg");
			await rig.done(jobId);
			expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
			expect(
				rig.databases.calls.filter((c) => c.kind === "dump"),
			).toMatchObject([{ state: "running" }]);
			expect((await dbContainer())?.state).toBe(asleep);
		},
	);

	test("a database that is not ready yet is asked again", async () => {
		const row = await dbStack();
		const { jobId: slept } = await rig.h.service.sleepAction(
			"pg",
			"stop",
			opId(),
		);
		await rig.h.jobs.ended(slept);
		new SleepStore(rig.h.db).save(row.id, ASLEEP("stop"));
		rig.databases.fail.set("*", { code: 1, stderr: "connection refused\n" });
		setTimeout(() => rig.databases.fail.clear(), 1500);
		const { jobId } = await rig.service.runNow("pg");
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(
			rig.databases.calls.filter((c) => c.kind === "dump").length,
		).toBeGreaterThan(1);
		expect((await dbContainer())?.state).toBe("exited");
	}, 20_000);
});
