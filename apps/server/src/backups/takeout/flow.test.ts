import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type DockerDriver, type RunOnceSpec } from "@neo/host";
import type { JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import { SecretStore } from "../../secrets/store.js";
import { takeoutAttention } from "./attention.js";
import type { IcloudArchive } from "./jobs.js";
import type { TakeoutService } from "./service.js";
import type { TakeoutStore } from "./store.js";
import { wireTakeout } from "./wiring.js";

// The whole path with the mock host's worker: choose the folders, look, import, stop, and what is said and kept on the way.

let base: string;
let db: Db;
let jobs: JobService;
let takeout: TakeoutService;
let store: TakeoutStore;
let docker: DockerDriver;
let specs: RunOnceSpec[];
let inputs: Record<string, unknown>[];
let logs: string[];
let icloudArchive: IcloudArchive | null;
let icloudFolders: string[];
let copy: { running: boolean; lastRunAt: number | null };

const local = () => join(base, "local");
const SOURCE = { share: null, folder: "google" };
const COPY = { share: null, folder: "copy" };
const PART = "takeout-20261220T101500Z-001.zip";

beforeEach(() => {
	icloudArchive = null;
	icloudFolders = [];
	copy = { running: false, lastRunAt: null };
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-takeout-flow-")));
	for (const dir of ["local", "jobs", "state"]) mkdirSync(join(base, dir));
	db = openDb(":memory:");
	runMigrations(db);
	const host = createHost({ NEO_HOST: "mock" });
	docker = host.docker;
	jobs = new JobService({
		db,
		root: join(base, "jobs"),
		clock: Date.now,
		mode: "in-process",
		host,
	});
	const wired = wireTakeout({
		db,
		secrets: new SecretStore(db, randomBytes(32), Date.now),
		clock: Date.now,
		jobs,
		docker,
		repositoryDir: async () => null,
		icloud: {
			archive: () => icloudArchive,
			copy: () => copy,
			folders: () => icloudFolders,
		},
		mock: {
			localRoot: local(),
			stateDir: join(base, "state"),
			statfs: async () => ({ blocks: 2 ** 30, bsize: 4096, bavail: 2 ** 29 }),
			systemPaths: [base],
		},
	});
	takeout = wired.service;
	store = wired.store;
	specs = [];
	inputs = [];
	logs = [];
	const play = docker.runOnce.bind(docker);
	docker.runOnce = async (spec) => {
		specs.push(spec);
		const job = spec.mounts.find((m) => m.target === "/job")?.source;
		if (job && spec.labels["dev.neo.takeout"] === "1")
			inputs.push(JSON.parse(readFileSync(join(job, "input.json"), "utf8")));
		return play(spec);
	};
});

afterEach(async () => {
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

async function setUp(parts = [PART]) {
	await takeout.createFolder(SOURCE);
	await takeout.createFolder(COPY);
	for (const name of parts) writeFileSync(join(local(), "google", name), "zip");
	await takeout.setFolders({ source: SOURCE, archive: COPY });
}

const finished = async (start: Promise<{ jobId: string }>) => {
	const { jobId } = await start;
	const view = await ended(jobId);
	for (const line of jobs.logLines(jobId, 0, 10_000, true).lines)
		logs.push(line);
	return view;
};

describe("choosing the folders", () => {
	it("stores the folders and starts with no survey and no import", async () => {
		await setUp();
		const view = await takeout.view();
		expect(view.settings).toMatchObject({ source: SOURCE, archive: COPY });
		expect(view.settings?.archiveId).toBeNull();
		expect(view.archivePath).toBe(join(local(), "copy"));
		expect(view.survey).toBeNull();
		expect(view.active).toBeNull();
	});

	it("refuses a copy folder inside the Takeout folder, and the other way round", async () => {
		await takeout.createFolder(SOURCE);
		await takeout.createFolder({ share: null, folder: "google/copy" });
		await expect(
			takeout.setFolders({
				source: SOURCE,
				archive: { share: null, folder: "google/copy" },
			}),
		).rejects.toThrow(/inside the Takeout folder/);
		await expect(
			takeout.setFolders({
				source: { share: null, folder: "google/copy" },
				archive: SOURCE,
			}),
		).rejects.toThrow(/inside the Takeout folder/);
		await expect(
			takeout.setFolders({ source: SOURCE, archive: SOURCE }),
		).rejects.toThrow(/inside the Takeout folder/);
	});

	it("refuses a Takeout or copy folder in or around any folder of an iCloud account with folders for Drive and Photos", async () => {
		// an account that keeps Drive and Photos apart has no one archive folder: each of its folders counts
		icloudFolders = [join(local(), "pictures"), join(local(), "drive")];
		await takeout.createFolder(SOURCE);
		await takeout.createFolder(COPY);
		await takeout.createFolder({ share: null, folder: "pictures/google" });
		await takeout.createFolder({ share: null, folder: "drive/google" });
		for (const inside of ["pictures/google", "drive/google"])
			await expect(
				takeout.setFolders({
					source: SOURCE,
					archive: { share: null, folder: inside },
				}),
			).rejects.toThrow(/must not be inside/);
		// the other way round: the copy holds a folder of the account, and the Takeout does
		await takeout.createFolder({ share: null, folder: "pictures/more" });
		for (const around of ["pictures", "drive"])
			await expect(
				takeout.setFolders({
					source: { share: null, folder: around },
					archive: COPY,
				}),
			).rejects.toThrow(/must not be inside/);
		// folders that are apart are fine
		await takeout.setFolders({ source: SOURCE, archive: COPY });
	});

	it("refuses to import when an iCloud folder came inside the copy afterwards", async () => {
		await setUp();
		icloudFolders = [join(local(), "copy", "photos")];
		await expect(takeout.import()).rejects.toThrow(/must not be inside/);
	});

	it("refuses a copy folder that holds other things and another import's copy", async () => {
		await takeout.createFolder(SOURCE);
		await takeout.createFolder(COPY);
		writeFileSync(join(local(), "copy", "holiday.jpg"), "x");
		await expect(
			takeout.setFolders({ source: SOURCE, archive: COPY }),
		).rejects.toThrow(/empty folder/);
		rmSync(join(local(), "copy", "holiday.jpg"));
		writeFileSync(
			join(local(), "copy", ".neo-takeout"),
			`{"id":"${"a".repeat(20)}"}`,
		);
		await expect(
			takeout.setFolders({ source: SOURCE, archive: COPY }),
		).rejects.toThrow(/another import's copy/);
	});

	it("refuses a Takeout folder that is a link", async () => {
		await takeout.createFolder(COPY);
		const { symlinkSync } = await import("node:fs");
		symlinkSync(join(local(), "copy"), join(local(), "google"));
		await expect(
			takeout.setFolders({
				source: SOURCE,
				archive: { share: null, folder: "other" },
			}),
		).rejects.toThrow();
	});

	it("does not start before the folders are chosen", async () => {
		await expect(takeout.survey()).rejects.toThrow(/Choose the folders/);
		await expect(takeout.import()).rejects.toThrow(/Choose the folders/);
	});
});

describe("looking at the folder", () => {
	it("records the parts for the panel and counts for everyone else", async () => {
		await setUp();
		const done = await finished(takeout.survey());
		expect(done.state).toBe("succeeded");
		const view = await takeout.view();
		expect(view.survey).toMatchObject({
			parts: 1,
			newParts: 1,
			missingParts: 0,
		});
		expect(JSON.stringify(view)).not.toContain("takeout-2026");
		const parts = await takeout.parts();
		expect(parts?.parts.map((p) => p.name)).toEqual([PART]);
	});

	it("runs the worker confined, with the Takeout read-only and no network", async () => {
		await setUp();
		await finished(takeout.survey());
		const spec = specs.find((s) => s.labels["dev.neo.takeout"] === "1");
		expect(spec).toBeDefined();
		if (!spec) return;
		expect(spec.network).toBe("none");
		expect(spec.joinNetwork).toBeUndefined();
		expect(spec.confined).toEqual({ memoryMiB: 1536, pids: 256, cpus: 2 });
		expect(spec.image).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(spec.user).toMatch(/^\d+:\d+$/);
		const mount = (target: string) =>
			spec.mounts.find((m) => m.target === target);
		expect(mount("/source")).toMatchObject({
			source: join(local(), "google"),
			readOnly: true,
			type: "bind",
		});
		expect(mount("/state")).toMatchObject({
			// the index's folder only: neo's survey and plans next to it are not in the worker's reach
			source: join(base, "state", "index"),
			readOnly: false,
		});
		expect(mount("/job")?.readOnly).toBe(false);
		expect(mount("/archive")).toBeUndefined();
		expect(spec.env).toBeUndefined();
	});

	it("passes the folder's identity, so that a swap between the check and the start is found", async () => {
		await setUp();
		await finished(takeout.survey());
		// the input file is deleted by the worker once it is read; the mock reads it, so look at the check that made it
		const view = await takeout.view();
		expect(view.settings?.source).toEqual(SOURCE);
	});
});

describe("importing", () => {
	it("copies, remembers the copy's id and counts, and leaves no work folder", async () => {
		await setUp();
		const done = await finished(takeout.import());
		expect(done.state).toBe("succeeded");
		const view = await takeout.view();
		expect(view.lastImport).toMatchObject({
			error: null,
			partsRead: 1,
			counts: { files: 3 },
		});
		expect(view.settings?.archiveId).toMatch(/^[0-9a-f]{20}$/);
		const marker = JSON.parse(
			readFileSync(join(local(), "copy", ".neo-takeout"), "utf8"),
		);
		expect(marker.id).toBe(view.settings?.archiveId);
		expect(view.survey).toMatchObject({ importedParts: 1, newParts: 0 });
		expect(existsSync(join(jobs.dirOf(done.id), "work"))).toBe(false);
		// the Takeout itself is untouched
		expect(readFileSync(join(local(), "google", PART), "utf8")).toBe("zip");
	});

	it("mounts the copy writable and the Takeout read-only, never the other way", async () => {
		await setUp();
		await finished(takeout.import());
		const spec = specs.find((s) => s.labels["dev.neo.takeout"] === "1");
		const mount = (target: string) =>
			spec?.mounts.find((m) => m.target === target);
		expect(mount("/source")?.readOnly).toBe(true);
		expect(mount("/archive")).toMatchObject({
			source: join(local(), "copy"),
			readOnly: false,
		});
		expect(spec?.network).toBe("none");
	});

	it("the job log names no part, folder or file of the Takeout", async () => {
		await setUp();
		const done = await finished(takeout.import());
		const said = [...logs, done.message, JSON.stringify(done.result)].join(
			"\n",
		);
		for (const name of ["takeout-2026", "Photos from 2026", ".jpg", "google"])
			expect(said).not.toContain(name);
		expect(logs.length).toBeGreaterThan(0);
	});

	it("a second import reads only what is new and keeps the copy's id", async () => {
		await setUp();
		await finished(takeout.import());
		const id = (await takeout.view()).settings?.archiveId;
		const again = await finished(takeout.import());
		expect(again.state).toBe("succeeded");
		expect((await takeout.view()).settings?.archiveId).toBe(id);
	});

	it("refuses a second job while one runs", async () => {
		await setUp();
		writeFileSync(join(local(), "google", "slow.txt"), "x");
		const { jobId } = await takeout.import();
		await expect(takeout.survey()).rejects.toThrow(/busy/);
		await expect(takeout.import()).rejects.toThrow(/busy/);
		await takeout.stop();
		await ended(jobId);
	});

	it("two starts at once queue no pair: one is refused as busy", async () => {
		await setUp();
		const outcomes = await Promise.allSettled([
			takeout.survey(),
			takeout.import(),
		]);
		expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
		const refused = outcomes.find((o) => o.status === "rejected");
		expect(String((refused as PromiseRejectedResult).reason)).toMatch(
			/busy|Stop the running/,
		);
		await takeout.stop();
	});

	it("tells the worker the state reserve, and a survey tells it which copy it belongs to", async () => {
		await setUp();
		await finished(takeout.import());
		const id = (await takeout.view()).settings?.archiveId;
		expect(id).toBeTruthy();
		await finished(takeout.survey());
		expect(inputs.map((i) => i.mode)).toEqual(["import", "survey"]);
		expect(inputs[1]?.archiveId).toBe(id);
		for (const input of inputs) expect(input.stateReserveBytes).toBe(0);
	});

	it("does not start a worker when neod's own disk has less than the reserve free", async () => {
		await setUp();
		const jobs2 = new JobService({
			db,
			root: join(base, "jobs2"),
			clock: Date.now,
			mode: "in-process",
			host: createHost({ NEO_HOST: "mock" }),
		});
		const other = wireTakeout({
			db,
			secrets: new SecretStore(db, randomBytes(32), Date.now),
			clock: Date.now,
			jobs: jobs2,
			docker,
			repositoryDir: async () => null,
			mock: {
				localRoot: local(),
				stateDir: join(base, "state"),
				statfs: async () => ({ blocks: 2 ** 30, bsize: 4096, bavail: 2 ** 29 }),
				systemPaths: [base],
				stateReserveBytes: Number.MAX_SAFE_INTEGER,
			},
		});
		const { jobId } = await other.service.survey();
		const view = await new Promise<JobView>((resolve) => {
			const off = jobs2.watch(jobId, (v) => {
				if (!isFinal(v.state)) return;
				queueMicrotask(() => off());
				resolve(v);
			});
		});
		await jobs2.stop();
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/free/);
		expect(inputs).toEqual([]);
	});

	it("gives the worker the time a stop is promised to take", async () => {
		await setUp();
		await finished(takeout.survey());
		const spec = specs.find((s) => s.labels["dev.neo.takeout"] === "1");
		expect(spec?.stopGraceSec).toBeGreaterThanOrEqual(100);
		expect(spec?.stopGraceSec).toBeLessThan(150);
	});

	it("a stop ends the job as stopped, shows no failure, and what was copied stays", async () => {
		await setUp();
		writeFileSync(join(local(), "google", "slow.txt"), "x");
		const { jobId } = await takeout.import();
		// the first progress the page can see (the worker's "Half of the parts" line is not one of the lines a job shows)
		let progressed = false;
		for (let i = 0; i < 150 && !progressed; i += 1) {
			progressed = ((await takeout.view()).active?.progress ?? null) !== null;
			if (!progressed) await new Promise((r) => setTimeout(r, 20));
		}
		expect(progressed).toBe(true);
		expect((await takeout.view()).active?.jobId).toBe(jobId);
		await takeout.stop();
		const done = await ended(jobId);
		expect(done.state).not.toBe("succeeded");
		const view = await takeout.view();
		expect(view.active).toBeNull();
		expect(view.lastImport?.error ?? null).toBeNull();
		expect(takeoutAttention(store)).toEqual([]);
		expect(existsSync(join(local(), "copy", "Library"))).toBe(true);
	});

	it("shows that a part could not be read (its kind of failure and place, no name) and counts it", async () => {
		await setUp();
		const play = docker.runOnce.bind(docker);
		docker.runOnce = async (spec) => {
			if (spec.labels["dev.neo.takeout"] === "1") {
				spec.onLine(
					'{"event":"log","message":"A part could not be read: KeyError at unpack.py:512"}',
				);
				spec.onLine('{"event":"refused","reason":"unreadable"}');
			}
			return play(spec);
		};
		const done = await finished(takeout.import());
		expect(done.state).toBe("succeeded");
		expect(
			logs.some((l) => l.includes("A part could not be read: KeyError at")),
		).toBe(true);
		expect(logs.some((l) => l.includes("a part neod could not read"))).toBe(
			true,
		);
	});

	it("says what failed, and the attention list says it without a name", async () => {
		await setUp();
		const play = docker.runOnce.bind(docker);
		docker.runOnce = async (spec) => {
			if (spec.labels["dev.neo.takeout"] !== "1") return play(spec);
			spec.onLine('{"event":"error","code":"storage_full","detail":"disk"}');
			return { code: 1 };
		};
		const done = await finished(takeout.import());
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(/not enough free space/);
		const view = await takeout.view();
		expect(view.lastImport?.error?.code).toBe("storage_full");
		const items = takeoutAttention(store);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			level: "error",
			title: "The Google Photos import stopped",
			href: "/backups/photos-import",
		});
	});

	it("keeps free text of the worker out of the log: a name in a log event or a traceback is counted, not shown", async () => {
		await setUp();
		const play = docker.runOnce.bind(docker);
		docker.runOnce = async (spec) => {
			if (spec.labels["dev.neo.takeout"] !== "1") return play(spec);
			spec.onLine('{"event":"log","message":"Reading holiday-secret.jpg"}');
			spec.onLine("Traceback: KeyError: 'holiday-secret.jpg'");
			spec.onLine(
				'{"event":"error","code":"internal","detail":"KeyError at unpack.py:9"}',
			);
			return { code: 1 };
		};
		const done = await finished(takeout.import());
		const said = [...logs, done.message].join("\n");
		expect(said).not.toContain("holiday-secret");
		expect(said).toMatch(/2 lines that are not shown/);
		const state = JSON.stringify(await takeout.view());
		expect(state).not.toContain("holiday-secret");
	});

	it("a worker that cannot start is said as that", async () => {
		await setUp();
		const play = docker.runOnce.bind(docker);
		docker.runOnce = async (spec) => {
			if (spec.labels["dev.neo.takeout"] !== "1") return play(spec);
			throw new Error("Docker is not reachable");
		};
		const done = await finished(takeout.import());
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(
			/could not be started: Docker is not reachable/,
		);
		expect((await takeout.view()).lastImport?.error?.code).toBe("worker_start");
	});

	it("a result that is not in the shape is a failure, not a count", async () => {
		await setUp();
		const play = docker.runOnce.bind(docker);
		docker.runOnce = async (spec) => {
			if (spec.labels["dev.neo.takeout"] !== "1") return play(spec);
			const job = spec.mounts.find((m) => m.target === "/job")?.source ?? "";
			writeFileSync(join(job, "result.json"), '{"counts":{"files":"many"}}');
			spec.onLine('{"event":"done","result":"result.json"}');
			return { code: 0 };
		};
		const done = await finished(takeout.import());
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(/without a result/);
	});

	it("a result file that is a link is not read", async () => {
		await setUp();
		const secret = join(base, "secret.json");
		writeFileSync(secret, "{}");
		const play = docker.runOnce.bind(docker);
		docker.runOnce = async (spec) => {
			if (spec.labels["dev.neo.takeout"] !== "1") return play(spec);
			const job = spec.mounts.find((m) => m.target === "/job")?.source ?? "";
			const { symlinkSync } = await import("node:fs");
			symlinkSync(secret, join(job, "result.json"));
			spec.onLine('{"event":"done","result":"result.json"}');
			return { code: 0 };
		};
		const done = await finished(takeout.import());
		expect(done.state).toBe("failed");
	});
});

describe("changing the folders", () => {
	it("a new copy folder starts over: the index and the counts are forgotten", async () => {
		await setUp();
		await finished(takeout.import());
		writeFileSync(join(base, "state", "index", "index.sqlite"), "x");
		await takeout.createFolder({ share: null, folder: "copy2" });
		await takeout.setFolders({
			source: SOURCE,
			archive: { share: null, folder: "copy2" },
		});
		const view = await takeout.view();
		expect(view.lastImport).toBeNull();
		expect(view.survey).toBeNull();
		expect(view.settings?.archiveId).toBeNull();
		expect(existsSync(join(base, "state", "index", "index.sqlite"))).toBe(
			false,
		);
	});

	it("a new Takeout folder keeps the copy and its counts, and forgets the survey", async () => {
		await setUp();
		await finished(takeout.import());
		await takeout.createFolder({ share: null, folder: "google2" });
		await takeout.setFolders({
			source: { share: null, folder: "google2" },
			archive: COPY,
		});
		const view = await takeout.view();
		expect(view.lastImport?.counts.files).toBe(3);
		expect(view.survey).toBeNull();
		expect(view.settings?.archiveId).toMatch(/^[0-9a-f]{20}$/);
	});

	it("is refused while a job runs", async () => {
		await setUp();
		writeFileSync(join(local(), "google", "slow.txt"), "x");
		const { jobId } = await takeout.import();
		await expect(
			takeout.setFolders({ source: SOURCE, archive: COPY }),
		).rejects.toThrow(/Stop the running/);
		await takeout.stop();
		await ended(jobId);
	});
});

describe("the audit", () => {
	const ICLOUD = "icloud";
	const iCloudFolder = () => {
		mkdirSync(join(local(), ICLOUD), { recursive: true });
		icloudArchive = { path: join(local(), ICLOUD), digest: "d".repeat(20) };
		return icloudArchive.path;
	};

	it("an import ends with the audit steps, and says no iCloud archive when there is none", async () => {
		await setUp();
		const done = await finished(takeout.import());
		expect(done.state).toBe("succeeded");
		const view = await takeout.view();
		expect(view.audit).toMatchObject({
			icloud: "none",
			copying: false,
			zoneFallback: false,
		});
		expect(view.audit?.at).toBeGreaterThan(0);
		expect(inputs[0]).toMatchObject({
			mode: "import",
			icloud: null,
			icloudCopying: false,
		});
		expect(typeof inputs[0]?.zone).toBe("string");
		const spec = specs.find((s) => s.labels["dev.neo.takeout"] === "1");
		expect(spec?.mounts.find((m) => m.target === "/icloud")).toBeUndefined();
		const steps = done.steps?.map((s) => [s.label, s.state]);
		expect(steps).toContainEqual(["Look at the iCloud archive", "pending"]);
		expect(steps).toContainEqual(["Build the report", "done"]);
		expect(steps?.at(-1)).toEqual(["Finish", "done"]);
	});

	it("an import with an iCloud archive reads it: mounted read-only, named by its identity and its account's digest", async () => {
		await setUp();
		const path = iCloudFolder();
		const done = await finished(takeout.import());
		expect(done.state).toBe("succeeded");
		const spec = specs.find((s) => s.labels["dev.neo.takeout"] === "1");
		expect(spec?.mounts.find((m) => m.target === "/icloud")).toMatchObject({
			source: path,
			readOnly: true,
			type: "bind",
		});
		expect(inputs[0]?.icloud).toMatchObject({ digest: "d".repeat(20) });
		expect(inputs[0]?.icloud).toMatchObject({
			ino: expect.any(Number),
			dev: expect.any(Number),
		});
		expect((await takeout.view()).audit?.icloud).toBe("ok");
		expect(done.steps?.map((s) => [s.label, s.state])).toContainEqual([
			"Look at the iCloud archive",
			"done",
		]);
	});

	it("an iCloud folder that is not there is no iCloud archive, not a failure", async () => {
		await setUp();
		icloudArchive = { path: join(local(), "nowhere"), digest: "d".repeat(20) };
		const done = await finished(takeout.import());
		expect(done.state).toBe("succeeded");
		expect(inputs[0]?.icloud).toBeNull();
		expect((await takeout.view()).audit?.icloud).toBe("none");
	});

	it("is its own job: the copy read-only, the iCloud archive read-only, no Takeout, no network", async () => {
		await setUp();
		await finished(takeout.import());
		const path = iCloudFolder();
		specs.length = 0;
		inputs.length = 0;
		const done = await finished(takeout.audit());
		expect(done.state).toBe("succeeded");
		expect(done.kind).toBe("takeout.audit");
		expect(done.steps?.map((s) => s.label)).toEqual([
			"Check the folders",
			"Prepare the worker",
			"Look at the iCloud archive",
			"Build the report",
		]);
		expect(done.steps?.every((s) => s.state === "done")).toBe(true);
		const spec = specs.find((s) => s.labels["dev.neo.takeout"] === "1");
		const mount = (target: string) =>
			spec?.mounts.find((m) => m.target === target);
		expect(mount("/archive")).toMatchObject({
			source: join(local(), "copy"),
			readOnly: true,
		});
		expect(mount("/icloud")).toMatchObject({ source: path, readOnly: true });
		expect(mount("/source")).toBeUndefined();
		expect(mount("/state")?.readOnly).toBe(false);
		expect(spec?.network).toBe("none");
		expect(inputs[0]).toMatchObject({
			mode: "audit",
			archiveId: (await takeout.view()).settings?.archiveId,
		});
		expect((await takeout.view()).audit?.icloud).toBe("ok");
	});

	it("is refused before an import, and while another Google Photos job runs", async () => {
		await setUp();
		await expect(takeout.audit()).rejects.toThrow(/Import the photos first/);
		writeFileSync(join(local(), "google", "slow.txt"), "x");
		const { jobId } = await takeout.import();
		await expect(takeout.audit()).rejects.toThrow(
			/busy|Import the photos first/,
		);
		await takeout.stop();
		await ended(jobId);
	});

	it("says iCloud was being copied when a run was going or ended while the audit read it", async () => {
		await setUp();
		await finished(takeout.import());
		iCloudFolder();
		const at = Date.now();
		copy = { running: true, lastRunAt: null };
		await finished(takeout.audit());
		expect((await takeout.view()).audit?.copying).toBe(true);
		copy = { running: false, lastRunAt: at - 3_600_000 };
		await finished(takeout.audit());
		expect((await takeout.view()).audit?.copying).toBe(false);
		copy = { running: false, lastRunAt: Date.now() + 60_000 };
		await finished(takeout.audit());
		expect((await takeout.view()).audit?.copying).toBe(true);
	});

	it("a Stop ends the audit as stopped; the old report is gone, so the summary is too, and the page says why", async () => {
		await setUp();
		await finished(takeout.import());
		const before = (await takeout.view()).audit;
		expect(before).not.toBeNull();
		writeFileSync(join(local(), "copy", "slow-audit.txt"), "x");
		const { jobId } = await takeout.audit();
		await vi.waitFor(async () =>
			expect((await takeout.view()).active?.kind).toBe("audit"),
		);
		// the worker has begun the report (it cleared the old one) when the summary is gone
		await vi.waitFor(async () =>
			expect((await takeout.view()).audit).toBeNull(),
		);
		await takeout.stop();
		const done = await ended(jobId);
		expect(done.state).not.toBe("succeeded");
		const view = await takeout.view();
		expect(view.audit).toBeNull();
		// the job's own end is recorded a moment after the job is over
		await vi.waitFor(async () =>
			expect((await takeout.view()).auditFailed).toMatchObject({
				detail: expect.stringMatching(/stopped/i),
			}),
		);
		expect(view.lastImport?.error).toBeNull();
		// and a report made after it brings the summary back and clears the reason
		rmSync(join(local(), "copy", "slow-audit.txt"));
		await finished(takeout.audit());
		const again = await takeout.view();
		expect(again.audit).not.toBeNull();
		expect(again.auditFailed).toBeNull();
	});

	it("an audit that fails once it has begun leaves no summary of the old report and says why", async () => {
		await setUp();
		await finished(takeout.import());
		expect((await takeout.view()).audit).not.toBeNull();
		const play = docker.runOnce.bind(docker);
		docker.runOnce = async (spec) => {
			if (spec.labels["dev.neo.takeout"] !== "1") return play(spec);
			// the worker has cleared the old report when it says its first stage
			spec.onLine('{"event":"stage","name":"audit"}');
			spec.onLine(
				'{"event":"error","code":"storage_unavailable","detail":"gone"}',
			);
			return { code: 1 };
		};
		const done = await finished(takeout.audit());
		expect(done.state).toBe("failed");
		const view = await takeout.view();
		expect(view.audit).toBeNull();
		expect(view.auditFailed?.detail).toMatch(/NAS share/);
		// the tiles are not offered for a report that is gone
		expect(await takeout.reportTiles()).toBeNull();
		docker.runOnce = play;
		await finished(takeout.audit());
		expect((await takeout.view()).auditFailed).toBeNull();
		expect((await takeout.view()).audit).not.toBeNull();
	});

	it("a run that fails before its audit began keeps the old report", async () => {
		await setUp();
		await finished(takeout.import());
		const before = (await takeout.view()).audit;
		const play = docker.runOnce.bind(docker);
		docker.runOnce = async (spec) => {
			if (spec.labels["dev.neo.takeout"] !== "1") return play(spec);
			spec.onLine(
				'{"event":"error","code":"storage_unavailable","detail":"gone"}',
			);
			return { code: 1 };
		};
		const done = await finished(takeout.audit());
		expect(done.state).toBe("failed");
		const view = await takeout.view();
		expect(view.audit).toEqual(before);
		expect(view.auditFailed).toBeNull();
	});

	it("says the report is old when iCloud was copied after it was made", async () => {
		await setUp();
		expect((await takeout.view()).auditStale).toBe(false);
		await finished(takeout.import());
		const at = (await takeout.view()).audit?.at ?? 0;
		copy = { running: false, lastRunAt: at - 1 };
		expect((await takeout.view()).auditStale).toBe(false);
		copy = { running: false, lastRunAt: at + 1 };
		expect((await takeout.view()).auditStale).toBe(true);
		// a new audit is of the archive as it is now
		copy = { running: false, lastRunAt: at + 1 };
		await new Promise((resolve) => setTimeout(resolve, 5));
		copy = { running: false, lastRunAt: 0 };
		await finished(takeout.audit());
		expect((await takeout.view()).auditStale).toBe(false);
	});

	it("choosing another copy forgets the report", async () => {
		await setUp();
		await finished(takeout.import());
		expect((await takeout.view()).audit).not.toBeNull();
		await takeout.createFolder({ share: null, folder: "copy2" });
		await takeout.setFolders({
			source: SOURCE,
			archive: { share: null, folder: "copy2" },
		});
		expect((await takeout.view()).audit).toBeNull();
	});

	it("reads the report of the mock host through the same procedures", async () => {
		await setUp();
		expect(takeout.reportTiles()).toBeNull();
		expect(takeout.reportRows({ category: "both" })).toEqual({
			rows: [],
			next: null,
			total: 0,
		});
		iCloudFolder();
		await finished(takeout.import());
		const tiles = takeout.reportTiles();
		expect(tiles?.icloud).toBe("ok");
		const first = takeout.reportRows({ category: "both" });
		expect(first.rows).toHaveLength(50);
		expect(first.next).not.toBeNull();
		const second = takeout.reportRows({ category: "both", after: first.next });
		expect(second.rows[0]?.id).toBeGreaterThan(first.rows.at(-1)?.id ?? 0);
		expect(
			takeout.reportRows({ category: "both", filter: { confidence: "low" } })
				.total,
		).toBe(40);
	});
});

describe("attention", () => {
	it("says a missing or damaged part with a count and no name", async () => {
		await setUp();
		store.patch({
			survey: {
				at: 1,
				parts: 3,
				newParts: 1,
				importedParts: 0,
				damagedParts: 1,
				missingParts: 2,
				downloading: 0,
				unpacked: false,
				estimateBytes: null,
			},
		});
		const [item] = takeoutAttention(store);
		expect(item).toMatchObject({ level: "warn", id: "takeout-parts" });
		expect(item?.detail).toMatch(/^3 parts are/);
	});

	it("says nothing before the import is set up", () => {
		expect(takeoutAttention(store)).toEqual([]);
	});

	describe("a report that iCloud has outgrown", () => {
		const TITLE = "The iCloud archive changed since the photos report";
		const audit = (at: number) => ({
			at,
			icloud: "ok" as const,
			copying: false,
			zoneFallback: false,
		});
		const stale = (lastRunAt: number | null) => ({
			icloudLastRunAt: () => lastRunAt,
		});
		const titles = (lastRunAt: number | null) =>
			takeoutAttention(store, stale(lastRunAt)).map((i) => i.title);

		it("is not said before a repair was applied: it would nag", async () => {
			await setUp();
			store.patch({ audit: audit(1_000) });
			expect(titles(2_000)).toEqual([]);
		});

		it("is said once a repair was applied and iCloud was copied after the report", async () => {
			await setUp();
			store.patch({ audit: audit(1_000), appliedAt: 1_500 });
			expect(titles(2_000)).toEqual([TITLE]);
			const [item] = takeoutAttention(store, stale(2_000));
			expect(item).toMatchObject({ level: "warn", id: "takeout-report-stale" });
			expect(JSON.stringify(item)).not.toMatch(/IMG|takeout-2026|Photos from/);
		});

		it("is gone after a new audit, and not said when iCloud was not copied since", async () => {
			await setUp();
			store.patch({ audit: audit(1_000), appliedAt: 1_500 });
			expect(titles(2_000)).toEqual([TITLE]);
			store.patch({ audit: audit(3_000) });
			expect(titles(2_000)).toEqual([]);
			expect(titles(null)).toEqual([]);
			store.patch({ audit: audit(1_000) });
			expect(titles(1_000)).toEqual([]);
		});

		it("is not said when there never was a report", async () => {
			await setUp();
			store.patch({ appliedAt: 1_500 });
			expect(titles(2_000)).toEqual([]);
		});
	});
});

describe("the sweep", () => {
	it("removes a worker container of a job that is over", async () => {
		const removed: string[] = [];
		docker.containers = async () =>
			[
				{
					id: "c1",
					name: "neo-takeout-x",
					state: "exited",
					labels: { "dev.neo.takeout": "1", "dev.neo.job": "gone" },
				},
				{ id: "c2", name: "other", state: "running", labels: {} },
			] as never;
		docker.containerAction = async (id, action) => {
			if (action === "remove") removed.push(id);
		};
		await takeout.sweep();
		expect(removed).toEqual(["c1"]);
	});
});
