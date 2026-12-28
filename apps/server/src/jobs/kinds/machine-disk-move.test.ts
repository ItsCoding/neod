import type { HelperClient, VmDriver } from "@neo/host";
import { qcow2Header } from "@neo/host";
import type { MoveDiskInput } from "@neo/shared";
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
		expect(job?.message).toContain(FOREIGN);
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
		["the definition is refused", "defineXml", 1],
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
						expect(await files("neo-disk1"), label).toEqual([]);
						expect(rig.old, label).toEqual([]);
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
			}, 120_000);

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
