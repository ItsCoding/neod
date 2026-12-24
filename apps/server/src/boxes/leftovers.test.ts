import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { qcow2Header } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { addMachine, startTestHost, type TestHost } from "../agent/test-rig.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import {
	dropLeftovers,
	type Leftover,
	machinePicture,
	noteLeftover,
	readLeftovers,
	volumePicture,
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
let ended: Record<string, number>;
let logged: string[];
let leftovers: BoxLeftovers;
/** Added to the clock of the service (a test that lets two weeks pass). */
let skew = 0;
/** The volumes of box 2 that a kept original holds (what `isKept` says). */
let kept: Set<string>;
/** The machines whose UEFI and TPM files were kept aside, and whether each was still there when it happened. */
let asided: { name: string; uuid: string; thereStill: boolean }[];
let asideFails = false;
const keepFirmware = async (_box: string, name: string, uuid: string) => {
	if (asideFails)
		throw new NeoError("CONFLICT", "no room to keep the files aside");
	asided.push({
		name,
		uuid,
		thereStill: (await host.box.vm.get(name)) !== null,
	});
	return `/var/lib/libvirt/neo-firmware/${uuid}`;
};

const jobs = () => ({
	activeIds: () => active,
	dirOf: (id: string) => join(root, id),
	get: (id: string) =>
		states[id]
			? { state: states[id] ?? "", updatedAt: ended[id] ?? Date.now() }
			: null,
});

function make(): BoxLeftovers {
	return new BoxLeftovers({
		db,
		clock: () => Date.now() + skew,
		vm: host.composite,
		jobsRoot: root,
		jobs: jobs(),
		boxExists: () => true,
		boxName: () => "box 2",
		isKept: (_box, pool, volume) => kept.has(`${pool}/${volume}`),
		keepFirmware,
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
	ended = {};
	kept = new Set();
	asided = [];
	asideFails = false;
	skew = 0;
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
/** What the job writes down of a machine it made (see `Leftover.stamp`). */
const stampOf = async (name: string) =>
	(await machinePicture(host.box.vm, name)) ?? undefined;
/** The same for a volume the job made or filled. */
const volumeStamp = async (pool: string, name: string) =>
	(await volumePicture(host.box.vm, pool, name)) ?? undefined;
/** A volume of the list, with the picture the job took of it. */
const noteVolume = async (id: string, pool: string, name: string) =>
	note(id, {
		kind: "volume",
		pool,
		name,
		stamp: await volumeStamp(pool, name),
	});
async function online(): Promise<void> {
	for (let i = 0; i < 200 && host.box.connection.state.link !== "online"; i++)
		await sleep(10);
	expect(host.box.connection.state.link).toBe("online");
}

describe("what a finished job left on box 2 is removed when the box answers", () => {
	test("a machine goes only after its UEFI and TPM files were kept aside, and stays when they cannot be", async () => {
		await addMachine(host.box.vm, "orphan");
		const orphan = await host.box.vm.get("orphan");
		note(JOB, {
			kind: "machine",
			pool: "",
			name: "orphan",
			uuid: orphan?.id,
			stamp: await stampOf("orphan"),
		});
		states[JOB] = "failed";
		await online();

		asideFails = true;
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await host.box.vm.get("orphan")).not.toBeNull();
		expect(leftovers.pending()).toHaveLength(1);

		asideFails = false;
		await leftovers.sweep();
		expect(await host.box.vm.get("orphan")).toBeNull();
		expect(asided).toEqual([
			{ name: "orphan", uuid: orphan?.id, thereStill: true },
		]);
		expect(logged.some((m) => m.includes("were not deleted"))).toBe(true);
	});

	test("a half-copied volume and a machine whose undo could not run, after a broken connection and a restart of neod", async () => {
		await host.box.vm.createVolume("neo-vms", "half.qcow2", 8 * MIB, "qcow2");
		await addMachine(host.box.vm, "orphan");
		const orphan = await host.box.vm.get("orphan");
		await noteVolume(JOB, "neo-vms", "half.qcow2");
		note(JOB, {
			kind: "machine",
			pool: "",
			name: "orphan",
			uuid: orphan?.id,
			stamp: await stampOf("orphan"),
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
		await noteVolume(JOB, "neo-vms", "old.qcow2");
		await noteVolume("bbbbbbbbbbbb", "neo-vms", "live.qcow2");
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
		await noteVolume(JOB, "neo-vms", "shared.qcow2");
		states[JOB] = "failed";
		// another job, running, is making the same thing now
		await noteVolume("cccccccccccc", "neo-vms", "shared.qcow2");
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

	// m-6 (HOLDINGS): "uses" is what the box holds by every definition it keeps, with the bases of qcow2 chains
	test("a volume that only a snapshot of a machine names, or that a machine's disk stands on, is not the job's", async () => {
		const vm = host.box.vm;
		// a snapshot keeps the old disk after the machine was moved onto another one
		await addMachine(vm, "snapper");
		await vm.createSnapshot("snapper", {
			snapshot: "s1",
			description: "",
			memory: false,
		});
		await vm.createVolume("neo-vms", "snapper-new.qcow2", 64 * MIB, "qcow2");
		await vm.defineXml(
			(await vm.dumpXml("snapper")).replace(
				"snapper-disk0.qcow2",
				"snapper-new.qcow2",
			),
			"replace",
		);
		// an overlay on a base: no definition names the base, only the overlay's header
		await vm.createVolume("neo-vms", "base.qcow2", 8 * MIB, "qcow2");
		await addMachine(vm, "layered");
		const head = qcow2Header({ backing: "base.qcow2", backingFormat: "qcow2" });
		await vm.writeVolume(
			"neo-vms",
			"layered-disk0.qcow2",
			head.length,
			Readable.from([head]),
		);
		for (const name of ["snapper-disk0.qcow2", "base.qcow2"])
			await noteVolume(JOB, "neo-vms", name);
		states[JOB] = "failed";
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await volumeNames()).toContain("snapper-disk0.qcow2");
		expect(await volumeNames()).toContain("base.qcow2");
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
			keepFirmware,
			log: () => {},
		});
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(leftovers.pending()).toEqual([]);
	});
});

// When in doubt the thing is kept, and the owner is told (log, attention list).
describe("what may be the owner's is kept and said", () => {
	const machineRow = async (
		name: string,
		extra: Partial<Omit<Leftover, "box">> = {},
	) => {
		await addMachine(host.box.vm, name);
		const found = await host.box.vm.get(name);
		note(JOB, {
			kind: "machine",
			pool: "",
			name,
			uuid: found?.id,
			stamp: await stampOf(name),
			...extra,
		});
		states[JOB] = "failed";
	};
	const existsMachine = async (name: string) =>
		(await host.box.vm.get(name)) !== null;

	test("a machine that is as the job left it, stopped, whose disk was not written since, is removed", async () => {
		await machineRow("pristine");
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await existsMachine("pristine")).toBe(false);
		expect(leftovers.attention()).toEqual([]);
	});

	test("a machine row without a UUID is dropped and the machine is not touched", async () => {
		await machineRow("no-uuid", { uuid: undefined });
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await existsMachine("no-uuid")).toBe(true);
		expect(leftovers.pending()).toEqual([]);
	});

	test("a machine without the job's picture of it is kept and shown", async () => {
		await machineRow("no-stamp", { stamp: undefined });
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await existsMachine("no-stamp")).toBe(true);
		expect(leftovers.pending()).toHaveLength(1);
		const items = leftovers.attention();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			level: "warn",
			href: "/settings/boxes",
		});
		expect(items[0]?.title).toContain("no-stamp");
		expect(items[0]?.title).toContain("box 2");
	});

	test("a machine that was changed after the failed create is kept, whatever the sweeps say afterwards", async () => {
		await machineRow("edited");
		await host.box.vm.setTitle("edited", "the owner's own machine");
		leftovers.collect(JOB);
		await leftovers.sweep();
		await leftovers.sweep();
		expect(await existsMachine("edited")).toBe(true);
		expect(await volumeNames()).toContain("edited-disk0.qcow2");
		expect(leftovers.attention()).toHaveLength(1);
		expect(logged.filter((m) => m.includes("edited"))).toHaveLength(1);
	});

	test("a machine whose disk was written after the job left it is kept, whatever the clocks say", async () => {
		// the end of the job in this server's clock is of no interest: far in the future or far back, the box's own numbers decide
		ended[JOB] = Date.now() + 10 * 86_400_000;
		await machineRow("used");
		await sleep(5);
		await host.box.vm.writeVolume(
			"neo-vms",
			"used-disk0.qcow2",
			64,
			Readable.from([Buffer.alloc(64, 1)]),
		);
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await existsMachine("used")).toBe(true);
		expect(leftovers.attention()).toHaveLength(1);
	});

	test("a machine that is as the job left it goes, whatever the clock of this server says about the end of the job", async () => {
		ended[JOB] = Date.now() - 30 * 86_400_000;
		await machineRow("untouched");
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await existsMachine("untouched")).toBe(false);
	});

	test("a machine that has been started is kept (it is running)", async () => {
		await machineRow("started");
		await host.box.vm.power("started", "start");
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await existsMachine("started")).toBe(true);
		expect(leftovers.attention()).toHaveLength(1);
	});

	// m-6: its disk would go with it, from under the other machine
	test("a machine whose disk another machine's overlay stands on is kept and shown", async () => {
		await machineRow("under");
		await addMachine(host.box.vm, "on-top");
		const head = qcow2Header({
			backing: "under-disk0.qcow2",
			backingFormat: "qcow2",
		});
		await host.box.vm.writeVolume(
			"neo-vms",
			"on-top-disk0.qcow2",
			head.length,
			Readable.from([head]),
		);
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await existsMachine("under")).toBe(true);
		expect(await volumeNames()).toContain("under-disk0.qcow2");
		const items = leftovers.attention();
		expect(items).toHaveLength(1);
		expect(JSON.stringify(items)).toContain("on-top");
	});

	test("a volume that was written after the job left it (a fresh upload under the same name) is kept, one that is as it was goes", async () => {
		// the server's idea of when the job ended plays no part, in either direction
		ended[JOB] = Date.now() + 10 * 86_400_000;
		await host.box.vm.createVolume("neo-iso", "fresh.iso", MIB, "raw");
		await noteVolume(JOB, "neo-iso", "fresh.iso");
		await sleep(5);
		await host.box.vm.writeVolume(
			"neo-iso",
			"fresh.iso",
			4,
			Readable.from(["abcd"]),
		);
		states[JOB] = "failed";
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect((await host.box.vm.volumes("neo-iso")).map((v) => v.name)).toContain(
			"fresh.iso",
		);
		expect(leftovers.attention()).toHaveLength(1);
		ended.dddddddddddd = Date.now() - 30 * 86_400_000;
		await host.box.vm.createVolume("neo-vms", "theirs.qcow2", MIB, "qcow2");
		await noteVolume("dddddddddddd", "neo-vms", "theirs.qcow2");
		states.dddddddddddd = "failed";
		leftovers.collect("dddddddddddd");
		await leftovers.sweep();
		expect(await volumeNames()).not.toContain("theirs.qcow2");
	});

	// m-j: a file system that settles its blocks later (XFS, btrfs) changes the allocation, not the time or the size
	test("a volume whose allocation alone changed after the job left it goes", async () => {
		await host.box.vm.createVolume("neo-vms", "settled.qcow2", MIB, "qcow2");
		await noteVolume(JOB, "neo-vms", "settled.qcow2");
		const volumes = host.box.vm.volumes.bind(host.box.vm);
		host.box.vm.volumes = async (...args) =>
			(await volumes(...args)).map((v) =>
				v.name === "settled.qcow2"
					? { ...v, allocationBytes: v.allocationBytes + 4096 }
					: v,
			);
		states[JOB] = "failed";
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await volumeNames()).not.toContain("settled.qcow2");
		expect(leftovers.attention()).toEqual([]);
	});

	test("a volume without the job's picture of it is kept and shown", async () => {
		await host.box.vm.createVolume("neo-vms", "blind.qcow2", MIB, "qcow2");
		note(JOB, { kind: "volume", pool: "neo-vms", name: "blind.qcow2" });
		states[JOB] = "failed";
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await volumeNames()).toContain("blind.qcow2");
		expect(leftovers.attention()).toHaveLength(1);
	});

	// m-c: nothing is known about a job that has no row, so nothing it wrote down is removed
	test("a job folder without a job row is held, a machine and a volume that look just as the job left them stay", async () => {
		await machineRow("rowless");
		delete states[JOB];
		await host.box.vm.createVolume(
			"neo-vms",
			"rowless-extra.qcow2",
			MIB,
			"qcow2",
		);
		await noteVolume(JOB, "neo-vms", "rowless-extra.qcow2");
		leftovers.collect(JOB);
		await leftovers.sweep();
		await leftovers.sweep();
		expect(await existsMachine("rowless")).toBe(true);
		expect(await volumeNames()).toContain("rowless-extra.qcow2");
		expect(leftovers.attention()).toHaveLength(2);
		expect(logged.filter((m) => m.includes("no record"))).toHaveLength(2);
	});

	test("a row that keeps failing is held after a number of passes, told once, and shown", async () => {
		await host.box.vm.createVolume("neo-vms", "stuck.qcow2", MIB, "qcow2");
		await noteVolume(JOB, "neo-vms", "stuck.qcow2");
		states[JOB] = "failed";
		host.box.vm.deleteVolume = async () => {
			throw new NeoError("INTERNAL", "the pool is busy");
		};
		leftovers.collect(JOB);
		for (let i = 0; i < 8; i++) await leftovers.sweep();
		expect(await volumeNames()).toContain("stuck.qcow2");
		const items = leftovers.attention();
		expect(items).toHaveLength(1);
		expect(items[0]?.detail).toContain("could not be removed");
		expect(logged.filter((m) => m.includes("stuck.qcow2"))).toHaveLength(2);
	});

	// m-k: a held thing on a small box is not forgotten after two weeks
	test("two weeks on, a held thing keeps its row and its notice until it is gone from the box", async () => {
		await machineRow("long-held", { stamp: undefined });
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(leftovers.attention()).toHaveLength(1);
		skew = 15 * 86_400_000;
		await leftovers.sweep();
		expect(leftovers.pending()).toHaveLength(1);
		expect(leftovers.attention()).toHaveLength(1);
		expect(await existsMachine("long-held")).toBe(true);
		// the owner deletes it: the row and the notice go
		await host.box.vm.deleteMachine("long-held", { deleteDisks: true });
		await leftovers.sweep();
		expect(leftovers.pending()).toEqual([]);
		expect(leftovers.attention()).toEqual([]);
	});

	test("two weeks on, a thing that is still not removed is held and shown, and stays", async () => {
		await host.box.vm.createVolume("neo-vms", "late.qcow2", MIB, "qcow2");
		await noteVolume(JOB, "neo-vms", "late.qcow2");
		states[JOB] = "failed";
		host.box.vm.deleteVolume = async () => {
			throw new NeoError("INTERNAL", "the pool is busy");
		};
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(leftovers.attention()).toEqual([]);
		skew = 15 * 86_400_000;
		await leftovers.sweep();
		const items = leftovers.attention();
		expect(items).toHaveLength(1);
		expect(items[0]?.detail).toContain("two weeks");
		expect(await volumeNames()).toContain("late.qcow2");
	});
});

describe("the walk over the job folders", () => {
	test("an error does not escape (a database that is closed, a folder that is gone)", async () => {
		leftovers.stop();
		const broken = new BoxLeftovers({
			db,
			clock: Date.now,
			vm: host.composite,
			jobsRoot: join(root, "does-not-exist"),
			jobs: jobs(),
			boxExists: () => true,
			keepFirmware,
			log: (m) => logged.push(m),
		});
		expect(() => broken.collectAll()).not.toThrow();
		const failing = new BoxLeftovers({
			db,
			clock: Date.now,
			vm: host.composite,
			jobsRoot: root,
			jobs: {
				...jobs(),
				activeIds: () => {
					throw new Error("database is closed");
				},
			},
			boxExists: () => true,
			keepFirmware,
			log: (m) => logged.push(m),
		});
		expect(() => failing.collectAll()).not.toThrow();
		expect(logged.some((m) => m.includes("could not be looked through"))).toBe(
			true,
		);
		// collect() itself does not throw either
		note(JOB, { kind: "volume", pool: "neo-vms", name: "x.qcow2" });
		db.$client.close();
		expect(() => failing.collect(JOB)).not.toThrow();
		db = openDb(":memory:");
	});

	test("a folder with no row that was written to a moment ago is a job that may still be working", async () => {
		await host.box.vm.createVolume("neo-vms", "busy.qcow2", MIB, "qcow2");
		await host.box.vm.createVolume("neo-vms", "dead.qcow2", MIB, "qcow2");
		note("eeeeeeeeeeee", {
			kind: "volume",
			pool: "neo-vms",
			name: "busy.qcow2",
		});
		note("ffffffffffff", {
			kind: "volume",
			pool: "neo-vms",
			name: "dead.qcow2",
		});
		// the database knows neither (it was restored); the second folder is old
		const old = new Date(Date.now() - 3_600_000);
		for (const dir of ["ffffffffffff"]) {
			utimesSync(join(root, dir, "leftovers.json"), old, old);
			utimesSync(join(root, dir), old, old);
		}
		leftovers.collectAll();
		await leftovers.sweep();
		expect(readLeftovers(join(root, "eeeeeeeeeeee"))).toHaveLength(1);
		expect(readLeftovers(join(root, "ffffffffffff"))).toEqual([]);
		expect(await volumeNames()).toContain("busy.qcow2");
	});
});

describe("the disks of a kept original (a move's first box) are never removed", () => {
	test("a volume the job noted that an original keeps is held, not removed, and a machine with such a disk too", async () => {
		await host.box.vm.createVolume("neo-vms", "orig.qcow2", 8 * MIB, "qcow2");
		await addMachine(host.box.vm, "orphan2");
		const orphan = await host.box.vm.get("orphan2");
		kept.add("neo-vms/orig.qcow2");
		kept.add("neo-vms/orphan2-disk0.qcow2");
		await noteVolume(JOB, "neo-vms", "orig.qcow2");
		note(JOB, {
			kind: "machine",
			pool: "",
			name: "orphan2",
			uuid: orphan?.id,
			stamp: await stampOf("orphan2"),
		});
		states[JOB] = "failed";
		leftovers.collect(JOB);
		await leftovers.sweep();
		expect(await volumeNames()).toContain("orig.qcow2");
		expect(await volumeNames()).toContain("orphan2-disk0.qcow2");
		expect(await host.box.vm.get("orphan2")).not.toBeNull();
		expect(leftovers.attention()).toHaveLength(2);
		// the same rows with nothing kept are removed: it was the original that saved them
		kept.clear();
		await db.$client.prepare("update box_leftover set held = null").run();
		await leftovers.sweep();
		expect(await volumeNames()).not.toContain("orig.qcow2");
	});
});
