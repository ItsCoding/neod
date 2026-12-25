import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
	NEO_ITEM_ID,
	NEO_SELF_CONTENTS,
	NEO_SELF_STOPPED_FILE,
	NeoSelfStagedMeta,
	NeoSelfStoppedStacks,
} from "@neo/shared";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { backupRun } from "../../db/schema.js";
import type { JobImpl } from "../../jobs/service.js";
import { tarEntries } from "../browse/tar-zip.js";
import {
	APP_COMPOSE,
	type DockerBackupRig,
	dockerBackupRig,
} from "../docker/test-support.js";
import type { ItemsService } from "../items/service.js";
import { wireBackupItems } from "../items/wiring.js";
import { BackupNotes } from "../notes.js";
import { createNeoBackupJob } from "./backup.js";
import { attachNeoSelfBackup } from "./index.js";
import { type NeoSelfPaths, SELF_MOUNTS } from "./paths.js";
import { reportSelfRestore } from "./report.js";
import { createNeoRestoreJob } from "./restore.js";

let rig: DockerBackupRig;
let items: ItemsService;
let paths: NeoSelfPaths;
let base: string;
let helperCalls: { op: string; args: unknown }[];
let started: { kind: string; params: Record<string, unknown> }[];
let detach: (() => void) | undefined;
/** Where Memory says its conversations are. */
let conversations: () => Promise<{
	dir: string;
	mark: string | null;
	partial?: true;
} | null>;

const write = (path: string, text: string, mode = 0o600) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text, { mode });
};

beforeEach(async () => {
	base = mkdtempSync(join(process.cwd(), "node_modules", ".neo-b2-"));
	const at = (...p: string[]) => join(base, ...p);
	paths = {
		db: at("state", "neo.db"),
		secretKey: at("state", "secret.key"),
		stagingRoot: at("state", "staging"),
		restoredRoot: at("state", "restored"),
		stacksRoot: at("srv", "stacks"),
		stacksState: at("state", "stacks"),
		wallpaperDir: at("state", "wallpaper"),
		iconsDir: at("state", "icons"),
		notesDir: at("state", "notes"),
		memoryRestoredDir: at("state", "memory-restored"),
		envFile: at("etc", "neo.env"),
	};
	write(paths.secretKey, "the vault key");
	write(`${paths.secretKey}.recovery`, "the recovery blob");
	write(paths.envFile, "NEO_PORT=8080\n", 0o640);
	write(join(paths.stacksRoot, "app", "compose.yaml"), "services: {}\n");
	write(join(paths.stacksState, "app.env"), "A=1\n");
	write(join(paths.wallpaperDir, "w.webp"), "wallpaper");
	write(join(paths.notesDir, "n.txt"), "note");
	// no icons folder on this host: its mount is left out
	const memory = at("memory");
	write(join(memory, "p1", "s1.mem"), "sealed");
	conversations = async () => ({ dir: memory, mark: null });

	const holder: { rig?: DockerBackupRig } = {};
	const deps = () => (holder.rig as DockerBackupRig).jobDeps;
	rig = await dockerBackupRig({
		extraJobs: [
			createNeoBackupJob(deps) as JobImpl<unknown>,
			createNeoRestoreJob(deps, {
				outcomeWaitMs: 200,
				outcomePollMs: 10,
			}) as JobImpl<unknown>,
		],
	});
	holder.rig = rig;
	await rig.setUp();
	items = wireBackupItems({
		db: rig.h.db,
		clock: () => rig.h.now.value,
		zone: () => rig.zone.value,
		jobs: rig.h.jobs,
		dockerBackups: rig.service,
		restoredRoot: paths.restoredRoot,
		onError: () => {},
	});
	helperCalls = [];
	const call = rig.h.host.helper.call.bind(rig.h.host.helper);
	rig.h.host.helper.call = ((op: string, args: unknown) => {
		helperCalls.push({ op, args });
		return call(op as never, args as never);
	}) as typeof rig.h.host.helper.call;
	started = [];
	const start = rig.h.jobs.start.bind(rig.h.jobs);
	rig.h.jobs.start = ((kind: string, params: Record<string, unknown>) => {
		started.push({ kind, params });
		return start(kind as never, params as never);
	}) as typeof rig.h.jobs.start;
	detach = attach()?.detach;
});
const attach = () =>
	attachNeoSelfBackup({
		items,
		db: rig.h.db,
		jobs: rig.h.jobs,
		restic: rig.service,
		clock: () => rig.h.now.value,
		zone: () => rig.zone.value,
		paths,
		conversations: () => conversations(),
	});
afterEach(async () => {
	detach?.();
	items.stop();
	await rig.close();
	rmSync(base, { recursive: true, force: true });
});

const stagingBase = () => join(paths.stagingRoot, "neo-self");
const stagedRuns = () =>
	existsSync(stagingBase()) ? readdirSync(stagingBase()) : [];

async function backup(trigger: "manual" | "scheduled" = "manual") {
	const { jobId } = await items.runNow(NEO_ITEM_ID);
	await rig.done(jobId);
	rig.h.now.value += 60_000;
	return jobId;
}

describe("a restore point of neod", () => {
	test("says which run made it", async () => {
		await backup();
		const [point] = await items.points(NEO_ITEM_ID);
		expect(point?.runId).toBe(items.runs({ itemId: NEO_ITEM_ID })[0]?.id);
	});
});

describe("the neod item", () => {
	test("can run once its backup is attached, and not before", async () => {
		expect(items.neo?.canRun()).toBe(true);
		detach?.();
		detach = undefined;
		expect(items.neo?.canRun()).toBe(false);
		await expect(items.runNow(NEO_ITEM_ID)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});

describe("backing up neod", () => {
	test("is one snapshot tagged item:neo with exactly the mounts of the contents list, all read-only", async () => {
		const jobId = await backup();
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
		const [call] = rig.restic.calledWith("backup");
		expect(call?.args).toEqual(
			expect.arrayContaining([
				"--host",
				"neo",
				"--tag",
				"neo",
				"--tag",
				"item:neo",
				"--one-file-system",
			]),
		);
		const mine = (call?.spec.mounts ?? []).filter((m) =>
			m.target.startsWith("/neo-self/"),
		);
		// icons do not exist on this host: no mount, no failure
		const expected = SELF_MOUNTS.filter((m) => m.id !== "desktop-icons").map(
			(m) => m.target,
		);
		expect(mine.map((m) => m.target).sort()).toEqual(expected.sort());
		for (const m of mine) {
			expect(m.readOnly).toBe(true);
			expect(m.type).toBe("bind");
		}
		// the repository and the cache are the only other mounts
		expect(
			(call?.spec.mounts ?? [])
				.filter((m) => !m.target.startsWith("/neo-self/"))
				.map((m) => m.target)
				.sort(),
		).toEqual(["/cache", "/repo"]);
		// what is backed up is the mount points, nothing else of the host
		const backedUp = (call?.args ?? []).filter((a) =>
			a.startsWith("/neo-self/"),
		);
		expect(backedUp.sort()).toEqual(expected.sort());
		// every mounted entry of the contents list is there
		const ids = new Set(
			SELF_MOUNTS.filter((m) => mine.some((x) => x.target === m.target)).map(
				(m) => m.content,
			),
		);
		for (const c of NEO_SELF_CONTENTS.included)
			expect(ids.has(c.id)).toBe(true);
	});

	test("the snapshot holds the database copy, the vault key (0600 while staged), the configuration and neod's folders", async () => {
		const modes: Record<string, number> = {};
		rig.restic.onBackup = (spec) => {
			for (const [id, file] of [
				["vault-key", "secret.key"],
				["vault-key", "secret.key.recovery"],
				["config", "neo.env"],
				["database", "neo.db"],
			] as const) {
				const mount = spec.mounts.find((m) => m.target === `/neo-self/${id}`);
				if (mount)
					modes[`${id}/${file}`] =
						statSync(join(mount.source, file)).mode & 0o777;
			}
			// the staging folder itself is private
			const mount = spec.mounts.find((m) => m.target === "/neo-self/database");
			modes.staged = statSync(join(mount?.source ?? "", "..")).mode & 0o777;
		};
		await backup();
		expect(modes).toEqual({
			"vault-key/secret.key": 0o600,
			"vault-key/secret.key.recovery": 0o600,
			"config/neo.env": 0o600,
			"database/neo.db": 0o600,
			staged: 0o700,
		});
		const snapshot = rig.restic.repo?.snapshots.find((s) =>
			s.tags.includes("item:neo"),
		);
		const files = snapshot?.files ?? new Map();
		expect(files.get("/neo-self/vault-key/secret.key")?.toString()).toBe(
			"the vault key",
		);
		expect(
			files.get("/neo-self/stack-files/projects/app/compose.yaml")?.toString(),
		).toBe("services: {}\n");
		expect(
			files.get("/neo-self/stack-files/generated/app.env")?.toString(),
		).toBe("A=1\n");
		expect(files.get("/neo-self/notes-files/n.txt")?.toString()).toBe("note");
		// the database copy is a real SQLite database with neo's tables
		const copy = join(base, "copy.db");
		writeFileSync(
			copy,
			files.get("/neo-self/database/neo.db") ?? Buffer.alloc(0),
		);
		const db = new Database(copy, { readonly: true });
		expect(db.prepare("select count(*) as n from backup_item").get()).toEqual({
			n: expect.any(Number),
		});
		db.close();
	});

	test("removes the staging folder when the run is over, and when it fails", async () => {
		await backup();
		expect(stagedRuns()).toEqual([]);
		rig.restic.fail.backup = "no space left on device";
		const { jobId } = await items.runNow(NEO_ITEM_ID);
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(stagedRuns()).toEqual([]);
		const runs = items.runs({ itemId: NEO_ITEM_ID, limit: 5 });
		expect(runs[0]).toMatchObject({ result: "failed" });
		expect(runs[0]?.error).toContain("no space left");
	});

	test("without the vault key nothing is staged and nothing is backed up", async () => {
		rmSync(paths.secretKey);
		await expect(items.runNow(NEO_ITEM_ID)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(stagedRuns()).toEqual([]);
		expect(rig.restic.calledWith("backup")).toHaveLength(0);
	});

	test("a staging folder that no run owns is swept at the next start", async () => {
		mkdirSync(join(stagingBase(), "stale"), { recursive: true });
		rig.h.now.value += 3 * 24 * 3_600_000;
		// the clock of the rig is far ahead of the real file time: the leftover is old
		await backup();
		expect(stagedRuns()).toEqual([]);
	});

	test("applies the item's retention to its own series and appears as restore points", async () => {
		await items.setSchedule(NEO_ITEM_ID, {
			mode: "own",
			at: "04:00",
			days: [],
			retention: { daily: 1, weekly: 0, monthly: 0 },
		});
		const scheduled = async () => {
			const { jobId } = (await items.registry
				.require("neo")
				.start(NEO_ITEM_ID, "scheduled")) as {
				jobId: string;
			};
			await rig.done(jobId);
			rig.h.now.value += 60_000;
			items.ledger.settle();
			return rig.restic.repo?.snapshots.at(-1)?.id as string;
		};
		const first = await scheduled();
		await scheduled();
		expect(rig.restic.forgets.map((x) => x.ids)).toEqual([[first]]);
		const points = await items.points(NEO_ITEM_ID);
		expect(points).toHaveLength(1);
		expect(items.list().find((i) => i.id === NEO_ITEM_ID)).toMatchObject({
			state: "protected",
		});
	});

	test("what a run left behind that was cut off is removed when neod starts, not a day later", async () => {
		const left = join(stagingBase(), randomUUID());
		const young = join(stagingBase(), randomUUID());
		for (const folder of [left, young])
			write(join(folder, "vault-key", "secret.key"), "the vault key");
		const now = rig.h.now.value / 1000;
		utimesSync(left, now - 7_200, now - 7_200);
		utimesSync(young, now - 60, now - 60);
		detach?.();
		const wired = attachNeoSelfBackup({
			items,
			db: rig.h.db,
			jobs: rig.h.jobs,
			restic: rig.service,
			clock: () => rig.h.now.value,
			zone: () => rig.zone.value,
			paths,
		});
		detach = wired?.detach;
		await wired?.onReady();
		expect(existsSync(left)).toBe(false);
		expect(existsSync(young)).toBe(true);
	});

	test("refuses a second run while one is running", async () => {
		rig.restic.onBackup = async () => {
			await expect(items.runNow(NEO_ITEM_ID)).rejects.toMatchObject({
				code: "CONFLICT",
			});
		};
		await backup();
	});
});

describe("Memory's conversations in neod's backup", () => {
	const mountOfMemory = () =>
		rig.restic
			.calledWith("backup")
			.at(-1)
			?.spec.mounts?.find((m) => m.target === "/neo-self/memory");
	const lastRun = () => items.runs({ itemId: NEO_ITEM_ID, limit: 1 })[0];
	/** A retention that forgets every backup but the newest of a day. */
	const short = () =>
		items.setSchedule(NEO_ITEM_ID, {
			mode: "own",
			at: "04:00",
			days: [],
			retention: { daily: 1, weekly: 0, monthly: 0 },
		});
	const scheduled = async () => {
		const { jobId } = (await items.registry
			.require("neo")
			.start(NEO_ITEM_ID, "scheduled")) as { jobId: string };
		await rig.done(jobId);
		rig.h.now.value += 60_000;
		items.ledger.settle();
	};

	test("are read from where Memory has them, not from where a restore puts them", async () => {
		await backup();
		expect(mountOfMemory()).toMatchObject({
			source: join(base, "memory"),
			readOnly: true,
		});
		const snapshot = rig.restic.repo?.snapshots.at(-1);
		expect(snapshot?.files?.get("/neo-self/memory/p1/s1.mem")?.toString()).toBe(
			"sealed",
		);
	});

	test("when they cannot be read, the run goes through, says so, is not complete and keeps the last that has them", async () => {
		await short();
		await scheduled();
		conversations = async () => {
			throw new Error("The NAS share nas1 is not mounted");
		};
		await scheduled();
		expect(mountOfMemory()).toBeUndefined();
		expect(lastRun()).toMatchObject({
			result: "succeeded",
			warnings: 1,
			error: expect.stringContaining("conversations of Memory are not in"),
		});
		// the one before may be the last that has them
		expect(rig.restic.forgets).toEqual([]);
		expect(items.attention()).toContainEqual(
			expect.objectContaining({ title: "Backup of neod is not complete" }),
		);
	});

	test("a share without its mark is not taken for them", async () => {
		const mark = join(base, "memory", ".neo-memory");
		conversations = async () => ({ dir: join(base, "memory"), mark });
		await backup();
		items.ledger.settle();
		expect(mountOfMemory()).toBeUndefined();
		expect(lastRun()).toMatchObject({ warnings: 1 });
	});

	/** As a NAS hands them out: with its mark, and read by neod itself. */
	const onShare = (extra: { partial?: true } = {}) => {
		const mark = join(base, "memory", ".neo-memory");
		write(mark, "mark");
		conversations = async () => ({
			dir: join(base, "memory"),
			mark,
			...extra,
		});
		return mark;
	};
	const snapshots = () => rig.restic.repo?.snapshots ?? [];
	const ofNeod = () => snapshots().filter((s) => s.tags.includes("item:neo"));
	const archives = () =>
		snapshots().filter((s) => s.tags.includes("part:conversations"));
	/** What the newest archive holds. */
	const inArchive = async () => {
		const out: Record<string, string> = {};
		const data = archives().at(-1)?.files?.get("/conversations.tar");
		for await (const entry of tarEntries(
			(async function* () {
				yield data ?? Buffer.alloc(0);
			})(),
		)) {
			const parts: Buffer[] = [];
			for await (const chunk of entry.body) parts.push(chunk);
			out[entry.name] = Buffer.concat(parts).toString();
		}
		return out;
	};
	const long = join("p3", `${"x".repeat(60)}`, `${"y".repeat(60)}.mem`);

	test("a share that goes after it was looked at, and leaves an empty folder, gives no archive", async () => {
		const mark = onShare();
		const empty = join(base, "empty");
		mkdirSync(empty);
		conversations = async () => ({ dir: empty, mark });
		const { runOnceStream } = rig.restic;
		const docker = rig.h.host.docker as { runOnceStream: unknown };
		docker.runOnceStream = (spec: Parameters<typeof runOnceStream>[0]) => {
			rmSync(mark, { force: true });
			return runOnceStream(spec);
		};
		await backup();
		items.ledger.settle();
		expect(archives()).toEqual([]);
		expect(ofNeod().at(-1)?.tags).not.toContain("conversations:apart");
		expect(lastRun()).toMatchObject({
			warnings: 1,
			error: expect.stringContaining("conversations of Memory are not in"),
		});
	});

	describe("the archive of a deleted backup", () => {
		const newest = async () =>
			(await items.points(NEO_ITEM_ID)).sort((a, b) => b.at - a.at)[0]
				?.pointId as string;

		test("goes with that backup, and no other does", async () => {
			onShare();
			await backup();
			write(join(base, "memory", "p2", "s2.mem"), "sealed 2");
			await backup();
			expect(archives()).toHaveLength(2);
			await items.deletePoint(NEO_ITEM_ID, await newest());
			expect(ofNeod()).toHaveLength(1);
			expect(archives()).toHaveLength(1);
			expect(await inArchive()).not.toHaveProperty("p2/s2.mem");
			await items.deletePoint(NEO_ITEM_ID, await newest());
			expect(snapshots()).toEqual([]);
		});

		test("stays while a backup runs, whose own archive has no backup yet", async () => {
			onShare();
			await backup();
			const first = await newest();
			let during: number | undefined;
			rig.restic.onBackup = async () => {
				rig.restic.onBackup = null;
				await items.deletePoint(NEO_ITEM_ID, first);
				during = archives().length;
			};
			await backup();
			expect(during).toBe(2);
			// the run itself cleans up at its end
			expect(ofNeod()).toHaveLength(1);
			expect(archives()).toHaveLength(1);
			expect(archives()[0]?.tags).toContain(
				`of:${ofNeod()[0]
					?.tags.find((t) => t.startsWith("run:"))
					?.slice(4)}`,
			);
		});

		test("goes within a day where it was left behind and no backup runs any more", async () => {
			onShare();
			await backup();
			const left = ofNeod()[0];
			rig.restic.repo?.snapshots.splice(snapshots().indexOf(left as never), 1);
			expect(archives()).toHaveLength(1);
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
			try {
				detach?.();
				const attached = attach();
				detach = attached?.detach;
				await attached?.onReady();
				expect(archives()).toHaveLength(1);
				await vi.advanceTimersByTimeAsync(3_600_000);
				await vi.waitFor(() => expect(archives()).toEqual([]));
				// and it is not looked for again before a day has passed
				const before = rig.restic.calls.length;
				rig.h.now.value += 3_600_000;
				await vi.advanceTimersByTimeAsync(3_600_000);
				await new Promise((done) => setTimeout(done, 50));
				expect(rig.restic.calls).toHaveLength(before);
				rig.h.now.value += 86_400_000;
				await vi.advanceTimersByTimeAsync(3_600_000);
				await vi.waitFor(() =>
					expect(rig.restic.calls.length).toBeGreaterThan(before),
				);
			} finally {
				vi.useRealTimers();
			}
		});
	});

	test("from a share they go into the repository as neod reads them, and nothing of them is written to neod's disk", async () => {
		onShare();
		write(join(base, "memory", "p2", "s2.mem"), "sealed 2".repeat(300));
		write(join(base, "memory", long), "a long name");
		rig.restic.onBackup = (spec) => {
			const staged = spec.mounts.find(
				(m) => m.target === "/neo-self/database",
			)?.source;
			expect(readdirSync(join(staged as string, ".."))).not.toContain("memory");
		};
		await backup();
		items.ledger.settle();
		// no container is given the share
		for (const { spec } of rig.restic.calls)
			for (const mount of spec.mounts)
				expect(mount.source).not.toContain(join(base, "memory"));
		expect(await inArchive()).toEqual({
			".neo-memory": "mark",
			"p1/s1.mem": "sealed",
			"p2/s2.mem": "sealed 2".repeat(300),
			[long]: "a long name",
		});
		// as the page about restoring by hand has it
		const listed = spawnSync("tar", ["-t"], {
			input: archives()[0]?.files?.get("/conversations.tar"),
			encoding: "utf8",
		});
		expect(listed.stderr).toBe("");
		expect(listed.stdout.trim().split("\n")).toContain(long);
		expect(ofNeod()).toHaveLength(1);
		expect(ofNeod()[0]?.tags).toContain("conversations:apart");
		expect(lastRun()?.warnings ?? 0).toBe(0);
		expect(lastRun()?.error).toBeNull();
		expect(stagedRuns()).toEqual([]);
		// the archive is no backup of neod by itself
		expect(await items.points(NEO_ITEM_ID)).toHaveLength(1);
	});

	test("a file that refuses to be read is said to be missing, and everything else is backed up", async () => {
		onShare();
		write(join(base, "memory", "p2", "s2.mem"), "sealed 2");
		chmodSync(join(base, "memory", "p2", "s2.mem"), 0o000);
		await scheduled();
		expect(Object.keys(await inArchive())).toEqual([
			".neo-memory",
			"p1/s1.mem",
		]);
		expect(lastRun()).toMatchObject({
			result: "succeeded",
			warnings: 1,
			error: expect.stringContaining("Not all conversations of Memory"),
		});
		expect(items.attention()).toContainEqual(
			expect.objectContaining({ title: "Backup of neod is not complete" }),
		);
	});

	test.each([
		["the folder", "memory"],
		["a folder below it", join("memory", "p1")],
	])(
		"%s refusing to be read does not fail the backup",
		async (_what, below) => {
			onShare();
			chmodSync(join(base, below), 0o000);
			try {
				await backup();
				items.ledger.settle();
				expect(lastRun()).toMatchObject({ result: "succeeded", warnings: 1 });
				expect(ofNeod().at(-1)?.paths).toContain("/neo-self/database");
			} finally {
				chmodSync(join(base, below), 0o700);
			}
		},
	);

	test("a repository that does not take the archive does not fail the rest, which says so", async () => {
		onShare();
		const { runOnceStream } = rig.restic;
		const docker = rig.h.host.docker as { runOnceStream: unknown };
		docker.runOnceStream = (spec: Parameters<typeof runOnceStream>[0]) => {
			const child = runOnceStream(spec);
			child.kill();
			return child;
		};
		await backup();
		items.ledger.settle();
		expect(archives()).toEqual([]);
		expect(ofNeod().at(-1)?.tags).not.toContain("conversations:apart");
		expect(lastRun()).toMatchObject({
			result: "succeeded",
			warnings: 1,
			error: expect.stringContaining("conversations of Memory are not in"),
		});
	});

	test("what Memory could only give in part counts as incomplete", async () => {
		onShare({ partial: true });
		await backup();
		items.ledger.settle();
		expect(await inArchive()).toHaveProperty("p1/s1.mem");
		expect(lastRun()).toMatchObject({
			result: "succeeded",
			warnings: 1,
			error: expect.stringContaining("Not all conversations of Memory"),
		});
	});

	test("old backups go on being cleaned up without them, but the newest that has them all stays, with its archive", async () => {
		await short();
		onShare();
		await scheduled();
		const complete = ofNeod()[0]?.id;
		// from now on a file refuses to be read, and later the share is away
		write(join(base, "memory", "p2", "s2.mem"), "sealed 2");
		chmodSync(join(base, "memory", "p2", "s2.mem"), 0o000);
		await scheduled();
		await scheduled();
		conversations = async () => {
			throw new Error("The NAS share nas1 is not mounted");
		};
		await scheduled();
		await scheduled();
		expect(ofNeod()).toHaveLength(2);
		expect(ofNeod()[0]?.id).toBe(complete);
		expect(archives()).toHaveLength(1);
		expect(await inArchive()).toHaveProperty("p1/s1.mem", "sealed");
		// it is there again: one complete backup, and its archive
		chmodSync(join(base, "memory", "p2", "s2.mem"), 0o600);
		onShare();
		await scheduled();
		expect(ofNeod()).toHaveLength(1);
		expect(ofNeod()[0]?.id).not.toBe(complete);
		expect(archives()).toHaveLength(1);
		expect(await inArchive()).toHaveProperty("p2/s2.mem", "sealed 2");
	});

	describe("restored from such a backup", () => {
		const restored = async () => {
			const [point] = await items.points(NEO_ITEM_ID);
			const { jobId } = await items.restore({
				itemId: NEO_ITEM_ID,
				pointId: point?.pointId as string,
				what: { kind: "whole" },
				where: "copy",
			});
			await rig.done(jobId);
			const view = rig.h.jobs.get(jobId);
			expect(view?.state).toBe("succeeded");
			return {
				note: view?.result?.note,
				folder: join(view?.result?.restoredTo as string, "neo-self"),
			};
		};

		test("they are where every other backup has them", async () => {
			onShare();
			write(join(base, "memory", long), "a long name");
			await backup();
			const { folder, note } = await restored();
			expect(note).toBeUndefined();
			expect(readFileSync(join(folder, "memory", "p1", "s1.mem"), "utf8")).toBe(
				"sealed",
			);
			expect(readFileSync(join(folder, "memory", long), "utf8")).toBe(
				"a long name",
			);
			expect(statSync(join(folder, "memory", long)).mode & 0o777).toBe(0o600);
		});

		test.each([
			["is gone", null],
			["holds a name that leads elsewhere", "../../elsewhere"],
			["is cut off", "cut"],
		])(
			"an archive that %s: everything else is restored, and it says so",
			async (_what, name) => {
				onShare();
				await backup();
				const archive = archives()[0];
				const file = archive?.files?.get("/conversations.tar") as Buffer;
				if (name === null)
					rig.restic.repo?.snapshots.splice(
						snapshots().indexOf(archive as never),
						1,
					);
				else if (name === "cut")
					archive?.files?.set("/conversations.tar", file.subarray(0, 600));
				else file.write(`${name}\0`, 0);
				const { folder, note } = await restored();
				expect(note).toContain("could not be read");
				expect(existsSync(join(folder, "memory"))).toBe(false);
				expect(existsSync(join(folder, "..", "..", "elsewhere"))).toBe(false);
				expect(existsSync(join(folder, "database", "neo.db"))).toBe(true);
			},
		);
	});

	test("none stored: nothing is missing", async () => {
		conversations = async () => null;
		await backup();
		items.ledger.settle();
		expect(mountOfMemory()).toBeUndefined();
		expect(lastRun()?.warnings ?? 0).toBe(0);
		expect(lastRun()?.error).toBeNull();
	});
});

describe("restoring neod", () => {
	async function point() {
		await backup();
		return (await items.points(NEO_ITEM_ID))[0]?.pointId as string;
	}
	const restoreReq = (
		pointId: string,
		where: "copy" | "in-place",
		confirm?: string,
	) =>
		({
			itemId: NEO_ITEM_ID,
			pointId,
			what: { kind: "whole" },
			where,
			...(confirm ? { confirm } : {}),
		}) as const;

	test("as a copy goes into /var/lib/neo/restored/neo-<stamp>, owned by neod, and touches nothing live", async () => {
		const id = await point();
		const { jobId } = await items.restore(restoreReq(id, "copy"));
		await rig.done(jobId);
		const view = rig.h.jobs.get(jobId);
		expect(view?.state).toBe("succeeded");
		const dest = view?.result?.restoredTo as string;
		expect(dest).toMatch(/\/restored\/neo-\d{8}-\d{4}$/);
		expect(
			readFileSync(join(dest, "neo-self", "vault-key", "secret.key"), "utf8"),
		).toBe("the vault key");
		expect(existsSync(join(dest, "neo-self", "database", "neo.db"))).toBe(true);
		expect(helperCalls.filter((c) => c.op === "neo.self.restore")).toEqual([]);
		expect(readFileSync(paths.secretKey, "utf8")).toBe("the vault key");
	});

	test("fifty backups: all are listed, none is pruned, the oldest restores", async () => {
		await backup();
		const newest = rig.restic.repo?.snapshots.at(-1);
		if (!newest) throw new Error("no snapshot");
		const older = rig.restic.seedHistory(newest, 49);
		const points = await items.points(NEO_ITEM_ID);
		expect(points).toHaveLength(50);
		// the rows that remember a pruned snapshot (neod's item keeps its own runs) were not marked
		expect(
			items
				.runs({ itemId: NEO_ITEM_ID, kinds: ["backup"] })
				.filter((r) => r.pruned),
		).toEqual([]);
		const oldest = points.find((p) => p.snapshotId === older[0]?.id);
		expect(oldest).toBeDefined();
		const { jobId } = await items.restore(
			restoreReq(oldest?.pointId as string, "copy"),
		);
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	});

	test("in place refuses without the typed name, whatever the sheet said", async () => {
		const id = await point();
		await expect(
			items.restore(restoreReq(id, "in-place")),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			items.restore(restoreReq(id, "in-place", "Neo")),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(started.filter((s) => s.kind === "neo.restore")).toEqual([]);
		expect(existsSync(paths.restoredRoot)).toBe(false);
	});

	test("in place takes the copy of the current database first, then restores into staging, then asks the helper", async () => {
		const id = await point();
		let copyAtStart: number | null = null;
		const startNow = rig.h.jobs.start;
		rig.h.jobs.start = ((kind: string, params: Record<string, unknown>) => {
			const meta = params.meta as { preRestoreCopy?: string } | undefined;
			if (kind === "neo.restore" && meta?.preRestoreCopy)
				copyAtStart = existsSync(meta.preRestoreCopy)
					? statSync(meta.preRestoreCopy).mode & 0o777
					: null;
			return startNow(kind as never, params as never);
		}) as typeof rig.h.jobs.start;
		const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
		await rig.done(jobId);
		const view = rig.h.jobs.get(jobId);
		expect(view?.state).toBe("succeeded");
		// the copy existed, mode 0600, when the job started
		expect(copyAtStart).toBe(0o600);
		const params = started.find((s) => s.kind === "neo.restore")
			?.params as Record<string, unknown>;
		const meta = NeoSelfStagedMeta.parse(params.meta);
		expect(meta.preRestoreCopy).toMatch(
			/\/restored\/neo-before-\d{8}-\d{4}\/pre-restore\.db$/,
		);
		const copy = new Database(meta.preRestoreCopy as string, {
			readonly: true,
		});
		expect(
			copy.prepare("select count(*) as n from backup_item").get(),
		).toBeTruthy();
		copy.close();
		// the result names where the old data is kept and where the copy is
		expect(view?.result).toMatchObject({
			keptAside: expect.stringMatching(/\/restored\/neo-before-\d{8}-\d{4}$/),
			preRestoreCopy: meta.preRestoreCopy,
		});
		// the helper was asked once, with the staging id and nothing else
		const asked = helperCalls.filter((c) => c.op === "neo.self.restore");
		expect(asked).toHaveLength(1);
		expect(asked[0]?.args).toEqual({ stagingId: params.stagingId });
		// the restored tree and the meta file wait in staging for the swap
		const staged = params.staged as string;
		expect(
			readFileSync(join(staged, "neo-self", "vault-key", "secret.key"), "utf8"),
		).toBe("the vault key");
		expect(
			NeoSelfStagedMeta.parse(
				JSON.parse(readFileSync(join(staged, "meta.json"), "utf8")),
			).runId,
		).toBe(meta.runId);
		// live data is untouched by the job itself: the swap is root's
		expect(readFileSync(paths.secretKey, "utf8")).toBe("the vault key");
	});

	/** One of everything that signs somebody in, written into the live database before it is backed up. */
	const signSomebodyIn = () =>
		rig.h.db.$client.exec(`
			insert into owner (id, password_hash, created_at) values ('owner', 'x', 1) on conflict (id) do nothing;
			insert into session (id, token_hash, owner_id, created_at, last_seen_at, expires_at) values ('s1', 't1', 'owner', 1, 1, 2);
			insert into login_device (id, token_hash, name, created_at, approved_at, approved_via) values ('d1', 'h1', 'Laptop', 1, 1, 'cli');
			insert into app_grant (id, token_hash, kind, person_id, session_id, route_id, host, subject, network, created_at, expires_at, last_seen_at)
				select 'g1', 'g', 'login', id, 's1', 'r', 'wiki.example.com', 's', 'lan', 1, 2, 1 from app_person where kind = 'owner';
		`);
	const signedIn = (path: string) => {
		const client = new Database(path, { readonly: true, fileMustExist: true });
		try {
			return client
				.prepare(
					"select (select count(*) from session where revoked_at is null) as sessions, (select count(*) from login_device where revoked_at is null) as devices, (select count(*) from app_grant) as grants",
				)
				.get();
		} finally {
			client.close();
		}
	};
	const nobody = { sessions: 0, devices: 0, grants: 0 };
	const somebody = { sessions: 1, devices: 1, grants: 1 };
	const stagedDatabase = (root: string) =>
		join(root, "neo-self", "database", "neo.db");

	test("in place hands the swap a database in which nobody is signed in", async () => {
		signSomebodyIn();
		const id = await point();
		const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
		await rig.done(jobId);
		const view = rig.h.jobs.get(jobId);
		expect(view?.state).toBe("succeeded");
		expect(view?.result?.note).toContain("everybody is signed out");
		// the command takes the code of the new device: the hint says where it is
		expect(rig.h.jobs.logLines(jobId, 0, 500, true).lines.join("\n")).toContain(
			"the power button, or sudo neo device approve with the code the page shows",
		);
		const params = started.find((s) => s.kind === "neo.restore")
			?.params as Record<string, unknown>;
		const staged = stagedDatabase(params.staged as string);
		expect(view?.result?.note).toContain("Claude Code and the iPhone upload");
		// the swap moves the database file alone, so all of it has to be in that file
		expect(existsSync(`${staged}-wal`)).toBe(false);
		expect(signedIn(staged)).toEqual(nobody);
		// the live database is not the job's to change
		expect(
			rig.h.db.$client
				.prepare("select count(*) as n from session where revoked_at is null")
				.get(),
		).toEqual({ n: 1 });
	});

	test("in place stops before the stacks when the database cannot be prepared", async () => {
		await rig.deploy("app", APP_COMPOSE);
		const id = await point();
		const snap = rig.restic.repo?.snapshots.find((s) =>
			s.tags.includes("item:neo"),
		);
		snap?.files?.set(
			"/neo-self/database/neo.db",
			Buffer.from("not a database, only some text\n".repeat(20)),
		);
		const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
		await rig.done(jobId);
		const view = rig.h.jobs.get(jobId);
		expect(view?.state).toBe("failed");
		expect(view?.message).toContain("could not be prepared (SQLITE_NOTADB)");
		const containers = await rig.h.host.docker.containers({ project: "app" });
		expect(containers.some((c) => c.state === "running")).toBe(true);
		expect(existsSync(join(paths.restoredRoot, NEO_SELF_STOPPED_FILE))).toBe(
			false,
		);
		expect(helperCalls.filter((c) => c.op === "neo.self.restore")).toEqual([]);
		expect(stagedRuns()).toEqual([]);
	});

	test("as a copy leaves the database as it was backed up", async () => {
		signSomebodyIn();
		const id = await point();
		const { jobId } = await items.restore(restoreReq(id, "copy"));
		await rig.done(jobId);
		const dest = rig.h.jobs.get(jobId)?.result?.restoredTo as string;
		expect(signedIn(stagedDatabase(dest))).toEqual(somebody);
	});

	test("in place refuses while other jobs run (neod stops during the swap)", async () => {
		const id = await point();
		rig.h.jobs.list = (() => [
			{ id: "x", kind: "vm.backup", state: "running" },
			{ id: "y", kind: "vm.backup", state: "queued" },
			{ id: "z", kind: "disk.scan", state: "running" },
		]) as never;
		// the refusal names the kinds, so that an owner (and a failed run) can see what is in the way
		await expect(
			items.restore(restoreReq(id, "in-place", "neo")),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("(vm.backup, disk.scan)"),
		});
		expect(existsSync(paths.restoredRoot)).toBe(false);
	});

	test("in place that fails before the swap removes the staged copy and never calls the helper", async () => {
		const id = await point();
		rig.restic.fail.restore = "pack is damaged";
		const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
		await rig.done(jobId);
		expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
		expect(stagedRuns()).toEqual([]);
		expect(helperCalls.filter((c) => c.op === "neo.self.restore")).toEqual([]);
	});

	describe("the stacks whose folders the swap replaces", () => {
		const running = async (name: string) =>
			(await rig.h.host.docker.containers({ project: name })).filter(
				(c) => c.state === "running",
			).length;
		const stoppedFile = () => join(paths.restoredRoot, NEO_SELF_STOPPED_FILE);

		test("every running stack is stopped before the helper is asked, and named for the neod that starts afterwards", async () => {
			await rig.deploy("app", APP_COMPOSE);
			expect(await running("app")).toBeGreaterThan(0);
			const id = await point();
			let atHelper: number | null = null;
			const call = rig.h.host.helper.call.bind(rig.h.host.helper);
			rig.h.host.helper.call = (async (op: string, args: unknown) => {
				if (op === "neo.self.restore") atHelper = await running("app");
				return call(op as never, args as never);
			}) as typeof rig.h.host.helper.call;
			const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
			await rig.done(jobId);
			expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
			expect(atHelper).toBe(0);
			expect(
				NeoSelfStoppedStacks.parse(
					JSON.parse(readFileSync(stoppedFile(), "utf8")),
				).stacks,
			).toEqual(["app"]);
			// neo restarts and starts them again; the job does not
			expect(await running("app")).toBe(0);
		});

		test("a stack that is not running is left alone, a copy stops nothing", async () => {
			await rig.deploy("app", APP_COMPOSE);
			const id = await point();
			const copy = await items.restore(restoreReq(id, "copy"));
			await rig.done(copy.jobId);
			expect(await running("app")).toBeGreaterThan(0);
			expect(existsSync(stoppedFile())).toBe(false);
		});

		test("when the helper cannot be asked the stacks run again and nothing is left behind", async () => {
			await rig.deploy("app", APP_COMPOSE);
			const id = await point();
			rig.h.host.helper.call = (async (op: string) => {
				if (op === "neo.self.restore") throw new Error("helper is gone");
				return {};
			}) as typeof rig.h.host.helper.call;
			const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
			await rig.done(jobId);
			expect(rig.h.jobs.get(jobId)?.state).toBe("failed");
			expect(await running("app")).toBeGreaterThan(0);
			expect(existsSync(stoppedFile())).toBe(false);
		});

		test("a swap that would be refused is found out before a single stack is stopped: the restore fails and the stacks keep running", async () => {
			await rig.deploy("app", APP_COMPOSE);
			const id = await point();
			// the folder for the replaced data holds something that is not the copy of the database: the swap refuses ("in use")
			const startNow = rig.h.jobs.start;
			rig.h.jobs.start = ((kind: string, params: Record<string, unknown>) => {
				const meta = params.meta as { preRestoreCopy?: string } | undefined;
				if (kind === "neo.restore" && meta?.preRestoreCopy)
					writeFileSync(join(dirname(meta.preRestoreCopy), "other.txt"), "x");
				return startNow(kind as never, params as never);
			}) as typeof rig.h.jobs.start;
			const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
			await rig.done(jobId);
			const view = rig.h.jobs.get(jobId);
			expect(view?.state).toBe("failed");
			expect(view?.message).toMatch(/nothing was changed.*in use/);
			expect(await running("app")).toBeGreaterThan(0);
			expect(existsSync(stoppedFile())).toBe(false);
			expect(helperCalls.filter((c) => c.op === "neo.self.restore")).toEqual(
				[],
			);
		});

		test("a swap that the unit refuses while neod keeps running fails the restore, and the stacks run again (no fresh neod needed)", async () => {
			await rig.deploy("app", APP_COMPOSE);
			const id = await point();
			const call = rig.h.host.helper.call.bind(rig.h.host.helper);
			rig.h.host.helper.call = (async (op: string, args: unknown) => {
				const out = await call(op as never, args as never);
				if (op === "neo.self.restore") {
					// the unit refuses before it stops neo (it could not be stopped, a folder changed): its result is written and neo runs on
					writeFileSync(
						join(paths.restoredRoot, "neo-self-restore.json"),
						JSON.stringify({
							...swapResult(false, true),
							stagingId: (args as { stagingId: string }).stagingId,
							message: "The restore was refused; nothing was changed (test)",
						}),
					);
				}
				return out;
			}) as typeof rig.h.host.helper.call;
			const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
			await rig.done(jobId);
			const view = rig.h.jobs.get(jobId);
			expect(view?.state).toBe("failed");
			expect(view?.message).toContain("nothing was changed (test)");
			expect(await running("app")).toBeGreaterThan(0);
			expect(existsSync(stoppedFile())).toBe(false);
			expect(
				existsSync(join(paths.restoredRoot, "neo-self-restore.json")),
			).toBe(false);
		});

		test("a result of another swap is not mistaken for this one", async () => {
			await rig.deploy("app", APP_COMPOSE);
			const id = await point();
			mkdirSync(paths.restoredRoot, { recursive: true });
			writeFileSync(
				join(paths.restoredRoot, "neo-self-restore.json"),
				JSON.stringify(swapResult(false, true)),
			);
			const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
			await rig.done(jobId);
			expect(rig.h.jobs.get(jobId)?.state).toBe("succeeded");
			expect(await running("app")).toBe(0);
		});

		test("a refusal that comes later than the job waited (neod has run for longer than the old six minutes) is reported by the running neod, which starts the stacks", async () => {
			await rig.deploy("app", APP_COMPOSE);
			const id = await point();
			const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
			await rig.done(jobId);
			expect(await running("app")).toBe(0);
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
			try {
				detach?.();
				const attached = attachNeoSelfBackup({
					items,
					db: rig.h.db,
					jobs: rig.h.jobs,
					restic: rig.service,
					clock: () => rig.h.now.value,
					zone: () => rig.zone.value,
					paths,
				});
				detach = attached?.detach;
				await attached?.onReady();
				await vi.advanceTimersByTimeAsync(20 * 60_000);
				expect(await running("app")).toBe(0);
				writeFileSync(
					join(paths.restoredRoot, "neo-self-restore.json"),
					JSON.stringify(swapResult(false, true)),
				);
				await vi.advanceTimersByTimeAsync(3100);
				vi.useRealTimers();
				await vi.waitFor(async () =>
					expect(await running("app")).toBeGreaterThan(0),
				);
				await vi.waitFor(() => expect(existsSync(stoppedFile())).toBe(false));
			} finally {
				vi.useRealTimers();
			}
		});

		test("the watch leaves the result to a restore job that still waits for it", async () => {
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
			try {
				detach?.();
				let jobRuns = true;
				const list = rig.h.jobs.list.bind(rig.h.jobs);
				rig.h.jobs.list = ((filter?: { kind?: string; active?: boolean }) =>
					filter?.kind === "neo.restore" && jobRuns
						? [{ id: "x", kind: "neo.restore", state: "running" }]
						: list(filter as never)) as never;
				const attached = attachNeoSelfBackup({
					items,
					db: rig.h.db,
					jobs: rig.h.jobs,
					restic: rig.service,
					clock: () => rig.h.now.value,
					zone: () => rig.zone.value,
					paths,
				});
				detach = attached?.detach;
				await attached?.onReady();
				mkdirSync(paths.restoredRoot, { recursive: true });
				const file = join(paths.restoredRoot, "neo-self-restore.json");
				writeFileSync(file, JSON.stringify(swapResult(false, true)));
				await vi.advanceTimersByTimeAsync(9100);
				expect(existsSync(file)).toBe(true);
				jobRuns = false;
				await vi.advanceTimersByTimeAsync(3100);
				await vi.waitFor(() => expect(existsSync(file)).toBe(false));
			} finally {
				vi.useRealTimers();
			}
		});

		const swapResult = (ok: boolean, healthy: boolean) => ({
			v: 1,
			stagingId: "20261215-0230",
			at: 9_000,
			ok,
			healthy,
			message: ok ? "ok" : "the previous data is back",
			keptAside: "/x",
			meta: null,
		});
		const afterSwap = async (result: unknown) => {
			await rig.deploy("app", APP_COMPOSE);
			const id = await point();
			const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
			await rig.done(jobId);
			expect(await running("app")).toBe(0);
			writeFileSync(
				join(paths.restoredRoot, "neo-self-restore.json"),
				JSON.stringify(result),
			);
			detach?.();
			const attached = attachNeoSelfBackup({
				items,
				db: rig.h.db,
				jobs: rig.h.jobs,
				restic: rig.service,
				clock: () => rig.h.now.value,
				zone: () => rig.zone.value,
				paths,
			});
			detach = attached?.detach;
			await attached?.onReady();
		};

		test.each([
			["restored", swapResult(true, true)],
			["undone: the old data is back", swapResult(false, true)],
		])(
			"the neod that starts after the swap (%s) starts them again",
			async (_n, result) => {
				await afterSwap(result);
				await vi.waitFor(async () =>
					expect(await running("app")).toBeGreaterThan(0),
				);
				expect(existsSync(stoppedFile())).toBe(false);
			},
		);

		test("a stack that is not in the restored database is skipped and reported, the others start", async () => {
			await rig.deploy("app", APP_COMPOSE);
			const id = await point();
			const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
			await rig.done(jobId);
			writeFileSync(
				stoppedFile(),
				JSON.stringify({ v: 1, at: 1, stacks: ["gone", "app"] }),
			);
			writeFileSync(
				join(paths.restoredRoot, "neo-self-restore.json"),
				JSON.stringify(swapResult(true, true)),
			);
			const errors: string[] = [];
			detach?.();
			const attached = attachNeoSelfBackup({
				items,
				db: rig.h.db,
				jobs: rig.h.jobs,
				restic: rig.service,
				clock: () => rig.h.now.value,
				zone: () => rig.zone.value,
				paths,
				onError: (what) => errors.push(what),
			});
			detach = attached?.detach;
			await attached?.onReady();
			await vi.waitFor(async () =>
				expect(await running("app")).toBeGreaterThan(0),
			);
			expect(errors.join(" ")).toMatch(/gone/);
		});

		test("the stacks stay stopped while the swap has no result yet", async () => {
			await rig.deploy("app", APP_COMPOSE);
			const id = await point();
			const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
			await rig.done(jobId);
			detach?.();
			const attached = attachNeoSelfBackup({
				items,
				db: rig.h.db,
				jobs: rig.h.jobs,
				restic: rig.service,
				clock: () => rig.h.now.value,
				zone: () => rig.zone.value,
				paths,
			});
			detach = attached?.detach;
			await attached?.onReady();
			expect(await running("app")).toBe(0);
			expect(existsSync(stoppedFile())).toBe(true);
		});
	});

	test("a backup that holds no database is not swapped in", async () => {
		const id = await point();
		const snap = rig.restic.repo?.snapshots.find((s) =>
			s.tags.includes("item:neo"),
		);
		snap?.files?.delete("/neo-self/database/neo.db");
		const { jobId } = await items.restore(restoreReq(id, "in-place", "neo"));
		await rig.done(jobId);
		const view = rig.h.jobs.get(jobId);
		expect(view?.state).toBe("failed");
		expect(view?.message).toContain("no database");
		expect(helperCalls.filter((c) => c.op === "neo.self.restore")).toEqual([]);
	});

	test("refuses single files until B4, a point of another item and an unknown point", async () => {
		const id = await point();
		await expect(
			items.restore({
				itemId: NEO_ITEM_ID,
				pointId: id,
				what: { kind: "paths", paths: ["/neo-self/config/neo.env"] },
				where: "copy",
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		rig.restic.seed({
			time: rig.h.now.value,
			tags: ["neo", "item:other"],
			paths: ["/neo-self/database"],
		});
		const other = rig.restic.repo?.snapshots.at(-1)?.id as string;
		await expect(
			items.restore(restoreReq(other, "copy")),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			items.restore(restoreReq("deadbeef", "copy")),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("deleting a point forgets only a snapshot of neod", async () => {
		const id = await point();
		await items.deletePoint(NEO_ITEM_ID, id);
		expect(rig.restic.repo?.snapshots).toHaveLength(0);
	});
});

describe("the result of a restore in place is reported by the neod that starts after it", () => {
	const resultFile = () => join(paths.restoredRoot, "neo-self-restore.json");
	const put = (value: unknown) => {
		mkdirSync(paths.restoredRoot, { recursive: true });
		writeFileSync(resultFile(), JSON.stringify(value));
	};
	const run = () =>
		reportSelfRestore({
			db: rig.h.db,
			restoredRoot: paths.restoredRoot,
			clock: () => rig.h.now.value,
		});
	const rows = () =>
		rig.h.db
			.select()
			.from(backupRun)
			.all()
			.filter((r) => r.kind === "restore");

	test("a restore that went through is written as a succeeded run, once", async () => {
		put({
			v: 1,
			stagingId: "20261215-0230",
			at: 9_000,
			ok: true,
			healthy: true,
			message: "ok",
			keptAside: "/x",
			meta: {
				runId: "run-9",
				startedAt: 8_000,
				snapshotId: "ab".repeat(8),
				preRestoreCopy: null,
			},
		});
		expect(await run()).toMatchObject({ ok: true });
		expect(rows()).toEqual([
			expect.objectContaining({
				id: "run-9",
				itemId: NEO_ITEM_ID,
				result: "succeeded",
				startedAt: 8_000,
				finishedAt: 9_000,
				error: null,
			}),
		]);
		expect(existsSync(resultFile())).toBe(false);
		expect(await run()).toBeNull();
	});

	test("an undone restore settles the run that began before it as failed, with the reason", async () => {
		rig.h.db
			.insert(backupRun)
			.values({
				id: "run-3",
				itemId: NEO_ITEM_ID,
				kind: "restore",
				trigger: "manual",
				startedAt: 1,
				result: "succeeded",
				finishedAt: 2,
				jobId: null,
			})
			.run();
		put({
			v: 1,
			stagingId: "20261215-0230",
			at: 9_000,
			ok: false,
			healthy: true,
			message:
				"neod did not start with the restored data; the previous data is back",
			keptAside: "/x",
			meta: {
				runId: "run-3",
				startedAt: 1,
				snapshotId: "ab".repeat(8),
				preRestoreCopy: null,
			},
		});
		await run();
		expect(rows()).toEqual([
			expect.objectContaining({
				id: "run-3",
				result: "failed",
				error: expect.stringContaining("previous data is back"),
			}),
		]);
	});

	/** The database that was replaced: a copy of this one with these notes. */
	const replaced = async (
		notes: [string, string, number][],
	): Promise<string> => {
		mkdirSync(paths.restoredRoot, { recursive: true });
		const copy = join(paths.restoredRoot, "replaced.db");
		await rig.h.db.$client.backup(copy);
		const old = new Database(copy);
		for (const [runId, keep, at] of notes)
			old
				.prepare(
					"insert or replace into backup_note (run_id, item_id, note, keep, updated_at) values (?, 'neo', 'v5', ?, ?)",
				)
				.run(runId, keep, at);
		old.close();
		return copy;
	};
	const swapped = (preRestoreCopy: string) =>
		put({
			v: 1,
			stagingId: "20261215-0230",
			at: 9_000,
			ok: true,
			healthy: true,
			message: "ok",
			keptAside: "/x",
			meta: {
				runId: "run-9",
				startedAt: 8_000,
				snapshotId: "ab".repeat(8),
				preRestoreCopy,
			},
		});

	test("notes and choices the restored database does not have come over from the replaced one, a newer one stays", async () => {
		const copy = await replaced([
			["only-there", "forever", 5],
			["older-here", "forever", 7],
			["newer-here", "7d", 3],
		]);
		const here = new BackupNotes(rig.h.db);
		here.set("older-here", "neo", { note: null, keep: "7d" }, 6);
		here.set("newer-here", "neo", { note: null, keep: "forever" }, 4);
		swapped(copy);
		await run();
		expect(
			Object.fromEntries([...here.all()].map(([k, v]) => [k, v.keep])),
		).toEqual({
			"only-there": "forever",
			"older-here": "forever",
			"newer-here": "forever",
		});
	});

	test("a replaced database that cannot be read is reported and the restore still is", async () => {
		mkdirSync(paths.restoredRoot, { recursive: true });
		const copy = join(paths.restoredRoot, "broken.db");
		writeFileSync(copy, "not a database");
		swapped(copy);
		const errors: string[] = [];
		await reportSelfRestore({
			db: rig.h.db,
			restoredRoot: paths.restoredRoot,
			clock: () => rig.h.now.value,
			onError: (what) => errors.push(what),
		});
		expect(errors).toHaveLength(1);
		expect(rows()).toMatchObject([{ result: "succeeded" }]);
		expect(existsSync(resultFile())).toBe(false);
	});

	test("a restore without a run (the command line of a fresh install) is written as a new run", async () => {
		put({
			v: 1,
			stagingId: "20261215-0230",
			at: 9_000,
			ok: true,
			healthy: true,
			message: "ok",
			keptAside: "/x",
			meta: null,
		});
		await run();
		expect(rows()).toHaveLength(1);
		expect(rows()[0]).toMatchObject({ result: "succeeded", startedAt: 9_000 });
	});

	test("a result that comes after neod started (the swap writes it once neod answers) is found by the watch that onReady starts", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
		try {
			detach?.();
			const attached = attachNeoSelfBackup({
				items,
				db: rig.h.db,
				jobs: rig.h.jobs,
				restic: rig.service,
				clock: () => rig.h.now.value,
				zone: () => rig.zone.value,
				paths,
			});
			await attached?.onReady();
			expect(rows()).toHaveLength(0);
			put({
				v: 1,
				stagingId: "20261215-0230",
				at: 9_000,
				ok: true,
				healthy: true,
				message: "ok",
				keptAside: "/x",
				meta: {
					runId: "run-7",
					startedAt: 8_000,
					snapshotId: "ab".repeat(8),
					preRestoreCopy: null,
				},
			});
			await vi.advanceTimersByTimeAsync(3100);
			await vi.waitFor(() =>
				expect(rows().map((r) => r.id)).toEqual(["run-7"]),
			);
			expect(existsSync(resultFile())).toBe(false);
			attached?.detach();
			detach = undefined;
		} finally {
			vi.useRealTimers();
		}
	});

	test("a file that is not a result is removed and reported as nothing", async () => {
		put({ nonsense: true });
		expect(await run()).toBeNull();
		expect(existsSync(resultFile())).toBe(false);
	});
});

describe("a backup of neod of your own and the schedule", () => {
	test("a manual backup at 18:00 does not remove the scheduled one of 02:00", async () => {
		const run = async (at: number, trigger: "scheduled" | "manual") => {
			rig.h.now.value = at;
			const { jobId } = (await items.registry
				.require("neo")
				.start(NEO_ITEM_ID, trigger)) as {
				jobId: string;
			};
			await rig.done(jobId);
			items.ledger.settle();
			return rig.restic.repo?.snapshots.at(-1)?.id as string;
		};
		await run(Date.UTC(2027, 0, 19, 2, 0), "scheduled");
		const night = await run(Date.UTC(2027, 0, 20, 2, 0), "scheduled");
		await run(Date.UTC(2027, 0, 20, 18, 0), "manual");
		expect(rig.restic.repo?.snapshots.map((s) => s.id)).toContain(night);
	});
});
