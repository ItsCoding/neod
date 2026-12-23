import { Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { minimalSpec } from "../../../../packages/host/src/contract/vm.contract.js";
import { finished } from "../backups/test-rig.js";
import {
	liveRecovery,
	type MoveRig,
	MV,
	moveRig,
	restartedRecovery,
} from "./move-rig.js";

// Fix round 2 of milestone 3 (the Minors of the second review): the rule for who starts the owner's machine, the early undo that does not
// wait for the other box, a full database, the name check before a copy is deleted, a cancel that tells the truth, the caps on what a
// box may stream, and the name of the original after an undo. Each test names its finding.

let m: MoveRig;
afterEach(() => m.dispose());

const DISK = `${MV}-disk0.qcow2`;
const MIB = 2 ** 20;
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const panelSide = (rig: MoveRig) =>
	rig.dst === rig.local ? rig.dst : rig.box.driver;

function gate() {
	let open: () => void = () => {};
	const opened = new Promise<void>((r) => {
		open = r;
	});
	let arrived: () => void = () => {};
	const reached = new Promise<void>((r) => {
		arrived = r;
	});
	return {
		hold: async () => {
			arrived();
			await opened;
		},
		open,
		reached,
	};
}

function at(
	vm: object,
	method: string,
	hook: (args: unknown[]) => void | Promise<void>,
	opts: { nth?: number } = {},
): void {
	const target = vm as Record<string, (...a: unknown[]) => Promise<unknown>>;
	const real = target[method]?.bind(vm) as (
		...a: unknown[]
	) => Promise<unknown>;
	let seen = 0;
	target[method] = async (...args: unknown[]) => {
		if (seen++ === (opts.nth ?? 0)) await hook(args);
		return real(...args);
	};
}

const moved = async (opts: { running?: boolean } = {}) => {
	m = await moveRig(opts);
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state, view.message).toBe("succeeded");
};

/** A row that no job acts on: what a panel that was killed in the middle leaves. */
function leftRow(state: "undoing" | "moving", startAfter: boolean) {
	m.rig.machines.originals.begin({
		uuid: m.uuid,
		name: MV,
		fromBox: m.srcBox,
		toBox: m.dstBox,
		volumes: [{ pool: "neo-vms", volume: DISK, bytes: 4 * MIB }],
		bytes: 4 * MIB,
		jobId: null,
		startAfter,
		autostart: false,
		state,
	});
}

describe("m-1: only the job's own undo starts the machine again", () => {
	test("the recovery of an undo leaves the machine stopped and leaves a note on Home that says so", async () => {
		m = await moveRig();
		leftRow("undoing", true);
		let state: string | null = "stopped";
		const recovery = restartedRecovery(m, { stateOf: () => state });
		await recovery.sweep();
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
		const note = recovery
			.attention()
			.find((a) => a.id === `machine-move-off:${m.uuid}`);
		expect(note?.detail).toMatch(/ran before the move/);
		expect(note?.detail).toMatch(/stopped on box 1/);
		expect(note?.detail).toMatch(/does not start it/);
		// the owner starts it: the note goes
		state = "running";
		await recovery.sweep();
		expect(recovery.attention()).toEqual([]);
	});

	test("a job that was killed after the target started is finished by the recovery, which starts nothing and says so", async () => {
		await moved({ running: true });
		expect(await m.dst.get(MV)).toMatchObject({ state: "running" });
		// the picture of a job that died after the define: the target is defined and stopped, the row says `moving`
		await m.dst.power(MV, "forceOff");
		m.rig.machines.originals.update(m.uuid, { state: "moving" });
		const recovery = restartedRecovery(m, { stateOf: () => "stopped" });
		await recovery.sweep();
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
		expect(await m.dst.get(MV)).toMatchObject({ state: "stopped" });
		const note = recovery
			.attention()
			.find((a) => a.id === `machine-move-off:${m.uuid}`);
		expect(note?.detail).toMatch(/stopped on box 2/);
	});

	test("the job's own undo does start the machine again (the owner is watching)", async () => {
		m = await moveRig({ running: true });
		// after the retire: the target refuses the definition
		at(panelSide(m), "defineXml", () => {
			throw new NeoError("INTERNAL", "the target cannot define it");
		});
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});
});

describe("m-C: the owner's machine does not stay off without a word", () => {
	test("a database that cannot take the mark of the undo does not keep the machine down", async () => {
		m = await moveRig({ running: true });
		const originals = m.rig.machines.originals;
		const real = originals.update.bind(originals);
		originals.update = (uuid, patch) => {
			if (patch.state === "undoing")
				throw new Error("database or disk is full");
			return real(uuid, patch);
		};
		at(panelSide(m), "defineXml", () => {
			throw new NeoError("INTERNAL", "the target cannot define it");
		});
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(await m.dst.get(MV)).toBeNull();
		expect(originals.get(m.uuid)).toBeNull();
	});

	test("before the retire the machine is started at once, whatever box 2 does, and the clean-up there waits for it", async () => {
		m = await moveRig({ running: true });
		at(m.dst, "writeVolume", () => {
			m.box.setAway(true);
			throw new NeoError("UNAVAILABLE", "the box went away");
		});
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(view.message).toMatch(/never taken out of box 1/);
		m.box.setAway(false);
	});

	test("after the retire, with box 2 away, the machine stays off and the job says why (nothing is started on a guess)", async () => {
		m = await moveRig({ running: true });
		at(panelSide(m), "defineXml", () => {
			m.box.setAway(true);
			throw new NeoError("UNAVAILABLE", "the box went away");
		});
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/stays off/);
		expect(view.message).toMatch(/does not start it on a guess/);
		expect(await m.src.get(MV)).toBeNull();
		m.box.setAway(false);
		await new Promise((r) => setTimeout(r, 100));
		const recovery = liveRecovery(m);
		await recovery.sweep();
		expect(await m.src.get(MV)).toMatchObject({ state: "stopped" });
		expect(
			recovery.attention().some((a) => a.id === `machine-move-off:${m.uuid}`),
		).toBe(true);
	});
});

describe("m-A: the name of the original is free before anything of the copy is deleted", () => {
	async function squatter(): Promise<void> {
		const caps = await m.src.capabilities();
		await m.src.createVolume("neo-vms", "squat-disk0.qcow2", 8 * MIB, "qcow2");
		const spec = minimalSpec(MV, caps);
		await m.src.define({
			...spec,
			disks: spec.disks.map((d) => ({ ...d, volume: "squat-disk0.qcow2" })),
		});
	}

	test("a go back is refused with the copy untouched", async () => {
		await moved();
		await squatter();
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/another machine named mv-1/);
		expect(view.message).toMatch(/Nothing of the copy was deleted/);
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
		expect(await names(m.dst)).toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
	});

	test("an undo is refused with the copy untouched", async () => {
		await moved();
		await squatter();
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		await restartedRecovery(m).sweep();
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
		expect(await names(m.dst)).toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
	});
});

describe("m-E: a go back that cannot be cancelled does not read Cancelled", () => {
	test("after the copy is shut down a cancel is refused with the reason, and the go back finishes", async () => {
		await moved();
		const g = gate();
		at(panelSide(m), "deleteMachine", g.hold);
		const started = await m.moveBack();
		await g.reached;
		await expect(m.rig.jobs.cancel(started.jobId)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/being finished now/),
		});
		g.open();
		const view = await finished(m.rig.jobs, started.jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await m.dst.get(MV)).toBeNull();
	});
});

describe("m-F: a disk file of that name on the target is found before the machine is shut down", () => {
	test("the machine keeps running and is never asked to shut down", async () => {
		m = await moveRig({ running: true });
		const power: string[] = [];
		const realPower = m.src.power.bind(m.src);
		m.src.power = async (name, action) => {
			power.push(action);
			return realPower(name, action);
		};
		const realStart = m.rig.jobs.start.bind(m.rig.jobs);
		// somebody makes the file after the check of the move and before the job runs
		(m.rig.jobs as unknown as { start: unknown }).start = async (
			...args: unknown[]
		) => {
			await m.dst.createVolume("neo-vms", DISK, MIB, "raw");
			return (realStart as (...a: unknown[]) => Promise<unknown>)(...args);
		};
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/has a disk file named/);
		expect(view.message).toMatch(/Remove or rename that on box 2/);
		expect(power).toEqual([]);
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});
});

describe("m-G: the name the original has is used to start it again", () => {
	test("a go back starts the original under the name the box knows it by", async () => {
		await moved({ running: true });
		const row = m.rig.machines.originals.get(m.uuid);
		// the owner defined the original again by hand, under another name
		await m.src.defineXml(
			(row?.xml ?? "").replace(`<name>${MV}</name>`, "<name>mv-renamed</name>"),
			"create",
		);
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.src.get("mv-renamed")).toMatchObject({ state: "running" });
	});
});

describe("m-I: the paused machine is told what to do", () => {
	test("the refusal of the job says to resume it or shut it down", async () => {
		m = await moveRig({ running: true });
		const real = m.src.get.bind(m.src);
		let seen = 0;
		m.src.get = async (name) => {
			const out = await real(name);
			return out && seen++ > 0 ? { ...out, state: "paused" } : out;
		};
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/Resume it or shut it down yourself/);
	});
});

describe("m-B: what a box may stream is capped", () => {
	/** The copy read of box 2 (the second read of the disk: the first is the look at the header) answers with `make`. */
	function sends(
		make: (real: { bytes: number }) => {
			bytes: number;
			stream: Readable;
		},
	): void {
		let reads = 0;
		const real = m.box.driver.readVolume.bind(m.box.driver);
		m.box.driver.readVolume = async (pool, name, opts) => {
			const out = await real(pool, name, opts);
			if (reads++ === 0) return out;
			out.stream.destroy();
			return make(out);
		};
	}

	const untouched = async () => {
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await m.dst.get(MV)).toBeNull();
		expect(await names(m.dst)).toEqual([]);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	};

	test("a stream that never ends is cut at the size it said", async () => {
		m = await moveRig({ onBox2: true });
		sends((real) => ({
			bytes: real.bytes,
			stream: Readable.from(
				(async function* () {
					for (;;) yield Buffer.alloc(MIB, 1);
				})(),
			),
		}));
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/sent more bytes of a disk than it said/);
		await untouched();
	});

	test("a disk larger than its machine says it is is refused before anything is created", async () => {
		m = await moveRig({ onBox2: true });
		sends((real) => ({
			bytes: real.bytes + 4 * 2 ** 30,
			stream: Readable.from([Buffer.alloc(1)]),
		}));
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/while its machine says/);
		await untouched();
	});

	test("a stream that stops sending is stopped", async () => {
		m = await moveRig({ onBox2: true });
		m.deps.limits = { stallMs: 120 };
		sends((real) => ({
			bytes: real.bytes,
			stream: new Readable({
				read() {
					// one chunk, then nothing, and no end
				},
			}),
		}));
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/stopped sending/);
		await untouched();
	});

	test("a stream that trickles for longer than a disk of that size may take is stopped", async () => {
		m = await moveRig({ onBox2: true });
		m.deps.limits = {
			stallMs: 60_000,
			graceMs: 200,
			floorBytesPerSecond: 2 ** 40,
		};
		sends((real) => {
			let sent = 0;
			return {
				bytes: real.bytes,
				stream: new Readable({
					read() {
						setTimeout(() => {
							sent += 1;
							this.push(sent < 1000 ? Buffer.alloc(1) : null);
						}, 20);
					},
				}),
			};
		});
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/takes longer than a disk of that size may/);
		await untouched();
	});

	test("the room of the target is looked at right before a disk is created", async () => {
		m = await moveRig({ onBox2: true });
		m.deps.roomOn = async () => 1000;
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/free in the machine storage/);
		await untouched();
	});
});
