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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import { SecretStore } from "../../secrets/store.js";
import { takeoutAttention } from "./attention.js";
import type { IcloudArchive } from "./jobs.js";
import { mockRepairQuirks, resetMockRepair } from "./mock-repair.js";
import type { TakeoutService } from "./service.js";
import type { TakeoutStore } from "./store.js";
import { wireTakeout } from "./wiring.js";

// The repair on the mock host's worker: preview, the try on 20, the rest, taking back; and everything the server refuses on its
// own before a worker starts. (The worker's own behaviour is tested in `tests/takeout-worker`.)

/** As on a real host: a unit sees a folder it may not write as read-only, and `access` answers EROFS there. */
const unit = vi.hoisted(() => ({ readOnly: "" }));
vi.mock("node:fs/promises", async (load) => {
	const fs = await load<typeof import("node:fs/promises")>();
	return {
		...fs,
		access: async (path: string, mode = 0) => {
			if (unit.readOnly && path.startsWith(unit.readOnly) && mode & 2)
				throw Object.assign(new Error("read-only"), { code: "EROFS" });
			return fs.access(path, mode);
		},
	};
});

let base: string;
let db: Db;
let jobs: JobService;
let takeout: TakeoutService;
let store: TakeoutStore;
let docker: DockerDriver;
let host: ReturnType<typeof createHost>;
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
	unit.readOnly = "";
	containers = [];
	copy = { running: false, lastRunAt: null };
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-takeout-repair-")));
	for (const dir of ["local", "jobs", "state"]) mkdirSync(join(base, dir));
	db = openDb(":memory:");
	runMigrations(db);
	secrets = new SecretStore(db, randomBytes(32), Date.now);
	host = createHost({ NEO_HOST: "mock" });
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
	store = wired.store;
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

/** A preview is made; the page has read it once. */
async function previewed(options?: object) {
	await reported();
	expect(
		(
			await finished(
				takeout.plan(options ? ({ options } as never) : ({} as never)),
			)
		).state,
	).toBe("succeeded");
	const view = await takeout.view();
	if (!view.plan) throw new Error("no preview");
	return view.plan;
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

describe("a job that only reads the copy", () => {
	it.each([
		["looks at the report again", () => takeout.audit()],
		["makes the preview", () => takeout.plan({} as never)],
		["asks Immich about duplicates", () => takeout.duplicatesCheck()],
	])("%s although its unit sees the copy read-only", async (_name, start) => {
		await reported();
		connectImmich();
		unit.readOnly = join(local(), "copy");
		const job = await finished(start());
		expect(job.state, job.message).toBe("succeeded");
	});
});

describe("the preview", () => {
	it("says why the last one failed, until one is made", async () => {
		await reported();
		breakMode = "plan";
		const job = await finished(takeout.plan({} as never));
		expect(job.state).toBe("failed");
		expect((await takeout.view()).planFailed).toBe(job.message);
		breakMode = null;
		await finished(takeout.plan({} as never));
		expect((await takeout.view()).planFailed).toBeNull();
	});

	it("is made from the report, with the defaults of D6, and its rows are the panel's", async () => {
		const plan = await previewed();
		expect(plan.options).toMatchObject({
			dates: true,
			places: true,
			descriptions: true,
			favourites: true,
			albums: true,
			lowConfidence: false,
			googleOnly: false,
		});
		expect(plan.rows).toBeGreaterThan(0);
		// the unit gets the iCloud archive read-only, no copy at all, no network
		const s = spec("plan");
		expect(s.mounts.find((m) => m.target === "/icloud")?.readOnly).toBe(true);
		expect(s.mounts.some((m) => m.target === "/archive")).toBe(false);
		expect(s.network).toBe("none");
		const page = takeout.planRows({ planId: plan.id });
		expect(page.rows.length).toBeGreaterThan(0);
		expect(JSON.stringify(await takeout.view())).not.toContain("IMG_");
	});

	it("is not offered before there is a report, and not on a report that did not read iCloud", async () => {
		await expect(takeout.plan({})).rejects.toThrow(/Import the photos first/);
		await takeout.createFolder(SOURCE);
		await takeout.createFolder(COPY);
		writeFileSync(join(local(), "google", PART), "zip");
		await takeout.setFolders({ source: SOURCE, archive: COPY });
		await expect(takeout.plan({})).rejects.toThrow(/Import the photos first/);
		// iCloud is not connected: the report has no cross lists
		expect((await finished(takeout.import())).state).toBe("succeeded");
		expect((await takeout.view()).repairBlocked).toMatch(
			/did not read the iCloud/,
		);
		await expect(takeout.plan({})).rejects.toThrow(/did not read the iCloud/);
	});

	it("is not offered while iCloud is copied, nor after a photo run that did not end well (m-5)", async () => {
		await reported();
		copy = { running: true, lastRunAt: null };
		await expect(takeout.plan({})).rejects.toThrow(/iCloud is being copied/);
		copy = { running: false, lastRunAt: null, unfinished: true };
		const view = await takeout.view();
		expect(view.repairBlocked).toMatch(/did not end well/);
		await expect(takeout.plan({})).rejects.toThrow(/did not end well/);
		expect(inputs.at(-1)?.mode).toBe("import");
	});

	it("is not offered when iCloud was copied after the report", async () => {
		await reported();
		copy = { running: false, lastRunAt: Date.now() + 60_000 };
		expect((await takeout.view()).auditStale).toBe(true);
		await expect(takeout.plan({})).rejects.toThrow(/copied after the report/);
	});

	// m-5: the report itself says "being copied" when iCloud's last photo run did not end well, so no repair is made from it
	it("is not made from a report that was built while iCloud's last photo run did not end well", async () => {
		await takeout.createFolder(SOURCE);
		await takeout.createFolder(COPY);
		writeFileSync(join(local(), "google", PART), "zip");
		await takeout.setFolders({ source: SOURCE, archive: COPY });
		mkdirSync(join(local(), "icloud"), { recursive: true });
		icloudArchive = { path: join(local(), "icloud"), digest: "d".repeat(20) };
		copy = { running: false, lastRunAt: null, unfinished: true };
		expect((await finished(takeout.import())).state).toBe("succeeded");
		expect(inputs.at(-1)).toMatchObject({
			mode: "import",
			icloudCopying: true,
		});
		expect((await takeout.view()).audit?.copying).toBe(true);
		// iCloud copies well again: the report is still of the stale library file, so it has to be made again
		copy = { running: false, lastRunAt: null };
		expect((await takeout.view()).repairBlocked).toMatch(
			/while the report was made/,
		);
		await expect(takeout.plan({})).rejects.toThrow(/while the report was made/);
		expect((await finished(takeout.audit())).state).toBe("succeeded");
		expect((await takeout.view()).repairBlocked).toBeNull();
	});

	it("is gone from the view once iCloud was copied after it was made", async () => {
		await previewed();
		copy = { running: false, lastRunAt: Date.now() + 60_000 };
		expect((await takeout.view()).plan).toBeNull();
	});

	it("is refused while another Google Photos job runs (the job is held, so that it cannot end in between)", async () => {
		await reported();
		let release: () => void = () => undefined;
		gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const first = await takeout.audit();
		await expect(takeout.plan({})).rejects.toThrow(/busy/);
		gate = null;
		release();
		expect((await ended(first.jobId)).state).toBe("succeeded");
	});
});

describe("applying", () => {
	it("refuses a preview that is not the one that is there, or whose digest differs", async () => {
		const plan = await previewed();
		await expect(
			takeout.apply({
				planId: "f".repeat(20),
				digest: plan.digest,
				first20: true,
			}),
		).rejects.toThrow(/archives changed/);
		await expect(
			takeout.apply({ planId: plan.id, digest: "e".repeat(64), first20: true }),
		).rejects.toThrow(/archives changed/);
		expect(jobs.activeParams("takeout.apply")).toEqual([]);
	});

	it("makes the first repair a try on 20 photos", async () => {
		const plan = await previewed();
		await expect(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: false }),
		).rejects.toThrow(/try on 20/);
		const done = await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		);
		expect(done.state).toBe("succeeded");
		const [first] = (await takeout.view()).applies;
		expect(first).toMatchObject({
			first20: true,
			state: "done",
			undone: false,
			undoable: true,
		});
		await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: false }),
		);
		expect((await takeout.view()).applies).toHaveLength(2);
	});

	it("writes through a unit that has both archives and no network, and without Immich says the repair is whole", async () => {
		const plan = await previewed();
		await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		);
		const s = spec("apply-files");
		expect(s.network).toBe("none");
		expect(s.mounts.find((m) => m.target === "/icloud")?.readOnly).toBe(false);
		expect(s.mounts.find((m) => m.target === "/archive")?.readOnly).toBe(false);
		const input = inputs.find((i) => i.mode === "apply-files");
		expect(input).toMatchObject({
			planId: plan.id,
			digest: plan.digest,
			first20: true,
			final: true,
		});
		expect(JSON.stringify(input)).not.toContain(KEY);
		// no Immich step ran
		expect(inputs.some((i) => i.mode === "immich")).toBe(false);
		expect(store.state().appliedAt).toBeGreaterThan(0);
	});

	it("is refused while iCloud is copied or its last photo run did not end well", async () => {
		const plan = await previewed();
		copy = { running: false, lastRunAt: null, unfinished: true };
		await expect(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		).rejects.toThrow(/did not end well/);
		copy = { running: true, lastRunAt: null };
		await expect(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		).rejects.toThrow(/iCloud is being copied/);
		expect(inputs.some((i) => i.mode === "apply-files")).toBe(false);
	});

	it("is refused by the job itself when iCloud became unfinished after the start was accepted (the unit checks too)", async () => {
		const plan = await previewed();
		const where = {
			archive: join(local(), "copy"),
			icloud: join(local(), "icloud"),
			root: local(),
			icloudRoot: join(local(), "icloud"),
		};
		copy = { running: false, lastRunAt: null, unfinished: true };
		const job = await jobs.start("takeout.apply", {
			...where,
			planId: plan.id,
			digest: plan.digest,
			applyId: "a".repeat(20),
			first20: true,
		});
		const view = await ended(job.id);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/did not end well/);
		expect(inputs.some((i) => i.mode === "apply-files")).toBe(false);
		const undo = await ended(
			(
				await jobs.start("takeout.plan", {
					archive: where.archive,
					icloud: where.icloud,
					options: plan.options,
				})
			).id,
		);
		expect(undo.state).toBe("failed");
	});

	it("uses the iCloud item's Immich with a second container that has the key and no archive", async () => {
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
		containers = [
			{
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
			} as unknown as ContainerRecord,
		];
		const plan = await previewed();
		expect((await takeout.view()).immich).toEqual({
			connected: true,
			container: "immich-server-1",
			source: "icloud",
			own: false,
		});
		const done = await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		);
		expect(done.state).toBe("succeeded");
		const files = spec("apply-files");
		const step = spec("immich");
		// the file unit has no key and no network; the Immich unit has the key and the network and no archive at all
		expect(files.network).toBe("none");
		expect(
			JSON.stringify(inputs.find((i) => i.mode === "apply-files")),
		).not.toContain(KEY);
		expect(inputs.find((i) => i.mode === "apply-files")).toMatchObject({
			final: false,
		});
		expect(step.network).toBe("bridge");
		expect(step.joinNetwork).toBe("immich_default");
		expect(
			step.mounts.filter(
				(m) => m.target === "/archive" || m.target === "/icloud",
			),
		).toEqual([]);
		const given = inputs.find((i) => i.mode === "immich") as {
			immich: { url: string; key: string; path: string };
			secrets: string[];
		};
		expect(given.immich).toMatchObject({
			url: "http://172.20.1.2:2283",
			key: KEY,
			path: "/external/icloud/Photos",
		});
		expect(given.secrets).toEqual([KEY]);
		// the key is in neither the log nor the view
		expect(JSON.stringify(await takeout.view())).not.toContain(KEY);
		expect(
			jobs.logLines(done.id, 0, 10_000, true).lines.join("\n"),
		).not.toContain(KEY);
		expect((await takeout.view()).applies[0]?.state).toBe("done");
	});

	it("says an Immich it cannot reach before anything is written", async () => {
		immich = {
			chosen: {
				container: "immich-server-1",
				project: null,
				service: null,
				port: 2283,
				library: "",
			},
			key: KEY,
		};
		const plan = await previewed();
		const done = await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		);
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(/not running on this host/);
		expect(inputs.some((i) => i.mode === "apply-files")).toBe(false);
	});

	it("says a key that cannot be read, and does not write", async () => {
		immich = {
			chosen: {
				container: "immich-server-1",
				project: null,
				service: null,
				port: 2283,
				library: "",
			},
			key: null,
		};
		const plan = await previewed();
		const done = await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		);
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(/API key/);
		expect(inputs.some((i) => i.mode === "apply-files")).toBe(false);
	});
});

describe("applying again (review I-4)", () => {
	const apply = (plan: { id: string; digest: string }, first20: boolean) =>
		takeout.apply({ planId: plan.id, digest: plan.digest, first20 });

	it("never makes an empty repair: what is done is not applied a second time, with the ids the server makes", async () => {
		const plan = await previewed();
		const tried = await apply(plan, true);
		await finished(Promise.resolve(tried));
		await expect(apply(plan, true)).rejects.toThrow(/first 20 photos .* done/);
		const all = await apply(plan, false);
		await finished(Promise.resolve(all));
		await expect(apply(plan, false)).rejects.toThrow(
			/Everything in this preview is done already/,
		);
		await expect(apply(plan, true)).rejects.toThrow(/done/);
		const after = (await takeout.view()).applies;
		expect(after.map((a) => a.id)).toEqual([all.applyId, tried.applyId]);
		// both can still be taken back, the newest first
		expect(after[0]?.undoable).toBe(true);
	});

	it("asks Immich again about what it had not shown yet under the same repair id, and the repair can still be taken back", async () => {
		connectImmich();
		mockRepairQuirks.immichPending = 3;
		const plan = await previewed();
		const tried = await apply(plan, true);
		await finished(Promise.resolve(tried));
		const [before] = (await takeout.view()).applies;
		expect(before).toMatchObject({ id: tried.applyId, pending: 3 });
		expect(store.state().repairPending?.count).toBe(3);
		// the same button again used to make a second, empty repair that cleared the warning
		await expect(apply(plan, true)).rejects.toThrow(/Check Immich again/);
		mockRepairQuirks.immichPending = 0;
		const filesBefore = inputs.filter((i) => i.mode === "apply-files").length;
		const done = await finished(takeout.recheck({ applyId: tried.applyId }));
		expect(done.state).toBe("succeeded");
		expect(inputs.filter((i) => i.mode === "apply-files").length).toBe(
			filesBefore,
		);
		expect(inputs.at(-1)).toMatchObject({
			mode: "immich",
			applyId: tried.applyId,
		});
		const after = (await takeout.view()).applies;
		expect(after).toHaveLength(1);
		expect(after[0]).toMatchObject({
			id: tried.applyId,
			pending: 0,
			undoable: true,
			undone: false,
		});
		expect(store.state().repairPending).toBeNull();
		expect(
			(await finished(takeout.undo({ applyId: tried.applyId }))).state,
		).toBe("succeeded");
	});

	it("checks again only a finished repair that has something pending, with Immich connected", async () => {
		const plan = await previewed();
		const tried = await apply(plan, true);
		await finished(Promise.resolve(tried));
		await expect(takeout.recheck({ applyId: tried.applyId })).rejects.toThrow(
			/Immich is not connected/,
		);
		connectImmich();
		await expect(takeout.recheck({ applyId: tried.applyId })).rejects.toThrow(
			/every date/,
		);
		await expect(takeout.recheck({ applyId: "f".repeat(20) })).rejects.toThrow(
			/no such repair/,
		);
	});

	it("goes on with an unfinished repair by the same choice and refuses the other one (m-1)", async () => {
		connectImmich();
		const plan = await previewed();
		breakMode = "immich";
		const tried = await apply(plan, true);
		expect((await finished(Promise.resolve(tried))).state).toBe("failed");
		expect((await takeout.view()).applies[0]).toMatchObject({
			id: tried.applyId,
			state: "files",
			first20: true,
		});
		await expect(apply(plan, false)).rejects.toThrow(
			/try on 20 .* not finished/,
		);
		breakMode = null;
		const again = await apply(plan, true);
		expect(again.applyId).toBe(tried.applyId);
		expect((await finished(Promise.resolve(again))).state).toBe("succeeded");
		const after = (await takeout.view()).applies;
		expect(after).toHaveLength(1);
		expect(after[0]?.state).toBe("done");
	});
});

describe("an Immich of its own (D14: the iCloud item has none)", () => {
	const OWN = {
		container: "immich-server-1",
		port: 2283,
		library: "",
		key: KEY,
	};
	const secretKey = () => secrets.get("takeout/immich-key")?.reveal() ?? null;

	it("lists the Immich servers of this host and whether they see the iCloud photos", async () => {
		await reported();
		containers = [immichContainer()];
		const targets = await takeout.immichTargets();
		expect(targets).toHaveLength(1);
		expect(targets[0]).toMatchObject({
			container: "immich-server-1",
			importPath: "/external/icloud/Photos",
		});
	});

	it("is connected once: the key goes to the vault, the view says the container and where it comes from, and never the key", async () => {
		await reported();
		containers = [immichContainer()];
		expect((await takeout.view()).immich).toEqual({
			connected: false,
			container: null,
			source: null,
			own: false,
		});
		await takeout.immichConnect(OWN);
		expect((await takeout.view()).immich).toEqual({
			connected: true,
			container: "immich-server-1",
			source: "takeout",
			own: true,
		});
		expect(secretKey()).toBe(KEY);
		// project and service are noted, so that the key only goes to the container that was chosen
		expect(store.settings()?.immich).toMatchObject({
			container: "immich-server-1",
			project: "immich",
			service: "immich-server",
		});
		expect(JSON.stringify(await takeout.view())).not.toContain(KEY);
		expect(JSON.stringify(store.state())).not.toContain(KEY);
	});

	it("is used by the repair: the file unit has no key and no network, the Immich unit has them, and the key is in no log line", async () => {
		await reported();
		containers = [immichContainer()];
		await takeout.immichConnect(OWN);
		const plan = await previewed();
		const done = await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		);
		expect(done.state).toBe("succeeded");
		const files = inputs.find((i) => i.mode === "apply-files");
		const step = inputs.find((i) => i.mode === "immich") as {
			immich: { url: string; key: string };
			secrets: string[];
		};
		expect(JSON.stringify(files)).not.toContain(KEY);
		expect(spec("apply-files").network).toBe("none");
		expect(step.immich.key).toBe(KEY);
		expect(step.secrets).toEqual([KEY]);
		expect(spec("immich").network).toBe("bridge");
		expect(
			spec("immich").mounts.filter(
				(m) => m.target === "/archive" || m.target === "/icloud",
			),
		).toEqual([]);
		expect(
			jobs.logLines(done.id, 0, 10_000, true).lines.join("\n"),
		).not.toContain(KEY);
		expect(JSON.stringify(await takeout.view())).not.toContain(KEY);
	});

	it("is not the one the repair uses when the iCloud item has an Immich: that one wins, and a second is refused", async () => {
		await reported();
		containers = [immichContainer()];
		connectImmich();
		expect((await takeout.view()).immich.source).toBe("icloud");
		await expect(takeout.immichConnect(OWN)).rejects.toThrow(
			/iCloud item is connected/,
		);
		expect(secretKey()).toBeNull();
	});

	it("refuses a container that is not an Immich server, and stores nothing", async () => {
		await reported();
		containers = [
			{
				name: "web",
				image: "nginx:latest",
				project: null,
				service: null,
				state: "running",
				networks: [],
				mounts: [],
			} as unknown as ContainerRecord,
		];
		await expect(
			takeout.immichConnect({ ...OWN, container: "web" }),
		).rejects.toThrow(/not an Immich server/);
		expect(secretKey()).toBeNull();
		expect(store.settings()?.immich).toBeNull();
	});

	it("is forgotten with its key when disconnected, and the repair is files only again", async () => {
		await reported();
		containers = [immichContainer()];
		await takeout.immichConnect(OWN);
		await takeout.immichDisconnect();
		expect(secretKey()).toBeNull();
		expect(store.settings()?.immich).toBeNull();
		expect((await takeout.view()).immich.connected).toBe(false);
	});

	it("says a key that cannot be read, and does not write", async () => {
		await reported();
		containers = [immichContainer()];
		await takeout.immichConnect(OWN);
		secrets.delete("takeout/immich-key");
		const plan = await previewed();
		const done = await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		);
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(/connect Immich again in the Repair tab/);
		expect(inputs.some((i) => i.mode === "apply-files")).toBe(false);
	});

	it("takes the repair back through the same connection", async () => {
		await reported();
		containers = [immichContainer()];
		await takeout.immichConnect(OWN);
		const plan = await previewed();
		const tried = await takeout.apply({
			planId: plan.id,
			digest: plan.digest,
			first20: true,
		});
		await finished(Promise.resolve(tried));
		const undone = await finished(takeout.undo({ applyId: tried.applyId }));
		expect(undone.state).toBe("succeeded");
		const step = inputs.find((i) => i.mode === "immich-undo") as {
			immich: { key: string };
		};
		expect(step.immich.key).toBe(KEY);
		expect(
			JSON.stringify(inputs.find((i) => i.mode === "undo-files")),
		).not.toContain(KEY);
	});
});

describe("taking back", () => {
	async function twice() {
		const plan = await previewed();
		await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		);
		await new Promise((r) => setTimeout(r, 5));
		await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: false }),
		);
		const [newest, older] = (await takeout.view()).applies;
		if (!newest || !older) throw new Error("two repairs expected");
		return { newest, older };
	}

	it("is for the newest repair only, the older one waits", async () => {
		const { newest, older } = await twice();
		expect(newest.undoable).toBe(true);
		expect(older.undoable).toBe(false);
		await expect(takeout.undo({ applyId: older.id })).rejects.toThrow(
			/newer repair has to be undone first/,
		);
		expect((await finished(takeout.undo({ applyId: newest.id }))).state).toBe(
			"succeeded",
		);
		const after = (await takeout.view()).applies;
		expect(after.find((a) => a.id === newest.id)).toMatchObject({
			undone: true,
			undoable: false,
			state: "undone",
		});
		expect(after.find((a) => a.id === older.id)?.undoable).toBe(true);
		await expect(takeout.undo({ applyId: newest.id })).rejects.toThrow(
			/taken back already/,
		);
		expect((await finished(takeout.undo({ applyId: older.id }))).state).toBe(
			"succeeded",
		);
	});

	it("is for a repair that exists", async () => {
		await previewed();
		await expect(takeout.undo({ applyId: "f".repeat(20) })).rejects.toThrow(
			/no such repair/,
		);
	});

	it("also works while the last iCloud photo run did not end well, and not while iCloud is copied", async () => {
		const { newest } = await twice();
		copy = { running: false, lastRunAt: null, unfinished: true };
		expect((await finished(takeout.undo({ applyId: newest.id }))).state).toBe(
			"succeeded",
		);
		const { older } = {
			older: (await takeout.view()).applies.find((a) => !a.undone),
		};
		copy = { running: true, lastRunAt: null };
		await expect(takeout.undo({ applyId: older?.id ?? "" })).rejects.toThrow(
			/iCloud is being copied/,
		);
	});

	it("does not call a repair undone when its record is damaged (the changes it lost are still there)", async () => {
		const { newest, older } = await twice();
		mockRepairQuirks.journalDamaged = true;
		const view = await finished(takeout.undo({ applyId: newest.id }));
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/record of this repair is damaged/);
		const after = (await takeout.view()).applies;
		expect(after.find((a) => a.id === newest.id)).toMatchObject({
			state: "damaged",
			undone: false,
			undoable: true,
		});
		expect(after.find((a) => a.id === older.id)?.undoable).toBe(false);
	});

	it("does not block a new repair with a damaged record, cannot be finished without Immich, and can be taken back again (review I-1)", async () => {
		connectImmich();
		const plan = await previewed();
		const tried = await takeout.apply({
			planId: plan.id,
			digest: plan.digest,
			first20: true,
		});
		await finished(Promise.resolve(tried));
		mockRepairQuirks.journalDamaged = true;
		expect(
			(await finished(takeout.undo({ applyId: tried.applyId }))).state,
		).toBe("failed");
		expect((await takeout.view()).applies[0]?.state).toBe("damaged");
		// the button "finish without Immich" is for a repair that waits for Immich, which this one does not
		await expect(
			takeout.undo({ applyId: tried.applyId, withoutImmich: true }),
		).rejects.toThrow(/waits for Immich/);
		// it is not gone on with, and Immich is not asked about it
		await expect(takeout.recheck({ applyId: tried.applyId })).rejects.toThrow(
			/damaged/,
		);
		// nothing is "being taken back": the rest of the preview can be applied
		const rest = await takeout.apply({
			planId: plan.id,
			digest: plan.digest,
			first20: false,
		});
		expect((await finished(Promise.resolve(rest))).state).toBe("succeeded");
		// the damaged repair stays in the list as it is
		expect(
			(await takeout.view()).applies.find((a) => a.id === tried.applyId),
		).toMatchObject({ state: "damaged" });
	});

	it("closes a damaged repair: no file is touched, it counts as undone, and the older repair can be taken back (review I-1)", async () => {
		const { newest, older } = await twice();
		mockRepairQuirks.journalDamaged = true;
		await finished(takeout.undo({ applyId: newest.id }));
		// while it is there the older one waits
		await expect(takeout.undo({ applyId: older.id })).rejects.toThrow(
			/newer repair has to be undone first/,
		);
		// only a damaged repair can be closed, and not together with finishing without Immich
		await expect(
			takeout.undo({ applyId: older.id, close: true }),
		).rejects.toThrow(/record is damaged can be closed/);
		await expect(
			takeout.undo({ applyId: newest.id, close: true, withoutImmich: true }),
		).rejects.toThrow(/not both/);
		const before = inputs.length;
		// review m-D and m-G: closing needs neither archive nor iCloud to be settled, and leaves the Home notice of other repairs alone
		copy = { running: true, lastRunAt: null };
		store.patch({ repairPending: { count: 3, since: 1 } });
		const closing = await finished(
			takeout.undo({ applyId: newest.id, close: true }),
		);
		expect(closing.state).toBe("succeeded");
		copy = { running: false, lastRunAt: null };
		expect(store.state().repairPending).toEqual({ count: 3, since: 1 });
		expect(inputs.slice(before).map((i) => i.mode)).toEqual(["close"]);
		expect(
			specs
				.at(-1)
				?.mounts.map((m) => m.target)
				.sort(),
		).toEqual(["/job", "/state"]);
		expect((closing as { title?: string }).title ?? "").not.toMatch(/Undo/);
		const after = (await takeout.view()).applies;
		expect(after.find((a) => a.id === newest.id)).toMatchObject({
			state: "closed",
			undone: true,
			undoable: false,
		});
		expect(after.find((a) => a.id === older.id)?.undoable).toBe(true);
		mockRepairQuirks.journalDamaged = false;
		expect((await finished(takeout.undo({ applyId: older.id }))).state).toBe(
			"succeeded",
		);
		// a closed repair is not closed twice
		await expect(
			takeout.undo({ applyId: newest.id, close: true }),
		).rejects.toThrow(/taken back already/);
	});

	// M4 review m-6: closing a repair changes one row; neo's own disk being short of its reserve must not keep it open
	it("closes a damaged repair even when neod's own disk is short of its reserve, which stops every other job", async () => {
		const { newest } = await twice();
		mockRepairQuirks.journalDamaged = true;
		await finished(takeout.undo({ applyId: newest.id }));
		const jobs2 = new JobService({
			db,
			root: join(base, "jobs2"),
			clock: Date.now,
			mode: "in-process",
			host,
		});
		const other = wireTakeout({
			db,
			secrets,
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
		const end = (id: string) =>
			new Promise<JobView>((resolve) => {
				const off = jobs2.watch(id, (view) => {
					if (!isFinal(view.state)) return;
					queueMicrotask(() => off());
					resolve(view);
				});
			});
		try {
			// the reserve is there for the others...
			const survey = await end((await other.service.survey()).jobId);
			expect(survey.state).toBe("failed");
			expect(survey.message).toMatch(/free/);
			// ...not for this
			const closing = await end(
				(await other.service.undo({ applyId: newest.id, close: true })).jobId,
			);
			expect(closing.state).toBe("succeeded");
		} finally {
			await jobs2.stop();
		}
		expect(
			(await takeout.view()).applies.find((a) => a.id === newest.id),
		).toMatchObject({ state: "closed", undone: true });
	});

	it("keeps a repair that changed Immich as 'files taken back, Immich not yet' when Immich is not connected, and finishes it when it is", async () => {
		const { newest } = await twice();
		mockRepairQuirks.immichRecords = true;
		const first = await finished(takeout.undo({ applyId: newest.id }));
		expect(first.state).toBe("failed");
		expect(first.message).toMatch(/Connect Immich/);
		const waiting = (await takeout.view()).applies.find(
			(a) => a.id === newest.id,
		);
		expect(waiting).toMatchObject({
			state: "undoing",
			undone: false,
			undoable: true,
		});
		// nothing new is applied on top of it
		const plan = (await takeout.view()).plan;
		await expect(
			takeout.apply({
				planId: plan?.id ?? "",
				digest: plan?.digest ?? "",
				first20: false,
			}),
		).rejects.toThrow(/being taken back and is not finished/);
		// Immich is back: the same repair is taken back again, and now it is undone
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
		expect((await finished(takeout.undo({ applyId: newest.id }))).state).toBe(
			"succeeded",
		);
		expect(
			(await takeout.view()).applies.find((a) => a.id === newest.id),
		).toMatchObject({ state: "undone", undone: true });
	});

	it("keeps a repair 'not taken back completely' when the Immich step fails after the files are back: nothing is applied or checked on top of it, and the next undo finishes it (review N-3)", async () => {
		connectImmich();
		const plan = await previewed();
		const tried = await takeout.apply({
			planId: plan.id,
			digest: plan.digest,
			first20: true,
		});
		await finished(Promise.resolve(tried));
		breakMode = "immich-undo";
		expect(
			(await finished(takeout.undo({ applyId: tried.applyId }))).state,
		).toBe("failed");
		const waiting = (await takeout.view()).applies[0];
		expect(waiting).toMatchObject({
			state: "undoing",
			undone: false,
			undoable: true,
		});
		await expect(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		).rejects.toThrow(/being taken back/);
		await expect(takeout.recheck({ applyId: tried.applyId })).rejects.toThrow(
			/Take it back again to finish it/,
		);
		breakMode = null;
		expect(
			(await finished(takeout.undo({ applyId: tried.applyId }))).state,
		).toBe("succeeded");
		expect((await takeout.view()).applies[0]).toMatchObject({
			state: "undone",
			undone: true,
		});
	});

	it("can be finished without Immich, with Immich gone for good: what neod set there stays, and a repair that is not waiting cannot be (review m-b)", async () => {
		const plan = await previewed();
		const tried = await takeout.apply({
			planId: plan.id,
			digest: plan.digest,
			first20: true,
		});
		await finished(Promise.resolve(tried));
		await expect(
			takeout.undo({ applyId: tried.applyId, withoutImmich: true }),
		).rejects.toThrow(/waits for Immich/);
		mockRepairQuirks.immichRecords = true;
		expect(
			(await finished(takeout.undo({ applyId: tried.applyId }))).state,
		).toBe("failed");
		expect((await takeout.view()).applies[0]?.state).toBe("undoing");
		const done = await finished(
			takeout.undo({ applyId: tried.applyId, withoutImmich: true }),
		);
		expect(done.state).toBe("succeeded");
		expect(inputs.at(-1)).toMatchObject({
			mode: "undo-files",
			markUndone: true,
			ignoreImmich: true,
		});
		expect(inputs.filter((i) => i.mode === "immich-undo")).toHaveLength(0);
		expect((await takeout.view()).applies[0]).toMatchObject({
			state: "undone",
			undone: true,
		});
	});

	it("clears what Immich had not shown yet", async () => {
		const plan = await previewed();
		await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		);
		store.patch({ repairPending: { count: 3, since: 1 } });
		const [first] = (await takeout.view()).applies;
		await finished(takeout.undo({ applyId: first?.id ?? "" }));
		expect(store.state().repairPending).toBeNull();
	});
});

describe("what the page is told to look at", () => {
	it("asks about Immich pictures that were not shown after a day, with counts only", () => {
		const day = 24 * 3_600_000;
		store.patch({
			settings: {
				source: SOURCE,
				archive: COPY,
				archiveId: "a".repeat(20),
				immich: null,
			},
			repairPending: { count: 4, since: 1000 },
		});
		expect(
			takeoutAttention(store, { now: () => 1000 + day - 1 }).map((i) => i.id),
		).not.toContain("takeout-immich-pending");
		const item = takeoutAttention(store, { now: () => 1000 + day + 1 }).find(
			(i) => i.id === "takeout-immich-pending",
		);
		expect(item?.detail).toMatch(/4 /);
		expect(JSON.stringify(item)).not.toMatch(/IMG_|\.jpg/);
	});
});
