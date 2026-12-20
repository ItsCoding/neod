import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ContainerRecord,
	createHost,
	type DockerDriver,
	type RunOnceSpec,
} from "@neo/host";
import { ICLOUD_ITEM_ID, type JobView, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import { SecretStore } from "../../secrets/store.js";
import type { ItemsService } from "../items/service.js";
import { wireBackupItems } from "../items/wiring.js";
import type { ICloudService } from "./service.js";
import { wireICloud } from "./wiring.js";

// A worker container that Docker cannot start (its image is gone, the daemon is down) is said as that: never as an answer of
// Apple or of Immich. A case: an image removed by a deploy while a copy ran must not show up as "Immich answered with an
// error" in the log.

let base: string;
let db: Db;
let jobs: JobService;
let items: ItemsService;
let icloud: ICloudService;
let docker: DockerDriver;

const photos = () => join(base, "local", "me", "Photos");
const immichServer = (): ContainerRecord =>
	({
		id: "i1",
		name: "immich-server-1",
		image: "ghcr.io/immich-app/immich-server:release",
		project: "immich",
		service: "immich-server",
		state: "running",
		networks: [{ name: "bridge", ip: "172.17.0.9" }],
		mounts: [{ type: "bind", source: photos(), target: "/external/icloud" }],
	}) as unknown as ContainerRecord;

const account = {
	email: "me@example.com",
	password: "apple-secret-pw",
	destination: { share: null, folder: "me" },
	content: {
		photos: true,
		sharedLibrary: true,
		hidden: true,
		sharedAlbums: true,
		edited: true,
		drive: true,
		driveFolders: [],
	},
	immich: null,
};
const immich = {
	container: "immich-server-1",
	project: "immich",
	service: "immich-server",
	port: 2283,
	library: "",
	key: "immich-key",
};

beforeEach(async () => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-icloud-start-")));
	for (const dir of ["local", "jobs"]) mkdirSync(join(base, dir));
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
	const secrets = new SecretStore(db, randomBytes(32), Date.now);
	items = wireBackupItems({
		db,
		clock: Date.now,
		zone: () => "UTC",
		jobs,
		restoredRoot: join(base, "restored"),
	});
	icloud = wireICloud({
		db,
		secrets,
		clock: Date.now,
		zone: () => "UTC",
		jobs,
		items,
		docker,
		repositoryDir: async () => null,
		mock: {
			localRoot: join(base, "local"),
			statfs: async () => ({ blocks: 2 ** 30, bsize: 4096, bavail: 2 ** 29 }),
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

/** What `docker run` says when it cannot make the container (exit 125, which the driver turns into this). */
const NO_SUCH_IMAGE = () =>
	new NeoError("NOT_FOUND", "No such image: sha256:c7ffc62d");

/** Plays the worker as before, except where `when` says the container cannot be made. */
function breakRuns(when: (spec: RunOnceSpec, call: number) => unknown) {
	const play = docker.runOnce.bind(docker);
	let call = 0;
	docker.runOnce = async (spec) => {
		call += 1;
		const error = when(spec, call);
		if (error) throw error;
		return play(spec);
	};
}

async function connect(withImmich: boolean) {
	await icloud.createFolder(account.destination);
	const { containers } = docker;
	docker.containers = async (opts) => [
		...(await containers.call(docker, opts)),
		immichServer(),
	];
	await icloud.connect({ ...account, immich: withImmich ? immich : null });
}

const signedIn = async (jobId: string) => {
	for (let i = 0; i < 300; i += 1) {
		const code = (await icloud.view()).active?.code;
		if (code) break;
		await new Promise((r) => setTimeout(r, 20));
	}
	await icloud.verifyCode(jobId, "123456");
	return ended(jobId);
};

describe("a worker image that is not there", () => {
	it("stops the run at once, before Apple is asked for anything", async () => {
		await connect(false);
		let started = 0;
		const play = docker.runOnce.bind(docker);
		docker.runOnce = async (spec) => {
			started += 1;
			return play(spec);
		};
		docker.buildImage = async () => {
			throw new NeoError("INTERNAL", "could not reach Docker Hub");
		};
		const run = await items.runNow(ICLOUD_ITEM_ID);
		const done = await ended(run.jobId);
		expect(done.state).toBe("failed");
		expect(done.message).toBe(
			"The iCloud worker image is missing; install again or run the installer (stage 72).",
		);
		expect(started).toBe(0);
	});
});

describe("a worker container that does not start", () => {
	it("fails the run with its own words, before anything is copied", async () => {
		await connect(false);
		breakRuns(() => NO_SUCH_IMAGE());
		const run = await items.runNow(ICLOUD_ITEM_ID);
		const done = await ended(run.jobId);
		expect(done.state).toBe("failed");
		expect(done.message).toMatch(/^The iCloud worker could not be started/);
		expect(done.message).toMatch(/image is missing/);
		expect(done.message).toMatch(/installer \(stage 72\)/);
		expect(done.message).not.toMatch(/Immich|Apple/);
	});

	it("is a test that failed to start, not an answer of Apple", async () => {
		await connect(false);
		breakRuns(() => new NeoError("UNAVAILABLE", "Docker is not reachable"));
		const done = await ended((await icloud.test()).jobId);
		expect(done.state).toBe("failed");
		const view = (await icloud.view()).account;
		expect(view?.lastTest?.error).toMatchObject({
			code: "worker_start",
			detail: "Docker is not reachable",
		});
		expect(view?.signIn).toBeNull();
	});

	it("does not say an Immich answer when the Immich container could not be made", async () => {
		await connect(true);
		breakRuns((spec) => (spec.name?.endsWith("-immich") ? NO_SUCH_IMAGE() : 0));
		const run = await items.runNow(ICLOUD_ITEM_ID);
		const done = await signedIn(run.jobId);
		// the copy is saved and says so
		expect(done.state).toBe("succeeded");
		const last = (await icloud.view()).account?.lastRun;
		expect(last?.immich?.error?.code).toBe("worker_start");
		expect(last?.immich?.error?.detail).toMatch(/image is missing/);
		const note = items.runs({ itemId: ICLOUD_ITEM_ID, limit: 1 })[0];
		expect(JSON.stringify(note)).not.toContain("Immich answered");
		expect(done.message ?? "").not.toContain("Immich answered");
	});

	it("is found out before the Immich step when the image went while the copy ran", async () => {
		await connect(true);
		const play = docker.runOnce.bind(docker);
		const ran: string[] = [];
		docker.runOnce = async (spec) => {
			ran.push(spec.name ?? "");
			const out = await play(spec);
			// a deploy removes the image once the first container is done
			if (!spec.name?.endsWith("-immich"))
				for (const image of await docker.images())
					if (image.repoTags.some((t) => t.startsWith("local/neo-icloud:")))
						await docker.removeImage(image.id);
			return out;
		};
		const run = await items.runNow(ICLOUD_ITEM_ID);
		const done = await signedIn(run.jobId);
		expect(done.state).toBe("succeeded");
		// no second container was tried
		expect(ran.filter((n) => n.endsWith("-immich"))).toEqual([]);
		const last = (await icloud.view()).account?.lastRun;
		expect(last?.immich?.error?.code).toBe("worker_start");
		expect(last?.immich?.error?.detail).toMatch(
			/The iCloud worker image is missing; install again or run the installer \(stage 72\)/,
		);
	});
});
