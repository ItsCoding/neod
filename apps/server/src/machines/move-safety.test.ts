import { Readable } from "node:stream";
import { qcow2Header } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { finished } from "../backups/test-rig.js";
import {
	liveRecovery,
	type MoveRig,
	MV,
	moveRig,
	restartedRecovery,
} from "./move-rig.js";
import { startOriginalDelete } from "./move-start.js";

// The fixes of the review of milestone 3 (round 1): one actor per move, a copy is found by its UUID, the row is on disk before anything
// depends on it, the original is never the thing that is deleted when the copy is gone, a box that is not this one is not trusted, and no
// stream stays open. Each test names the finding it covers.

let m: MoveRig;
afterEach(() => m.dispose());

const DISK = `${MV}-disk0.qcow2`;
const MIB = 2 ** 20;
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
/** The target's driver on the panel's side of the connection: a call that hangs there is the panel's, not a lock of the box. */
const panelSide = (rig: MoveRig) =>
	rig.dst === rig.local ? rig.dst : rig.box.driver;
const settle = () => new Promise((r) => setTimeout(r, 40));
const activeJobId = () => m.rig.jobs.list({ active: true })[0]?.id as string;

/** A call that waits at a gate: the job is held there until the test opens it. */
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

/** Wraps a method so that it answers from `answer` from the call number `from` on (the earlier calls are the checks, which are honest). */
function lieFrom<T>(
	vm: object,
	method: string,
	from: number,
	answer: (real: T) => T | Promise<T>,
): void {
	const target = vm as Record<string, (...a: unknown[]) => Promise<unknown>>;
	const real = target[method]?.bind(vm) as (
		...a: unknown[]
	) => Promise<unknown>;
	let seen = 0;
	target[method] = async (...args: unknown[]) => {
		const out = (await real(...args)) as T;
		return seen++ >= from ? await answer(out) : out;
	};
}

const moved = async (opts: { running?: boolean; onBox2?: boolean } = {}) => {
	m = await moveRig(opts);
	const view = await finished(m.rig.jobs, (await m.move()).jobId);
	expect(view.state, view.message).toBe("succeeded");
};

/** Gives the copy another name (the owner renamed it): the same machine, the same UUID, the same disks. */
async function renameCopy(to: string): Promise<void> {
	const xml = await m.dst.dumpXml(MV);
	await m.dst.deleteMachine(MV, { deleteDisks: false });
	await m.dst.defineXml(
		xml.replace(`<name>${MV}</name>`, `<name>${to}</name>`),
		"create",
	);
	expect(await m.dst.get(to)).toMatchObject({ id: m.uuid });
	// a rename through the panel reaches the composite driver's list of the box; this one was done behind its back
	await m.composite.list();
}

describe("I-1: one actor per move", () => {
	test("a recovery that runs while the job is between the retire and the define does not undo the move", async () => {
		m = await moveRig();
		const g = gate();
		at(panelSide(m), "defineXml", g.hold);
		const started = await m.move();
		await g.reached;
		await settle();
		// the original is retired, the copy is not defined yet: exactly the picture in which a recovery would put the original back
		expect(await m.src.get(MV)).toBeNull();
		const row = m.rig.machines.originals.get(m.uuid);
		expect(row).toMatchObject({ state: "moving" });
		const recovery = liveRecovery(m);
		expect(await recovery.recover(row as never)).toBe("busy");
		await recovery.sweep();
		expect(await m.src.get(MV)).toBeNull();
		expect(await names(m.dst)).toContain(DISK);
		g.open();
		const view = await finished(m.rig.jobs, started.jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.src.get(MV)).toBeNull();
		expect(await m.dst.get(MV)).toMatchObject({ id: m.uuid });
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
	});

	test("a cancelled job that is still undoing is not taken over by a recovery (the row of the job is final, the work is not)", async () => {
		m = await moveRig();
		const g = gate();
		at(panelSide(m), "writeVolume", async () => {
			await m.rig.jobs.cancel(activeJobId());
			await g.hold();
		});
		const started = await m.move();
		await g.reached;
		await settle();
		// the job is "cancelled" for the list, and still runs
		expect(m.rig.jobs.list({ active: true })).toEqual([]);
		const recovery = liveRecovery(m);
		await recovery.sweep();
		await recovery.sweep();
		// nothing was undone behind the job's back: the copy's volume and the row are there
		expect(await names(m.dst)).toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		g.open();
		await finished(m.rig.jobs, started.jobId);
		expect(m.rig.jobs.get(started.jobId)?.state).toBe("cancelled");
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await m.dst.get(MV)).toBeNull();
		expect(await names(m.dst)).not.toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});

	test("a cancel after the point of no return is refused with the reason, and the job finishes the move", async () => {
		m = await moveRig();
		const g = gate();
		at(panelSide(m), "defineXml", g.hold);
		const started = await m.move();
		await g.reached;
		await expect(m.rig.jobs.cancel(started.jobId)).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/point where it can be taken back/),
		});
		g.open();
		const view = await finished(m.rig.jobs, started.jobId);
		expect(view.state, view.message).toBe("succeeded");
	});

	test("a backup that runs for the move is cancelled with it", async () => {
		m = await moveRig({ running: true });
		const g = gate();
		const real = m.deps.backup;
		m.deps.backup = async (name) => {
			const out = await real(name);
			await g.hold();
			return out;
		};
		const cancelled: string[] = [];
		const cancelJob = m.deps.cancelJob;
		m.deps.cancelJob = async (id) => {
			cancelled.push(id);
			await cancelJob?.(id);
		};
		const started = await m.move({ backup: true });
		await g.reached;
		await m.rig.jobs.cancel(started.jobId);
		g.open();
		await finished(m.rig.jobs, started.jobId);
		expect(cancelled.length).toBe(1);
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(await m.dst.get(MV)).toBeNull();
	});

	test("a claim is let go when the job has ended, so the recovery can act on what is left", async () => {
		m = await moveRig();
		at(m.dst, "writeVolume", () => {
			throw new NeoError("INTERNAL", "boom");
		});
		const started = await m.move();
		await finished(m.rig.jobs, started.jobId);
		expect(m.rig.machines.originals.isActing(m.uuid)).toBe(false);
	});
});

describe("I-2: the copy is found by its UUID, not by its name", () => {
	test("going back after the copy was renamed deletes the copy and does not define the machine on both boxes", async () => {
		await moved();
		await renameCopy("mv-renamed");
		const view = await finished(m.rig.jobs, (await m.moveBack()).jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await m.dst.get("mv-renamed")).toBeNull();
		expect(await m.dst.get(MV)).toBeNull();
		expect(await names(m.dst)).toEqual([]);
	});

	test("a copy that was renamed and runs is the machine that runs: the undo of a move does not define the original next to it", async () => {
		await moved();
		await renameCopy("mv-renamed");
		await m.dst.power("mv-renamed", "start");
		m.rig.machines.originals.update(m.uuid, { state: "undoing" });
		await restartedRecovery(m).sweep();
		expect(await m.src.get(MV)).toBeNull();
		expect(await m.dst.get("mv-renamed")).toMatchObject({ state: "running" });
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
	});
});

describe("I-3: the row is on disk, and a row that looks empty deletes nothing", () => {
	test("the row says `moving` and holds the definition, written under a full sync, when the original is retired", async () => {
		m = await moveRig();
		const client = m.rig.db.$client;
		const events: string[] = [];
		const real = client.pragma.bind(client);
		vi.spyOn(client, "pragma").mockImplementation(((
			text: string,
			opts?: unknown,
		) => {
			events.push(text);
			return real(text, opts as never);
		}) as never);
		let atRetire: { events: string[]; row: unknown } | null = null;
		at(m.src, "retire", () => {
			atRetire = {
				events: [...events],
				row: m.rig.machines.originals.get(m.uuid),
			};
		});
		await finished(m.rig.jobs, (await m.move()).jobId);
		const seen = atRetire as unknown as { events: string[]; row: never };
		expect(seen.row).toMatchObject({ state: "moving" });
		expect((seen.row as { xml: string }).xml).toContain("<domain");
		// begin, the volume that is created, the volume list, the definition + `moving`: each written with a full sync and the setting put back
		const full = seen.events.filter((e) => e === "synchronous = FULL");
		expect(full.length).toBeGreaterThanOrEqual(4);
		expect(seen.events.at(-1)).toBe("synchronous = 1");
	});

	test("a row that lost its definition (a power cut took the write back) does not remove the copy or the row: the owner is told where the disks are", async () => {
		m = await moveRig();
		const g = gate();
		at(panelSide(m), "defineXml", g.hold);
		await m.move();
		await g.reached;
		// the retire happened; the database comes back with the row as it was before the definition was written
		m.rig.machines.originals.update(m.uuid, { xml: "", state: "copying" });
		const recovery = restartedRecovery(m);
		await recovery.sweep();
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		expect(await names(m.dst)).toContain(DISK);
		expect(await names(m.src)).toContain(DISK);
		expect(await m.src.get(MV)).toBeNull();
		const attention = recovery.attention();
		expect(attention).toHaveLength(1);
		expect(attention[0]?.detail).toMatch(/definition of mv-1 was not kept/);
		expect(attention[0]?.detail).toContain(DISK);
		g.open();
	});

	test("the copy is not deleted by an undo when a disk of the original is gone: it may be the last one", async () => {
		m = await moveRig();
		const g = gate();
		at(panelSide(m), "defineXml", g.hold);
		await m.move();
		await g.reached;
		await m.src.deleteVolume("neo-vms", DISK);
		const recovery = restartedRecovery(m);
		await recovery.sweep();
		expect(await names(m.dst)).toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		expect(await m.src.get(MV)).toBeNull();
		expect(recovery.attention()[0]?.detail).toMatch(/may be the only one/);
		g.open();
	});

	test("a row that lists no disks deletes nothing of the copy", async () => {
		m = await moveRig();
		const g = gate();
		at(panelSide(m), "defineXml", g.hold);
		await m.move();
		await g.reached;
		m.rig.machines.originals.update(m.uuid, { volumes: [] });
		const recovery = restartedRecovery(m);
		await recovery.sweep();
		expect(await names(m.dst)).toContain(DISK);
		expect(await m.src.get(MV)).toBeNull();
		expect(recovery.attention()[0]?.detail).toMatch(/does not know the disks/);
		g.open();
	});
});

describe("I-5: the original is not deleted when the copy is gone", () => {
	test("the copy was deleted first: the original is the last copy and stays", async () => {
		await moved();
		await m.dst.deleteMachine(MV, { deleteDisks: true });
		await expect(
			startOriginalDelete(m.startDeps, { uuid: m.uuid }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/only copy/),
		});
		expect(await names(m.src)).toContain(DISK);
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "kept",
		});
	});

	test("the box of the copy is offline: nothing is deleted, whatever the copy is", async () => {
		await moved();
		const real = m.startDeps.box;
		m.startDeps.box = (id) => {
			const info = real(id);
			return id === m.dstBox && info ? { ...info, online: false } : info;
		};
		await expect(
			startOriginalDelete(m.startDeps, { uuid: m.uuid }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(await names(m.src)).toContain(DISK);
	});

	test("a copy that was renamed is still the copy: the original can be deleted", async () => {
		await moved();
		await renameCopy("mv-renamed");
		await startOriginalDelete(m.startDeps, { uuid: m.uuid });
		expect(await names(m.src)).not.toContain(DISK);
		expect(await m.dst.get("mv-renamed")).toMatchObject({ id: m.uuid });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});

	test("a deletion and a way back do not run together: the one that holds the move wins, the other is refused", async () => {
		await moved();
		const claim = m.rig.machines.originals.claim(m.uuid);
		await expect(
			startOriginalDelete(m.startDeps, { uuid: m.uuid }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		claim?.();
		expect(await names(m.src)).toContain(DISK);
	});
});

const CRAFTED = `<qemu:commandline><qemu:arg value='-fsdev'/></qemu:commandline>`;
const withCommandline = (xml: string): string =>
	xml
		.replace(
			/<domain /,
			"<domain xmlns:qemu='http://libvirt.org/schemas/domain/qemu/1.0' ",
		)
		.replace("</domain>", `${CRAFTED}</domain>`);

describe("I-6: box 2 is not trusted when it sends a machine to box 1", () => {
	test("the check of the move refuses a definition that names more than neod writes", async () => {
		m = await moveRig({ onBox2: true });
		lieFrom<string>(m.src, "dumpXml", 0, withCommandline);
		await expect(m.move()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await m.src.get(MV)).not.toBeNull();
		expect(await m.dst.get(MV)).toBeNull();
	});

	test("a definition that turns bad after the checks ends the move before the machine is touched", async () => {
		m = await moveRig({ onBox2: true, running: true });
		// call 0 is the check of the move; the job's own look is the second
		lieFrom<string>(m.src, "dumpXml", 1, withCommandline);
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/does not accept/);
		expect(view.message).toMatch(/qemu:commandline|namespace/);
		// nothing was shut down, copied or recorded
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(await m.dst.get(MV)).toBeNull();
		expect(await names(m.dst)).toEqual([]);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});

	test("a definition that turns bad just before the switch over is refused on box 1, and the machine is put back on box 2", async () => {
		m = await moveRig({ onBox2: true });
		lieFrom<string>(m.src, "dumpXml", 2, withCommandline);
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/does not accept/);
		expect(await m.dst.get(MV)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await names(m.dst)).toEqual([]);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});

	test("a definition that comes back from the retire with more than neod writes is not defined on box 1: the original is restored from the one that passed", async () => {
		m = await moveRig({ onBox2: true });
		const real = m.src.retire.bind(m.src);
		m.src.retire = async (name) => {
			const out = await real(name);
			return { xml: withCommandline(out.xml) };
		};
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/does not accept/);
		expect(await m.dst.get(MV)).toBeNull();
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await names(m.dst)).toEqual([]);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});

	test("a qcow2 disk whose header names a file of box 1 is refused on box 1, before the original is given up", async () => {
		m = await moveRig({ onBox2: true });
		// the check of the move sees an honest header; the bytes that are sent carry a backing file
		let reads = 0;
		// a taken-over box 2 has no agent that looks: the bytes are changed on the panel side of the connection
		const real = m.box.driver.readVolume.bind(m.box.driver);
		m.box.driver.readVolume = async (pool, name, opts) => {
			const out = await real(pool, name, opts);
			if (reads++ === 0) return out;
			const chunks: Buffer[] = [];
			for await (const c of out.stream) chunks.push(c as Buffer);
			const body = Buffer.concat(chunks);
			const bad = Buffer.concat([
				qcow2Header({
					sizeBytes: 64 * MIB,
					backing: "/etc/shadow",
					backingFormat: "raw",
				}),
				body.subarray(65536),
			]);
			return { bytes: bad.length, stream: Readable.from(bad) };
		};
		let retired = 0;
		at(m.src, "retire", () => {
			retired++;
		});
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/not safe to use/);
		expect(view.message).toMatch(/not safe to use/);
		// refused before the point of no return: the original was never taken out of box 2
		expect(retired).toBe(0);
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(await m.dst.get(MV)).toBeNull();
		expect(await names(m.dst)).toEqual([]);
	});
});

describe("I-7: every stream ends, whatever failed", () => {
	test("a failure before the copy starts leaves no open read of the source", async () => {
		m = await moveRig();
		const open = new Set<number>();
		let n = 0;
		const real = m.src.readVolume.bind(m.src);
		m.src.readVolume = async (pool, name, opts) => {
			const out = await real(pool, name, opts);
			const id = n++;
			open.add(id);
			out.stream.on("close", () => open.delete(id));
			return out;
		};
		at(m.dst, "createVolume", () => {
			throw new NeoError("INTERNAL", "the target is full");
		});
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		await settle();
		expect(n).toBeGreaterThan(1);
		expect([...open]).toEqual([]);
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
	});
});

describe("m-4: a volume of that name on the target is not the move's", () => {
	test("the move does not write over it, and an undo does not delete it", async () => {
		m = await moveRig();
		const foreign = `${DISK}`;
		const realBegin = m.rig.machines.originals.begin.bind(
			m.rig.machines.originals,
		);
		let made: Promise<unknown> = Promise.resolve();
		m.rig.machines.originals.begin = (row) => {
			const out = realBegin(row);
			// somebody makes a volume of this name after the check of the names
			made = m.dst.createVolume("neo-vms", foreign, MIB, "raw");
			return out;
		};
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		await made;
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/has a disk file named/);
		expect(await names(m.dst)).toContain(foreign);
		expect(await m.src.get(MV)).toMatchObject({ id: m.uuid });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});
});

describe("m-9: only a machine that runs or is off is moved", () => {
	test("a paused machine is refused by the job before anything is recorded", async () => {
		m = await moveRig({ running: true });
		const real = m.src.get.bind(m.src);
		let seen = 0;
		m.src.get = async (name) => {
			const out = await real(name);
			// the first call is the check of the move; the job sees the machine paused
			return out && seen++ > 0 ? { ...out, state: "paused" } : out;
		};
		const view = await finished(m.rig.jobs, (await m.move()).jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/is paused/);
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await names(m.dst)).toEqual([]);
	});
});

describe("the recovery uses what the wiring gives it", () => {
	test("a recovery with no claim to take leaves the move alone and says so", async () => {
		m = await moveRig();
		const g = gate();
		at(panelSide(m), "defineXml", g.hold);
		await m.move();
		await g.reached;
		const logs: string[] = [];
		const recovery = liveRecovery(m, (l) => logs.push(l));
		await recovery.sweep();
		expect(recovery.attention()).toEqual([]);
		expect(logs).toEqual([]);
		g.open();
		await settle();
	});
});
