import type { HelperClient, VmDriver } from "@neo/host";
import { qcow2Header } from "@neo/host";
import type { MachineDetail, MoveDiskInput } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import {
	content,
	type DiskRig,
	diskRig,
	fileOf,
	MIB,
	pathIn,
	type Server,
	VM1,
} from "../../machines/disk-move-rig.js";

// Moving one disk of a machine: what may be moved, what the machine is on afterwards, and what is there after a cut at any point.

const VOLUME = "vm-1-disk0.qcow2";
const FOREIGN = "/mnt/ssd/vm-disk0.qcow2";
const FROM = pathIn("system", VOLUME);
const TO = pathIn("disk1", VOLUME);

let rig: DiskRig;
afterEach(() => rig?.dispose());

/** The new file of a move that did not end, on the list of old disks. */
const COPY = { machine: VM1, pool: "neo-disk1", volume: VOLUME };
/** What the machine itself writes to its disk, later than the copy was made. */
const guestWrites = (pool: "neo-vms" | "neo-disk1") => {
	rig.now.value += 1_000;
	rig.host.putVolume(pool, VOLUME, content(9));
};

let op = 0;
const request = (over: Partial<MoveDiskInput> = {}): MoveDiskInput => {
	op += 1;
	return {
		name: VM1,
		target: "vda",
		to: "disk1",
		shutDown: false,
		opId: `00000000-0000-4000-8000-${String(op).padStart(12, "0")}`,
		...over,
	};
};
async function run(over: Partial<MoveDiskInput> = {}, on: Server = rig) {
	const { jobId } = await on.moves.move(request(over));
	await on.jobs.ended(jobId);
	return on.jobs.get(jobId);
}
const state = async (name = VM1) => (await rig.host.get(name))?.state;
const files = async (pool: "neo-vms" | "neo-disk1" | "neo-disk2") =>
	(await rig.host.volumes(pool).catch(() => [])).map((v) => v.name).sort();

describe("a disk neod keeps", () => {
	test("goes to the other place whole, and the old file goes on the list of old disks", async () => {
		rig = await diskRig();
		const xml = await rig.host.dumpXml(VM1);
		const job = await run();
		expect(job?.state).toBe("succeeded");
		expect(await rig.path()).toBe(TO);
		expect(
			(await fileOf(rig.host, "neo-disk1", VOLUME)).equals(content()),
		).toBe(true);
		// nothing but the file is different in the definition
		expect((await rig.host.dumpXml(VM1)).replace(TO, FROM)).toBe(xml);
		expect(await files("neo-vms")).toEqual([VOLUME]);
		expect(rig.old).toEqual([
			{ machine: VM1, pool: "neo-vms", volume: VOLUME },
		]);
		expect(await state()).toBe("stopped");
		expect(rig.moves.notes.list()).toEqual([]);
		expect(rig.guard.asked).toEqual([
			{ bytes: expect.any(Number), pool: "neo-disk1" },
		]);
	});

	test("and back again, under a name that is free", async () => {
		rig = await diskRig();
		await run();
		expect((await run({ to: "system" }))?.state).toBe("succeeded");
		expect(await rig.path()).toBe(pathIn("system", "vm-1-disk1.qcow2"));
		expect(await files("neo-vms")).toEqual([VOLUME, "vm-1-disk1.qcow2"]);
		// it is still as large as it was for the guest
		expect((await rig.host.get(VM1))?.disks[0]?.capacityBytes).toBe(64 * MIB);
	});

	test("under another name when a machine names a file that is not there now", async () => {
		rig = await diskRig();
		const spec = { ...(await specOf(rig)), name: "vm-2" };
		await rig.host.setDiskPool("neo-disk1", true);
		await rig.host.createVolume("neo-disk1", VOLUME, MIB, "qcow2");
		await rig.host.define({
			...spec,
			disks: [
				{
					target: "vda",
					bus: "virtio",
					pool: "neo-disk1",
					volume: VOLUME,
					format: "qcow2",
				},
			],
		});
		const server = rig.again(
			front(rig, async (name, next) => {
				const found = await next();
				return name === "volumes"
					? (found as { pool: string }[]).filter((v) => v.pool !== "neo-disk1")
					: found;
			}),
		);
		const at = (await rig.host.get(VM1)) as MachineDetail;
		expect(await server.moves.freeName(at, "vda", "neo-disk1", "qcow2")).toBe(
			"vm-1-disk1.qcow2",
		);
	});

	test("a machine that runs is shut down only on the owner's word, and runs again", async () => {
		rig = await diskRig({ running: true });
		await expect(run()).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("is running"),
		});
		expect(await state()).toBe("running");
		expect((await run({ shutDown: true }))?.state).toBe("succeeded");
		expect(await state()).toBe("running");
		expect(await rig.path()).toBe(TO);
	});

	test("the machine is busy meanwhile, and the data disk is in use by it", async () => {
		rig = await diskRig();
		const { jobId } = await rig.moves.move(request());
		await expect(rig.moves.move(request())).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(
			rig.machines.power(VM1, "start", request().opId),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await rig.places.usedBy("disk1")).toEqual([VM1]);
		await rig.jobs.ended(jobId);
		expect(await rig.places.usedBy("disk1")).toEqual([]);
	});

	test("a raw disk that a guest made look like qcow2 is copied as the bytes it is", async () => {
		rig = await diskRig();
		const evil = qcow2Header({ backing: "/etc/shadow", length: 3 * MIB });
		await rig.host.createVolume(
			"neo-vms",
			"raw-1-disk0.raw",
			evil.length,
			"raw",
		);
		rig.host.putVolume("neo-vms", "raw-1-disk0.raw", evil);
		const spec = { ...(await specOf(rig)), name: "raw-1" };
		await rig.host.define({
			...spec,
			disks: [
				{
					target: "vda",
					bus: "virtio",
					pool: "neo-vms",
					volume: "raw-1-disk0.raw",
					format: "raw",
				},
			],
		});
		expect((await run({ name: "raw-1" }))?.state).toBe("succeeded");
		expect(await rig.path("raw-1")).toBe(pathIn("disk1", "raw-1-disk0.raw"));
		expect((await rig.host.diskFacts("raw-1", "vda")).format).toBe("raw");
	});
});

async function specOf(r: DiskRig) {
	const { minimalSpec } = await import(
		"../../../../../packages/host/src/contract/vm.contract.js"
	);
	return {
		...minimalSpec("x", await r.host.capabilities()),
		firmware: { kind: "bios" as const },
	};
}

describe("what is refused, before anything changes", () => {
	const refused = async (
		words: RegExp,
		over: Partial<MoveDiskInput> = {},
	): Promise<void> => {
		const xml = await rig.host.dumpXml(VM1);
		await expect(rig.moves.move(request(over))).rejects.toThrow(words);
		expect(await rig.host.dumpXml(VM1)).toBe(xml);
		expect(rig.jobs.list()).toEqual([]);
		expect(rig.machines.busyWith()).toBeNull();
		expect(await files("neo-disk1")).toEqual([]);
	};

	test("a place it is at already, and one that is not there", async () => {
		rig = await diskRig();
		await refused(/on System disk already/, { to: "system" });
		rig.disks.disk1.state = "missing";
		await refused(/Films is not connected/);
	});

	test("no room", async () => {
		rig = await diskRig();
		rig.guard.full = true;
		await refused(/Not enough room/);
	});

	test("a machine with snapshots or a saved state", async () => {
		rig = await diskRig();
		rig.host.setSavedState(VM1, true);
		await refused(/saved state/);
		rig.host.setSavedState(VM1, false);
		await rig.host.createSnapshot(VM1, {
			snapshot: "before",
			description: "",
			memory: false,
		});
		await refused(/Snapshots tab/);
	});

	test("a disk that leans on another file", async () => {
		rig = await diskRig();
		rig.host.putVolume(
			"neo-vms",
			VOLUME,
			qcow2Header({ backing: "/etc/shadow", length: MIB }),
		);
		await refused(/needs a backing file/);
	});

	test("a file two machines name", async () => {
		rig = await diskRig();
		await rig.addMachine("vm-2");
		rig.host.setDiskPath(VM1, "vda", FOREIGN);
		rig.host.setDiskPath("vm-2", "vda", FOREIGN);
		await refused(/vm-2 uses the file/);
	});

	test("a disk and a machine that are not there", async () => {
		rig = await diskRig();
		await refused(/./, { target: "vdb" });
		await refused(/does not exist/, { name: "vm-9" });
	});

	test("a disk whose definition says more of its file than where it is, which a move would lose", async () => {
		rig = await diskRig();
		const server = rig.again(
			front(rig, async (name, next) =>
				name === "diskFacts"
					? { ...((await next()) as object), sourceParts: ["encryption"] }
					: next(),
			),
		);
		await expect(server.moves.move(request())).rejects.toThrow(/encryption/);
		expect(rig.jobs.list()).toEqual([]);
	});

	test("a machine whose original is kept on another box", async () => {
		rig = await diskRig();
		rig.machines.originals.begin({
			uuid: rig.uuid,
			name: VM1,
			fromBox: "box-2" as never,
			toBox: "local",
			volumes: [],
			bytes: 0,
			jobId: "abcdefghij12",
			startAfter: false,
			autostart: false,
		});
		await refused(/original is still kept/);
	});
});

describe("a disk in a folder neod does not keep", () => {
	const foreign = async (opts: { running?: boolean } = {}) => {
		rig = await diskRig(opts);
		rig.host.setDiskPath(VM1, "vda", FOREIGN, content(3));
	};

	test("is brought in; the old file is not touched and not listed, and the end says where it lies", async () => {
		await foreign({ running: true });
		const job = await run({ shutDown: true });
		expect(job?.state).toBe("succeeded");
		expect(job?.message).toContain("still lies where it was");
		// what the Assistant and tokens read of a job names no path outside neod's folders; the owner's page has it from the result
		expect(job?.message).not.toContain("/mnt");
		const log = rig.jobs.logLines(job?.id ?? "", 0, 200, true);
		expect(JSON.stringify(log)).not.toContain("/mnt");
		expect(job?.result).toMatchObject({ oldFile: FOREIGN });
		expect(await rig.path()).toBe(TO);
		expect(
			(await fileOf(rig.host, "neo-disk1", VOLUME)).equals(content(3)),
		).toBe(true);
		expect(rig.host.hostFiles.get(FOREIGN)?.equals(content(3))).toBe(true);
		expect(rig.old).toEqual([]);
		expect(await state()).toBe("running");
	});

	test("comes to the system disk too, and no path is ever sent to the helper", async () => {
		await foreign();
		expect((await run({ to: "system" }))?.state).toBe("succeeded");
		expect(await rig.path()).toBe(FROM);
		const sent = rig.calls.filter((c) => c.op.startsWith("machine.disk"));
		expect(sent.map((c) => c.op)).toEqual([
			"machine.disk.look",
			"machine.disk.look",
			"machine.disk.fetch",
			// its stamp once more, right before the switch
			"machine.disk.look",
		]);
		expect(JSON.stringify(sent)).not.toContain("/mnt");
	});

	test("one whose header names another file is refused before the machine is shut down", async () => {
		await foreign({ running: true });
		rig.host.setDiskPath(
			VM1,
			"vda",
			FOREIGN,
			qcow2Header({ backing: "/etc/shadow", length: MIB }),
		);
		await expect(run({ shutDown: true })).rejects.toThrow(
			/needs a backing file/,
		);
		expect(await state()).toBe("running");
	});

	test("the copy is judged again: a header that was good at the look and is not in the copy", async () => {
		await foreign();
		const good = rig.host.hostFiles.get(FOREIGN) as Buffer;
		const bad = qcow2Header({ dataFile: "/etc/shadow", length: MIB });
		const helper = front(rig, (name, next) => {
			if (name === "machine.disk.fetch") rig.host.hostFiles.set(FOREIGN, bad);
			return next();
		}).helper;
		const server = rig.again({ helper });
		await server.machines.refresh();
		const job = await run({}, server);
		expect(job?.state).toBe("failed");
		expect(await rig.path()).toBe(FOREIGN);
		expect(await files("neo-disk1")).toEqual([]);
		expect(good.length).toBeGreaterThan(0);
	});
});

/** The host and the helper with `on` in front of every call; it decides whether and when the call is made. */
function front(
	r: DiskRig,
	on: (name: string, next: () => Promise<unknown>) => Promise<unknown>,
): { vm: VmDriver; helper: HelperClient } {
	const vm = new Proxy(r.host, {
		get(target, key) {
			const value = Reflect.get(target, key);
			// a watch answers at once and is no call of the host
			if (typeof value !== "function" || key === "watch") return value;
			return (...args: unknown[]) =>
				on(String(key), async () => value.apply(target, args));
		},
	}) as unknown as VmDriver;
	const plain = r.moves.deps.helper as HelperClient;
	const helper = {
		available: async () => true,
		call: (op: string, args: unknown, opts?: unknown) =>
			on(op, () =>
				(plain.call as (...a: unknown[]) => Promise<unknown>)(op, args, opts),
			),
	} as unknown as HelperClient;
	return { vm, helper };
}

describe("a move that fails leaves the machine as it was", () => {
	/** Fails the nth call of this name, once. */
	const failing = (name: string, nth = 1, after = false) => {
		let seen = 0;
		return front(rig, async (called, next) => {
			if (called === name) {
				seen += 1;
				if (seen === nth) {
					if (after) await next();
					throw new Error("the disk is full");
				}
			}
			return next();
		});
	};

	test.each([
		["the new file cannot be made", "createVolume", 1],
		["the copy breaks off", "writeVolume", 1],
		["the disk does not confirm the write", "flushPool", 1],
	])("%s", async (_what, name, nth) => {
		rig = await diskRig({ running: true });
		const xml = await rig.host.dumpXml(VM1);
		const server = rig.again(failing(name as string, nth as number));
		await server.machines.refresh();
		const job = await run({ shutDown: true }, server);
		expect(job?.state).toBe("failed");
		expect(await rig.host.dumpXml(VM1)).toBe(xml);
		expect(await state()).toBe("running");
		expect(await files("neo-disk1")).toEqual([]);
		expect(rig.old).toEqual([]);
		expect(server.moves.notes.list()).toEqual([]);
	});

	test("a definition that is refused leaves the machine on its old disk, and the copy is kept and shown", async () => {
		rig = await diskRig({ running: true });
		const xml = await rig.host.dumpXml(VM1);
		const server = rig.again(failing("defineXml"));
		await server.machines.refresh();
		expect((await run({ shutDown: true }, server))?.state).toBe("failed");
		expect(await rig.host.dumpXml(VM1)).toBe(xml);
		expect(await state()).toBe("running");
		expect(await files("neo-disk1")).toEqual([VOLUME]);
		expect(rig.old).toEqual([COPY]);
		expect(server.moves.notes.list()).toEqual([]);
	});

	test("the old file is the owner's to remove before the machine lets go of it", async () => {
		rig = await diskRig();
		await run();
		expect(rig.owned).toEqual([{ volume: `neo-vms/${VOLUME}`, named: FROM }]);
	});

	test("without a list of old disks the end says where the old file is", async () => {
		rig = await diskRig();
		rig.lists.on = false;
		const job = await run();
		expect(job?.state).toBe("succeeded");
		expect(job?.message).toContain(FROM);
		expect(job?.message).not.toContain("on the list");
	});

	test("a copy that is not the same is not used", async () => {
		rig = await diskRig();
		const server = rig.again(
			front(rig, async (name, next) => {
				if (name === "flushPool") {
					const data = await fileOf(rig.host, "neo-disk1", VOLUME);
					data[3 * MIB] = 255;
					rig.host.putVolume("neo-disk1", VOLUME, data);
				}
				return next();
			}),
		);
		await server.machines.refresh();
		const job = await run({}, server);
		expect(job).toMatchObject({
			state: "failed",
			message: expect.stringContaining("checksum"),
		});
		expect(await rig.path()).toBe(FROM);
		expect(await files("neo-disk1")).toEqual([]);
	});

	test("a machine that does not start on its new disk goes back to the old one and runs again", async () => {
		rig = await diskRig({ running: true });
		const xml = await rig.host.dumpXml(VM1);
		let tries = 0;
		const server = rig.again(
			front(rig, async (name, next) => {
				if (name === "power" && (await rig.path()) === TO) {
					tries += 1;
					throw new Error("Permission denied");
				}
				return next();
			}),
		);
		await server.machines.refresh();
		const job = await run({ shutDown: true }, server);
		expect(job).toMatchObject({
			state: "failed",
			message: expect.stringContaining("did not start on its new disk"),
		});
		expect(tries).toBe(1);
		expect(await rig.host.dumpXml(VM1)).toBe(xml);
		expect(await state()).toBe("running");
		expect(await files("neo-disk1")).toEqual([VOLUME]);
		expect(rig.old).toEqual([COPY]);
	});

	test("one that wrote to its new disk before its start failed stays there, and the end says so", async () => {
		rig = await diskRig({ running: true });
		const server = rig.again(
			front(rig, async (name, next) => {
				if (name === "power" && (await rig.path()) === TO) {
					guestWrites("neo-disk1");
					throw new Error("it stopped again");
				}
				return next();
			}),
		);
		await server.machines.refresh();
		const job = await run({ shutDown: true }, server);
		expect(job).toMatchObject({
			state: "succeeded",
			message: expect.stringContaining("did not start (it stopped again)"),
		});
		expect(await rig.path()).toBe(TO);
		expect(
			(await fileOf(rig.host, "neo-disk1", VOLUME)).equals(content(9)),
		).toBe(true);
		expect(rig.old).toEqual([
			{ machine: VM1, pool: "neo-vms", volume: VOLUME },
		]);
	});

	test("one whose new data disk went away right after the switch is moved, and starts when the disk is back", async () => {
		rig = await diskRig({ running: true });
		const server = rig.again(
			front(rig, async (name, next) => {
				const done = await next();
				if (name === "defineXml") {
					rig.disks.disk1.state = "missing";
					await rig.host.setDiskPool("neo-disk1", false);
				}
				return done;
			}),
		);
		await server.machines.refresh();
		const job = await run({ shutDown: true }, server);
		expect(job).toMatchObject({
			state: "succeeded",
			message: expect.stringContaining("is not started yet"),
		});
		expect(await rig.path()).toBe(TO);
		expect(await state()).toBe("stopped");
		await server.moves.recover();
		expect(await state()).toBe("stopped");
		expect(server.moves.notes.list()).toHaveLength(1);
		rig.disks.disk1.state = "ready";
		rig.old.length = 0;
		await server.moves.recover();
		expect(await state()).toBe("running");
		expect(server.moves.notes.list()).toEqual([]);
		// told once: a file the owner removed in the meantime does not come back on the list
		expect(rig.old).toEqual([]);
	});

	for (const foreign of [false, true])
		test(`one that is started between the last look and the switch stays on the file it runs on${foreign ? ", outside neod's folders" : ""}`, async () => {
			rig = await diskRig();
			if (foreign) rig.host.setDiskPath(VM1, "vda", FOREIGN, content());
			let started = false;
			const server = rig.again(
				front(rig, async (name, next) => {
					if (name === "defineXml" && !started) {
						started = true;
						await rig.host.power(VM1, "start");
					}
					return next();
				}),
			);
			await server.machines.refresh();
			const job = await run({}, server);
			expect(job).toMatchObject({
				state: "failed",
				message: expect.stringContaining("was started while"),
			});
			expect(await rig.path()).toBe(foreign ? FOREIGN : FROM);
			expect(await state()).toBe("running");
			expect(rig.old).toEqual([COPY]);
		});

	test("a file outside neod's folders that changes while the copy is read back is not switched away from", async () => {
		rig = await diskRig();
		rig.host.setDiskPath(VM1, "vda", FOREIGN, content(3));
		const server = rig.again(
			front(rig, async (name, next) => {
				// the machine ran for a moment and is off again
				if (name === "readVolume") rig.host.hostFiles.set(FOREIGN, content(4));
				return next();
			}),
		);
		await server.machines.refresh();
		const job = await run({}, server);
		expect(job).toMatchObject({
			state: "failed",
			message: expect.stringContaining("written to while it was copied"),
		});
		expect(await rig.path()).toBe(FOREIGN);
		expect(rig.host.hostFiles.get(FOREIGN)?.equals(content(4))).toBe(true);
		expect(await files("neo-disk1")).toEqual([]);
		expect(rig.old).toEqual([]);
	});

	test("a machine that somebody started while it was copied keeps its old disk", async () => {
		rig = await diskRig();
		const server = rig.again(
			front(rig, async (name, next) => {
				if (name === "flushPool") await rig.host.power(VM1, "start");
				return next();
			}),
		);
		await server.machines.refresh();
		expect((await run({}, server))?.state).toBe("failed");
		expect(await rig.path()).toBe(FROM);
		expect(await state()).toBe("running");
		expect(await files("neo-disk1")).toEqual([]);
	});

	test("a cancel during the copy undoes it and starts the machine again", async () => {
		rig = await diskRig({ running: true });
		let jobId = "";
		const server: Server = rig.again(
			front(rig, async (name, next) => {
				if (name === "writeVolume") void server.jobs.cancel(jobId);
				return next();
			}),
		);
		await server.machines.refresh();
		({ jobId } = await server.moves.move(request({ shutDown: true })));
		await server.jobs.ended(jobId);
		expect(server.jobs.get(jobId)?.state).toBe("cancelled");
		expect(await rig.path()).toBe(FROM);
		expect(await state()).toBe("running");
		expect(await files("neo-disk1")).toEqual([]);
	});

	test("a file of the new name that turns up meanwhile is somebody else's and stays", async () => {
		rig = await diskRig();
		const theirs = Buffer.from("theirs");
		const server = rig.again(
			front(rig, async (name, next) => {
				if (name === "createVolume")
					rig.host.putVolume("neo-disk1", VOLUME, theirs);
				return next();
			}),
		);
		await server.machines.refresh();
		expect((await run({}, server))?.state).toBe("failed");
		expect((await fileOf(rig.host, "neo-disk1", VOLUME)).equals(theirs)).toBe(
			true,
		);
	});
});

describe("a cut at any point", () => {
	/**
	 * Runs a move whose host stops answering for good at call `at`: before the call is made, or after it was made and before its answer.
	 * Returns false when the move had fewer calls. The old server never does anything again, like a process that is gone.
	 */
	async function cut(
		at: number,
		when: "before" | "after",
		foreign: boolean,
	): Promise<boolean> {
		let calls = 0;
		let dead = false;
		let armed = false;
		const gone = new Promise<never>(() => {});
		let reached: () => void = () => {};
		const stopped = new Promise<"cut">((r) => {
			reached = () => r("cut");
		});
		const server = rig.again(
			front(rig, async (_name, next) => {
				if (!armed) return next();
				if (dead) return gone;
				calls += 1;
				if (calls === at) {
					dead = true;
					if (when === "after") await next().catch(() => undefined);
					reached();
					return gone;
				}
				return next();
			}),
		);
		await server.machines.refresh();
		const { jobId } = await server.moves.move(request({ shutDown: true }));
		armed = true;
		const how = await Promise.race([
			stopped,
			server.jobs.ended(jobId).then(() => "ended" as const),
		]);
		dead = true;
		if (how === "ended") {
			expect(server.jobs.get(jobId)?.state).toBe("succeeded");
			return false;
		}
		expect(foreign || rig.old.length <= 1).toBe(true);
		return true;
	}

	for (const foreign of [false, true])
		for (const when of ["before", "after"] as const)
			test(`${when} each call of the host, ${foreign ? "for a disk outside neod's folders" : "between two places"}`, async () => {
				let at = 1;
				let moved = 0;
				let undone = 0;
				let listed = 0;
				for (; ; at++) {
					rig = await diskRig({ running: true });
					if (foreign) rig.host.setDiskPath(VM1, "vda", FOREIGN, content());
					const source = foreign ? FOREIGN : FROM;
					if (!(await cut(at, when, foreign))) {
						rig.dispose();
						break;
					}
					const label = `cut ${when} call ${at}`;
					// a new process over the same database and the same host
					const next = rig.again();
					await next.jobs.startup();
					await next.machines.refresh();
					await next.moves.recover();
					// a machine that was asked to shut down right before the cut may still have been on its way
					rig.now.value += 5 * 60_000;
					await next.moves.recover();

					const path = await rig.path();
					expect([source, TO], label).toContain(path);
					if (path === TO) {
						moved += 1;
						expect(
							(await fileOf(rig.host, "neo-disk1", VOLUME)).equals(content()),
							label,
						).toBe(true);
						expect(rig.old, label).toEqual(
							foreign
								? []
								: [{ machine: VM1, pool: "neo-vms", volume: VOLUME }],
						);
					} else {
						undone += 1;
						// the copy is gone, or the machine was about to get it: then it is kept, and the owner sees it
						const kept = await files("neo-disk1");
						listed += kept.length;
						expect(rig.old, label).toEqual(kept.length > 0 ? [COPY] : []);
					}
					// the old file is whole in every case, and the machine runs as before
					expect(
						(foreign
							? (rig.host.hostFiles.get(FOREIGN) as Buffer)
							: await fileOf(rig.host, "neo-vms", VOLUME)
						).equals(content()),
						label,
					).toBe(true);
					expect(await state(), label).toBe("running");
					expect(next.moves.notes.list(), label).toEqual([]);
					expect(next.machines.busyWith(), label).toBeNull();
					rig.dispose();
				}
				expect(at).toBeGreaterThan(15);
				expect(moved).toBeGreaterThan(0);
				expect(undone).toBeGreaterThan(5);
				expect(listed).toBeGreaterThan(0);
				expect(listed).toBeLessThan(4);
			}, 120_000);

	/** A move whose server is gone right after the machine started on its new disk, before anything more was written down. */
	const cutAfterStart = async () => {
		rig = await diskRig({ running: true });
		const gone = new Promise<never>(() => {});
		let dead = false;
		let reached: () => void = () => {};
		const stopped = new Promise<void>((r) => {
			reached = r;
		});
		const server = rig.again(
			front(rig, async (name, next) => {
				if (dead) return gone;
				const done = await next();
				if (name !== "power" || (await rig.path()) !== TO) return done;
				dead = true;
				reached();
				return gone;
			}),
		);
		await server.machines.refresh();
		await server.moves.move(request({ shutDown: true }));
		await stopped;
		guestWrites("neo-disk1");
	};
	const wrote = async () =>
		(await fileOf(rig.host, "neo-disk1", VOLUME)).equals(content(9));

	test("what the machine wrote to its new disk before the cut is kept, also when it does not start any more", async () => {
		await cutAfterStart();
		rig.host.goesOff(VM1, "crashed");
		const next = rig.again(
			front(rig, async (name, go) => {
				if (name === "power") throw new Error("no memory");
				return go();
			}),
		);
		await next.jobs.startup();
		await next.machines.refresh();
		await next.moves.recover();
		expect(await rig.path()).toBe(TO);
		expect(await wrote()).toBe(true);
		expect(rig.old).toEqual([
			{ machine: VM1, pool: "neo-vms", volume: VOLUME },
		]);
		expect(next.moves.notes.list()).toEqual([]);
	});

	test("a machine that ran again before the cut and was turned off by its owner stays off", async () => {
		rig = await diskRig({ running: true });
		const gone = new Promise<never>(() => {});
		let dead = false;
		let reached: () => void = () => {};
		const stopped = new Promise<void>((r) => {
			reached = r;
		});
		let started = false;
		const server = rig.again(
			front(rig, async (name, next) => {
				// the first thing after the start that looks at the host again
				if (dead) return gone;
				const done = await next();
				if (name === "power" && (await rig.path()) === TO) started = true;
				return done;
			}),
		);
		server.moves.deps.recordOldDisks = async () => {
			expect(started).toBe(true);
			dead = true;
			reached();
			return gone;
		};
		await server.machines.refresh();
		await server.moves.move(request({ shutDown: true }));
		await stopped;
		await rig.host.power(VM1, "forceOff");
		const next = rig.again();
		await next.jobs.startup();
		await next.machines.refresh();
		await next.moves.recover();
		expect(await state()).toBe("stopped");
		expect(await rig.path()).toBe(TO);
		expect(next.moves.notes.list()).toEqual([]);
	});

	/** The job's own start failed; while it goes back somebody starts the machine on the new file, and the server is gone. */
	const cutGoingBack = async () => {
		rig = await diskRig({ running: true });
		const gone = new Promise<never>(() => {});
		let dead = false;
		let tried = false;
		let reached: () => void = () => {};
		const stopped = new Promise<void>((r) => {
			reached = r;
		});
		const server = rig.again(
			front(rig, async (name, next) => {
				if (dead) return gone;
				if (name === "power" && (await rig.path()) === TO) {
					tried = true;
					throw new Error("no memory");
				}
				if (name !== "defineXml" || !tried) return next();
				await rig.host.power(VM1, "start");
				await next();
				dead = true;
				reached();
				return gone;
			}),
		);
		await server.machines.refresh();
		await server.moves.move(request({ shutDown: true }));
		await stopped;
		guestWrites("neo-disk1");
		expect(await rig.path()).toBe(FROM);
	};
	const recovered = async () => {
		const next = rig.again();
		await next.jobs.startup();
		await next.machines.refresh();
		await next.moves.recover();
		return next;
	};

	test("a machine that runs on the new file while its definition names the old one gets the new one", async () => {
		await cutGoingBack();
		const next = await recovered();
		expect(await rig.path()).toBe(TO);
		expect(await state()).toBe("running");
		expect(rig.old).toEqual([
			{ machine: VM1, pool: "neo-vms", volume: VOLUME },
		]);
		expect(next.moves.notes.list()).toEqual([]);
	});

	test("one that ran on the new file and is off, with the old one in its definition, is not started", async () => {
		await cutGoingBack();
		await rig.host.power(VM1, "forceOff");
		const next = await recovered();
		expect(await state()).toBe("stopped");
		expect(await wrote()).toBe(true);
		expect(rig.old).toEqual([COPY]);
		expect(next.moves.notes.list()).toEqual([]);
		const log = rig.log.join("\n");
		expect(log).toContain("written to after the switch");
		expect(log).not.toContain("as it was");
		await next.moves.recover();
		expect(await state()).toBe("stopped");
	});

	test("while the new file cannot be looked at, nothing is started on the old one", async () => {
		await cutGoingBack();
		await rig.host.power(VM1, "forceOff");
		await rig.host.setDiskPool("neo-disk1", false);
		const next = await recovered();
		expect(await state()).toBe("stopped");
		expect(next.moves.notes.list()).toHaveLength(1);
	});

	test("a machine that was removed from libvirt meanwhile: both files stay and are shown", async () => {
		await cutAfterStart();
		await rig.host.power(VM1, "forceOff");
		await rig.host.deleteMachine(VM1, { deleteDisks: false } as never);
		const next = rig.again();
		await next.jobs.startup();
		await next.machines.refresh();
		await next.moves.recover();
		expect(await wrote()).toBe(true);
		expect(rig.old).toEqual([
			COPY,
			{ machine: VM1, pool: "neo-vms", volume: VOLUME },
		]);
		expect(next.moves.notes.list()).toEqual([]);
	});

	test("a machine that has another name now is found by its UUID", async () => {
		await cutAfterStart();
		await rig.host.power(VM1, "forceOff");
		const xml = await rig.host.dumpXml(VM1);
		await rig.host.deleteMachine(VM1, { deleteDisks: false } as never);
		await rig.host.defineXml(
			xml.replace(`<name>${VM1}</name>`, "<name>vm-9</name>"),
			"create",
		);
		const next = rig.again();
		await next.jobs.startup();
		await next.machines.refresh();
		await next.moves.recover();
		expect(await rig.path("vm-9")).toBe(TO);
		expect(await wrote()).toBe(true);
		expect(await state("vm-9")).toBe("running");
		expect(rig.old).toEqual([
			{ machine: "vm-9", pool: "neo-vms", volume: VOLUME },
		]);
	});

	test("a data disk that is away at the next start: the machine runs at once, the unfinished copy goes when the disk is back", async () => {
		rig = await diskRig({ running: true });
		const gone = new Promise<never>(() => {});
		let reached: () => void = () => {};
		const stopped = new Promise<void>((r) => {
			reached = r;
		});
		let dead = false;
		const server = rig.again(
			front(rig, async (name, next) => {
				if (dead) return gone;
				if (name !== "flushPool") return next();
				dead = true;
				reached();
				return gone;
			}),
		);
		await server.machines.refresh();
		await server.moves.move(request({ shutDown: true }));
		await stopped;
		await rig.host.setDiskPool("neo-disk1", false);
		const next = rig.again();
		await next.jobs.startup();
		await next.machines.refresh();
		await next.moves.recover();
		expect(await state()).toBe("running");
		expect(next.moves.notes.list()).toHaveLength(1);
		await expect(
			next.moves.move(request({ to: "disk2", shutDown: true })),
		).rejects.toThrow(/still being settled/);
		await rig.host.setDiskPool("neo-disk1", true);
		expect(await files("neo-disk1")).toEqual([VOLUME]);
		await next.moves.recover();
		expect(await files("neo-disk1")).toEqual([]);
		expect(next.moves.notes.list()).toEqual([]);
	});
});
