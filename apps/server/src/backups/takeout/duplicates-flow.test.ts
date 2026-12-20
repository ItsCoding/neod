import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ContainerRecord,
	createHost,
	type DockerDriver,
	type RunOnceSpec,
} from "@neo/host";
import type { ICloudImmich, JobView } from "@neo/shared";
import { TAKEOUT_ERROR_TEXT } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import { SecretStore } from "../../secrets/store.js";
import type { IcloudArchive } from "./jobs.js";
import { MOCK_BUILT_AT, mockDuplicateQuirks } from "./mock-duplicates.js";
import { resetMockRepair } from "./mock-repair.js";
import type { TakeoutService } from "./service.js";

import { wireTakeout } from "./wiring.js";

// The duplicates on the mock host's worker: the counts, the pages, what Immich says (`check`), stacking and taking apart; and
// everything the server refuses on its own before a worker starts. (The worker's own behaviour is tested in `tests/takeout-worker`.)

let base: string;
let db: Db;
let jobs: JobService;
let takeout: TakeoutService;

let docker: DockerDriver;
let specs: RunOnceSpec[];
let inputs: Record<string, unknown>[];
let icloudArchive: IcloudArchive | null;
let copy: { running: boolean; lastRunAt: number | null; unfinished?: boolean };
let immich: { chosen: ICloudImmich; key: string | null } | null;
let containers: ContainerRecord[];
let secrets: SecretStore;
/** While set, a worker unit does not start until it is released (a job that is held, so that a test does not race it). */
let gate: Promise<void> | null;
/** The mode of a worker unit that fails to start (the docker daemon is gone for it). */
let breakMode: string | null;

const local = () => join(base, "local");
const SOURCE = { share: null, folder: "google" };
const COPY = { share: null, folder: "copy" };
const PART = "takeout-20261220T101500Z-001.zip";
const KEY = "immich-key-0123456789";

beforeEach(() => {
	resetMockRepair();
	icloudArchive = null;
	immich = null;
	gate = null;
	breakMode = null;
	containers = [];
	copy = { running: false, lastRunAt: null };
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-takeout-repair-")));
	for (const dir of ["local", "jobs", "state"]) mkdirSync(join(base, dir));
	db = openDb(":memory:");
	runMigrations(db);
	secrets = new SecretStore(db, randomBytes(32), Date.now);
	const host = createHost({ NEO_HOST: "mock" });
	docker = host.docker;
	docker.containers = async () => containers;
	jobs = new JobService({
		db,
		root: join(base, "jobs"),
		clock: Date.now,
		mode: "in-process",
		host,
	});
	const wired = wireTakeout({
		db,
		secrets,
		clock: Date.now,
		jobs,
		docker,
		repositoryDir: async () => null,
		icloud: {
			archive: () => icloudArchive,
			copy: () => copy,
			immich: () => immich,
		},
		mock: {
			localRoot: local(),
			stateDir: join(base, "state"),
			statfs: async () => ({ blocks: 2 ** 30, bsize: 4096, bavail: 2 ** 29 }),
			systemPaths: [base],
		},
	});
	takeout = wired.service;

	specs = [];
	inputs = [];
	const play = docker.runOnce.bind(docker);
	docker.runOnce = async (spec) => {
		if (gate) await gate;
		specs.push(spec);
		const job = spec.mounts.find((m) => m.target === "/job")?.source;
		if (job && spec.labels["dev.neo.takeout"] === "1")
			inputs.push(JSON.parse(readFileSync(join(job, "input.json"), "utf8")));
		if (breakMode && inputs.at(-1)?.mode === breakMode)
			throw new Error("The docker daemon is gone");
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

const finished = async (start: Promise<{ jobId: string }>) =>
	ended((await start).jobId);

/** Folders chosen, the photos imported, and iCloud there: the report is of a settled archive. */
async function reported() {
	await takeout.createFolder(SOURCE);
	await takeout.createFolder(COPY);
	writeFileSync(join(local(), "google", PART), "zip");
	await takeout.setFolders({ source: SOURCE, archive: COPY });
	mkdirSync(join(local(), "icloud"), { recursive: true });
	icloudArchive = { path: join(local(), "icloud"), digest: "d".repeat(20) };
	expect((await finished(takeout.import())).state).toBe("succeeded");
}

const immichContainer = () =>
	({
		name: "immich-server-1",
		image: "ghcr.io/immich-app/immich-server:release",
		project: "immich",
		service: "immich-server",
		state: "running",
		networks: [{ name: "immich_default", ip: "172.20.1.2" }],
		mounts: [
			{
				type: "bind",
				source: join(local(), "icloud"),
				target: "/external/icloud",
			},
		],
	}) as unknown as ContainerRecord;

/** The iCloud item's Immich is there and reachable. */
const connectImmich = () => {
	immich = {
		chosen: {
			container: "immich-server-1",
			project: "immich",
			service: "immich-server",
			port: 2283,
			library: "",
		},
		key: KEY,
	};
	containers = [immichContainer()];
};

const spec = (mode: string) =>
	specs.find((_, i) => inputs[i]?.mode === mode) as RunOnceSpec;

const stackable = async () => {
	await reported();
	connectImmich();
	return takeout.duplicates();
};

describe("the duplicates the page shows", () => {
	it("are counted from the report, with no names and no Immich yet", async () => {
		await reported();
		const shown = takeout.duplicates();
		expect(shown.builtAt).toBe(MOCK_BUILT_AT);
		expect(shown.scopes.takeout.groups).toBe(3);
		expect(shown.scopes.icloud).toEqual({ groups: 2, extra: 4 });
		expect(shown.immich).toBeNull();
		expect(shown.connected).toBe(false);
		expect(shown.immichProject).toBeNull();
		expect(JSON.stringify(shown)).not.toMatch(/IMG|COPY|BOTH/);
	});

	it("are paged by the id of the last group, and the names are in the pages", async () => {
		await reported();
		const first = takeout.duplicateGroups({ scope: "across", limit: 50 });
		expect(first.groups).toHaveLength(50);
		expect(first.total).toBe(120);
		const second = takeout.duplicateGroups({
			scope: "across",
			after: first.next,
			limit: 50,
		});
		expect(second.total).toBeNull();
		expect(second.groups[0]?.id).toBe((first.groups.at(-1)?.id ?? 0) + 1);
		expect(first.groups[0]?.items[0]?.name).toMatch(/BOTH/);
		const last = takeout.duplicateGroups({
			scope: "across",
			after: second.next,
			limit: 50,
		});
		expect(last.next).toBeNull();
		expect(last.groups).toHaveLength(20);
	});

	it("are one flat list for the CSV, from one snapshot that is closed", async () => {
		await reported();
		const csv = takeout.openDuplicatesCsv();
		expect(csv).not.toBeNull();
		const rows = [...(csv?.rows("icloud") ?? [])];
		csv?.close();
		expect(rows).toHaveLength(6);
		expect(rows[0]).toMatchObject({ scope: "icloud", position: 0 });
	});
});

describe("asking Immich (check)", () => {
	it("needs Immich: nothing starts without it", async () => {
		await reported();
		await expect(takeout.duplicatesCheck()).rejects.toThrow(
			/Immich is not connected/,
		);
		expect(inputs.some((i) => i.mode === "duplicates")).toBe(false);
	});

	it("runs in a unit with the key and Immich's network and no archive, and says counts only", async () => {
		await stackable();
		const done = await finished(takeout.duplicatesCheck());
		expect(done.state).toBe("succeeded");
		const s = spec("duplicates");
		expect(s.network).toBe("bridge");
		expect(s.joinNetwork).toBe("immich_default");
		expect(
			s.mounts.filter((m) => m.target === "/archive" || m.target === "/icloud"),
		).toEqual([]);
		const given = inputs.find((i) => i.mode === "duplicates") as {
			action: string;
			immich: { url: string; key: string };
			secrets: string[];
		};
		expect(given.action).toBe("check");
		expect(given.immich).toMatchObject({
			url: "http://172.20.1.2:2283",
			key: KEY,
		});
		expect(given.secrets).toEqual([KEY]);
		const shown = takeout.duplicates();
		expect(shown.immich).toMatchObject({ have: 9, other: 4, neo: 5 });
		expect(shown.connected).toBe(true);
		expect(shown.immichProject).toBe("immich");
		// the key is in no view and in no log line
		expect(JSON.stringify(shown)).not.toContain(KEY);
		expect(
			jobs.logLines(done.id, 0, 10_000, true).lines.join("\n"),
		).not.toContain(KEY);
	});

	it("is refused while another Google Photos job runs", async () => {
		await stackable();
		let release: () => void = () => {};
		gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const first = takeout.duplicatesCheck();
		await first;
		await expect(takeout.duplicatesCheck()).rejects.toThrow();
		release();
		gate = null;
	});
});

describe("stacking", () => {
	it("stacks the iCloud groups the owner saw, under a run that the page lists, and deletes nothing", async () => {
		const shown = await stackable();
		const started = await takeout.duplicatesStack({
			builtAt: shown.builtAt ?? 0,
		});
		expect(started.runId).toMatch(/^[0-9a-f]{20}$/);
		const done = await finished(Promise.resolve(started));
		expect(done.state).toBe("succeeded");
		const given = inputs.find((i) => i.action === "stack") as {
			runId: string;
			builtAt: number;
			immich: { key: string };
		};
		expect(given.runId).toBe(started.runId);
		expect(given.builtAt).toBe(MOCK_BUILT_AT);
		const [run] = takeout.duplicates().runs;
		expect(run).toMatchObject({
			id: started.runId,
			state: "done",
			undone: false,
			counts: { stacked: 2, groups: 2 },
		});
		// the unit has no archive at all: it can write no file
		expect(
			spec("duplicates").mounts.filter(
				(m) => m.target === "/archive" || m.target === "/icloud",
			),
		).toEqual([]);
	});

	it("is refused for groups of an earlier report, without Immich and with no iCloud groups", async () => {
		const shown = await stackable();
		await expect(
			takeout.duplicatesStack({ builtAt: (shown.builtAt ?? 0) + 1 }),
		).rejects.toThrow(/preview|report|changed/i);
		expect(inputs.some((i) => i.action === "stack")).toBe(false);
		immich = null;
		await expect(
			takeout.duplicatesStack({ builtAt: shown.builtAt ?? 0 }),
		).rejects.toThrow(/Immich is not connected/);
	});

	it("is for the report that was shown: an audit made again in between ends the run without a stack", async () => {
		const shown = await stackable();
		mockDuplicateQuirks.stale = true;
		const started = await takeout.duplicatesStack({
			builtAt: shown.builtAt ?? 0,
		});
		const done = await finished(Promise.resolve(started));
		expect(done.state).toBe("failed");
		expect(takeout.duplicates().runs).toEqual([]);
	});

	it("asks for the second factor in the router, not here, and an id that is not one is refused", async () => {
		await stackable();
		await expect(
			takeout.duplicatesUnstack({ runId: "x" } as never),
		).rejects.toThrow();
	});
});

describe("taking a run apart", () => {
	async function stacked() {
		const shown = await stackable();
		const started = await takeout.duplicatesStack({
			builtAt: shown.builtAt ?? 0,
		});
		await finished(Promise.resolve(started));
		return started.runId;
	}

	it("unstacks what neod stacked, once", async () => {
		const runId = await stacked();
		const done = await finished(takeout.duplicatesUnstack({ runId }));
		expect(done.state).toBe("succeeded");
		expect(takeout.duplicates().runs[0]).toMatchObject({
			id: runId,
			undone: true,
		});
		expect(inputs.at(-1)).toMatchObject({ action: "unstack", runId });
		await expect(takeout.duplicatesUnstack({ runId })).rejects.toThrow(
			/already/,
		);
	});

	// M4 review m-7
	it("says a damaged record in words of a stacking run, not of a repair, and then offers nothing more for the run (M4 review 2, m-G)", async () => {
		const runId = await stacked();
		mockDuplicateQuirks.journalDamaged = true;
		const done = await finished(takeout.duplicatesUnstack({ runId }));
		expect(done.state).toBe("failed");
		expect(done.message).toContain(TAKEOUT_ERROR_TEXT.stack_record_damaged);
		expect(done.message).not.toMatch(/close/i);
		expect(takeout.duplicates().runs[0]).toMatchObject({
			id: runId,
			state: "damaged",
			undone: false,
		});
		// it is not tried again for ever: neo cannot find the rest
		await expect(takeout.duplicatesUnstack({ runId })).rejects.toThrow(
			/damaged/,
		);
	});

	// M4 review 2, m-D
	it("leaves the run open when neod cannot tell whether some stacks are its own", async () => {
		const runId = await stacked();
		mockDuplicateQuirks.unknown = true;
		const done = await finished(takeout.duplicatesUnstack({ runId }));
		expect(done.state).toBe("failed");
		expect(done.message).toContain(TAKEOUT_ERROR_TEXT.stack_undecided);
		expect(takeout.duplicates().runs[0]).toMatchObject({
			id: runId,
			state: "done",
			undone: false,
		});
		mockDuplicateQuirks.unknown = false;
		expect((await finished(takeout.duplicatesUnstack({ runId }))).state).toBe(
			"succeeded",
		);
	});

	it("is for a run that exists", async () => {
		await stackable();
		await expect(
			takeout.duplicatesUnstack({ runId: "e".repeat(20) }),
		).rejects.toThrow(/no such stacking run/);
	});

	it("is not offered without Immich", async () => {
		const runId = await stacked();
		immich = null;
		await expect(takeout.duplicatesUnstack({ runId })).rejects.toThrow(
			/Immich is not connected/,
		);
	});
});

describe("the duplicates and the other jobs", () => {
	it("are one of the Google Photos jobs: the page shows one running, and no second starts", async () => {
		await stackable();
		let release: () => void = () => {};
		gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { jobId } = await takeout.duplicatesCheck();
		expect((await takeout.view()).active?.kind).toBe("duplicates");
		await expect(takeout.import()).rejects.toThrow(/Stop the running|running/);
		release();
		gate = null;
		await ended(jobId);
	});
});
