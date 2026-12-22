import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { addMachine, startTestHost, type TestHost } from "../agent/test-rig.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	dropLeftovers,
	type Leftover,
	noteLeftover,
	readLeftovers,
} from "../jobs/leftovers.js";
import { BoxLeftovers } from "./leftovers.js";

// What a job left on box 2 (I-3): taken from the job's folder when the job is over, kept in the database (so a restart of neod does not lose
// it), removed from the box when the box answers, and never anything that is somebody else's.

const MIB = 2 ** 20;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

let db: Db;
let host: TestHost;
let root: string;
let active: string[];
let states: Record<string, string>;
let logged: string[];
let leftovers: BoxLeftovers;

const jobs = () => ({
	activeIds: () => active,
	dirOf: (id: string) => join(root, id),
	get: (id: string) => (states[id] ? { state: states[id] } : null),
});

function make(): BoxLeftovers {
	return new BoxLeftovers({
		db,
		clock: Date.now,
		vm: host.composite,
		jobsRoot: root,
		jobs: jobs(),
		boxExists: () => true,
		log: (m) => logged.push(m),
		intervalMs: 3_600_000,
	});
}

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	host = await startTestHost([]);
	root = mkdtempSync(join(tmpdir(), "neo-leftovers-"));
	active = [];
	states = {};
	logged = [];
	leftovers = make();
});
afterEach(async () => {
	leftovers.stop();
	await host.stop();
	db.$client.close();
	rmSync(root, { recursive: true, force: true });
});

const JOB = "aaaaaaaaaaaa";
const jobDir = (id: string) => {
	const dir = join(root, id);
	mkdirSync(dir, { recursive: true });
	return dir;
};
const note = (id: string, item: Omit<Leftover, "box">) =>
	noteLeftover(jobDir(id), { box: host.box.id, ...item });
const volumeNames = async () =>
	(await host.box.vm.volumes("neo-vms")).map((v) => v.name);
async function online(): Promise<void> {
	for (let i = 0; i < 200 && host.box.connection.state.link !== "online"; i++)
		await sleep(10);
	expect(host.box.connection.state.link).toBe("online");
}

describe("what a finished job left on box 2 is removed when the box answers", () => {
	test("a half-copied volume and a machine whose undo could not run, after a broken connection and a restart of neod", async () => {
		await host.box.vm.createVolume("neo-vms", "half.qcow2", 8 * MIB, "qcow2");
		await addMachine(host.box.vm, "orphan");
		const orphan = await host.box.vm.get("orphan");
		note(JOB, { kind: "volume", pool: "neo-vms", name: "half.qcow2" });
		note(JOB, {
			kind: "machine",
			pool: "",
			name: "orphan",
			uuid: orphan?.id,
		});
		states[JOB] = "failed";

		// the box is away when the job is over: the rows are kept
		host.box.setAway(true);
		await sleep(80);
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(leftovers.pending()).toHaveLength(2);
		expect(readLeftovers(join(root, JOB))).toEqual([]);

		// neod restarts (a new service on the same database): the rows are still there, and the box coming back is what removes them
		leftovers.stop();
		leftovers = make();
		expect(leftovers.pending()).toHaveLength(2);
		host.box.setAway(false);
		await online();
		await leftovers.sweep();
		expect(leftovers.pending()).toEqual([]);
		expect(await volumeNames()).not.toContain("half.qcow2");
		expect(await volumeNames()).not.toContain("orphan-disk0.qcow2");
		expect(await host.box.vm.get("orphan")).toBeNull();
	});

	test("a job that succeeded leaves nothing, whatever its file says", async () => {
		await host.box.vm.createVolume("neo-vms", "kept.qcow2", 8 * MIB, "qcow2");
		note(JOB, { kind: "volume", pool: "neo-vms", name: "kept.qcow2" });
		states[JOB] = "succeeded";
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(leftovers.pending()).toEqual([]);
		expect(await volumeNames()).toContain("kept.qcow2");
		expect(readLeftovers(join(root, JOB))).toEqual([]);
	});

	test("at the start, every job that is over is collected and one that is still running keeps its list", async () => {
		await host.box.vm.createVolume("neo-vms", "old.qcow2", 8 * MIB, "qcow2");
		await host.box.vm.createVolume("neo-vms", "live.qcow2", 8 * MIB, "qcow2");
		note(JOB, { kind: "volume", pool: "neo-vms", name: "old.qcow2" });
		note("bbbbbbbbbbbb", {
			kind: "volume",
			pool: "neo-vms",
			name: "live.qcow2",
		});
		states[JOB] = "interrupted";
		states.bbbbbbbbbbbb = "running";
		active = ["bbbbbbbbbbbb"];
		leftovers.collectAll();
		await leftovers.sweep();
		expect(await volumeNames()).not.toContain("old.qcow2");
		expect(await volumeNames()).toContain("live.qcow2");
		expect(readLeftovers(join(root, "bbbbbbbbbbbb"))).toHaveLength(1);
	});
});

describe("it never removes what belongs to somebody else", () => {
	test("a thing that a running job has on its own list", async () => {
		await host.box.vm.createVolume("neo-vms", "shared.qcow2", 8 * MIB, "qcow2");
		note(JOB, { kind: "volume", pool: "neo-vms", name: "shared.qcow2" });
		states[JOB] = "failed";
		// another job, running, is making the same thing now
		note("cccccccccccc", {
			kind: "volume",
			pool: "neo-vms",
			name: "shared.qcow2",
		});
		active = ["cccccccccccc"];
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await volumeNames()).toContain("shared.qcow2");
		expect(leftovers.pending()).toHaveLength(1);
		// it is over: now it goes
		active = [];
		dropLeftovers(join(root, "cccccccccccc"));
		await leftovers.sweep();
		expect(await volumeNames()).not.toContain("shared.qcow2");
	});

	test("a volume that an existing machine uses", async () => {
		await addMachine(host.box.vm, "owner-vm");
		note(JOB, {
			kind: "volume",
			pool: "neo-vms",
			name: "owner-vm-disk0.qcow2",
		});
		states[JOB] = "failed";
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await volumeNames()).toContain("owner-vm-disk0.qcow2");
		expect(await host.box.vm.get("owner-vm")).not.toBeNull();
		// the row is not the job's to keep: it is dropped, not retried for ever
		expect(leftovers.pending()).toEqual([]);
	});

	test("a machine of the same name with another UUID, and a machine that is running", async () => {
		await addMachine(host.box.vm, "same-name");
		note(JOB, {
			kind: "machine",
			pool: "",
			name: "same-name",
			uuid: "00000000-0000-4000-8000-000000000000",
		});
		await addMachine(host.box.vm, "running-one");
		const running = await host.box.vm.get("running-one");
		await host.box.vm.power("running-one", "start");
		note(JOB, {
			kind: "machine",
			pool: "",
			name: "running-one",
			uuid: running?.id,
		});
		states[JOB] = "failed";
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await host.box.vm.get("same-name")).not.toBeNull();
		expect(await host.box.vm.get("running-one")).not.toBeNull();
		expect(await volumeNames()).toContain("same-name-disk0.qcow2");
		expect(await volumeNames()).toContain("running-one-disk0.qcow2");
		// the foreign one is dropped, the running one waits and is told once
		expect(leftovers.pending().map((r) => r.name)).toEqual(["running-one"]);
		await leftovers.sweep();
		expect(logged).toHaveLength(1);
	});

	test("a box that was removed has nothing to clean", async () => {
		note(JOB, { kind: "volume", pool: "neo-vms", name: "gone.qcow2" });
		states[JOB] = "failed";
		leftovers.stop();
		leftovers = new BoxLeftovers({
			db,
			clock: Date.now,
			vm: host.composite,
			jobsRoot: root,
			jobs: jobs(),
			boxExists: () => false,
			log: () => {},
		});
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(leftovers.pending()).toEqual([]);
	});
});
