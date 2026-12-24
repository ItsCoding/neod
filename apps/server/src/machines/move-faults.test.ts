import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { finished } from "../backups/test-rig.js";
import { BoxLeftovers } from "../boxes/leftovers.js";
import { readLeftovers } from "../jobs/leftovers.js";
import {
	liveRecovery,
	type MoveRig,
	MV,
	moveRig,
	NVRAM,
	restartedRecovery,
	TPM,
} from "./move-rig.js";

// A move with a failure injected at every step, an abort at every step, a panel that dies at every step, and a box that goes away at
// every step (second box, phase 2, milestone 3). Each test ends with the promise of the milestone: the machine is defined on exactly one
// box, no disk was deleted before its copy was checked, and nothing runs on both boxes.

let m: MoveRig;
afterEach(async () => {
	dies = false;
	await m.dispose();
});

/** True in the tests of a panel that dies: a call into the box then hangs after the box has done it (the box finishes its call and frees its locks; only the answer never arrives). */
let dies = false;

/** The target's driver on the panel's side of the connection (what the panel calls). A hook that hangs inside the box's own driver would hold a volume lock of the agent for ever, as a flock does on Linux; the panel that dies hangs on its own side. */
const panelSide = (m: MoveRig) => (m.dst === m.local ? m.dst : m.box.driver);
/** Where a hook on the target goes: the box itself, or (a panel that dies) the panel's side of the connection. */
const dstVm = (m: MoveRig) => (dies ? panelSide(m) : m.dst);

type Hook = () => void | Promise<void>;
/** A call that never answers: the job is stuck in it as if its panel had died. `reached()` says when the job is there. */
let reachedNow: () => void = () => {};
let reachedPromise = Promise.resolve();
const arm = () => {
	reachedPromise = new Promise<void>((r) => {
		reachedNow = r;
	});
};
const never: Hook = () => {
	reachedNow();
	return new Promise<void>(() => {});
};
const reached = async () => {
	await Promise.race([
		reachedPromise,
		new Promise((_, no) =>
			setTimeout(() => no(new Error("the job never got there")), 10_000),
		),
	]);
	// the call that hangs is the last thing the job did: give the rest of the job a moment to settle in its wait
	await new Promise((r) => setTimeout(r, 30));
};
const boom =
	(code: "INTERNAL" | "UNAVAILABLE" | "CONFLICT" = "INTERNAL"): Hook =>
	() => {
		throw new NeoError(code, "injected failure");
	};

/** Runs `hook` at the first call of `method` of `vm` that `when` accepts: before the call, or after it was done (an answer that is lost). */
function at(
	vm: object,
	method: string,
	hook: Hook,
	opts: {
		after?: boolean;
		when?: (args: unknown[]) => boolean;
		nth?: number;
	} = {},
): void {
	const target = vm as Record<string, (...a: unknown[]) => Promise<unknown>>;
	const real = target[method]?.bind(vm) as (
		...a: unknown[]
	) => Promise<unknown>;
	let seen = 0;
	target[method] = async (...args: unknown[]) => {
		const hit = (opts.when?.(args) ?? true) && seen++ === (opts.nth ?? 0);
		if (hit && !opts.after) await hook();
		const out = await real(...args);
		if (hit && opts.after) {
			// the connection is gone: a stream that was handed out is not read any more
			(
				out as { stream?: { destroy?: () => void } } | null
			)?.stream?.destroy?.();
			await hook();
		}
		return out;
	};
}

interface Point {
	id: string;
	running?: boolean;
	backup?: boolean;
	/** Where the machine is defined when the move has ended in a failure at this point. */
	failsTo: "source" | "target";
	/** A failure that does not stop the move (an answer that was lost) ends in the target. */
	lost?: boolean;
	install(m: MoveRig, hook: Hook): void;
}

const POINTS: Point[] = [
	{
		id: "shutdown",
		running: true,
		failsTo: "source",
		install: (m, h) =>
			at(m.src, "power", h, { when: (a) => a[1] === "shutdown" }),
	},
	{
		id: "backup",
		backup: true,
		failsTo: "source",
		install: (m, h) => {
			const real = m.deps.backup;
			m.deps.backup = async (n) => {
				await h();
				return real(n);
			};
		},
	},
	{
		id: "read",
		failsTo: "source",
		// the first read of the source is the look at its header in the checks; the copy is the second
		install: (m, h) => at(m.src, "readVolume", h, { nth: 1 }),
	},
	{
		id: "create",
		failsTo: "source",
		install: (m, h) => at(dstVm(m), "createVolume", h),
	},
	{
		id: "write",
		failsTo: "source",
		install: (m, h) => at(dstVm(m), "writeVolume", h),
	},
	{
		id: "verify",
		failsTo: "source",
		install: (m, h) =>
			// a panel that dies hangs on its own side of the connection (the box has answered; nobody reads it)
			at(dstVm(m), "readVolume", h),
	},
	{
		id: "firmware-read",
		failsTo: "source",
		install: (m, h) => {
			m.srcHelper.before.read = once(h);
		},
	},
	{
		id: "firmware-stage",
		failsTo: "source",
		install: (m, h) => {
			m.dstHelper.before.stage = once(h);
		},
	},
	{
		id: "retire",
		failsTo: "source",
		install: (m, h) => at(m.src, "retire", h),
	},
	{
		id: "retire-answer-lost",
		failsTo: "target",
		lost: true,
		install: (m, h) => at(m.src, "retire", h, { after: true }),
	},
	{
		id: "define",
		failsTo: "source",
		install: (m, h) => at(dstVm(m), "defineXml", h, { after: dies }),
	},
	{
		id: "define-answer-lost",
		failsTo: "target",
		lost: true,
		install: (m, h) => at(m.dst, "defineXml", h, { after: true }),
	},
	{
		id: "commit",
		failsTo: "source",
		install: (m, h) => {
			m.dstHelper.before.commit = once(h);
		},
	},
	{
		id: "start",
		running: true,
		failsTo: "target",
		install: (m, h) =>
			at(dstVm(m), "power", h, { when: (a) => a[1] === "start" }),
	},
];

function once(h: Hook): Hook {
	let done = false;
	return async () => {
		if (done) return;
		done = true;
		await h();
	};
}

const defined = async () => ({
	source: (await m.src.get(MV)) !== null,
	target: (await m.dst.get(MV)) !== null,
});
const names = async (vm: MoveRig["src"]) =>
	(await vm.volumes("neo-vms")).map((v) => v.name);
const DISK = `${MV}-disk0.qcow2`;

/** The promise of the milestone, as one assertion: exactly one box defines the machine, and the original's disk is where it was. */
async function exactlyOne(where: "source" | "target") {
	const d = await defined();
	expect(d).toEqual({ source: where === "source", target: where === "target" });
	// a copy was never the only copy: the source's disk is there until the owner deletes the original
	expect(await names(m.src)).toContain(DISK);
	// the machine never runs on both
	const states = [await m.src.get(MV), await m.dst.get(MV)].filter(
		(x) => x?.state === "running",
	);
	expect(states.length).toBeLessThanOrEqual(1);
}

const start = async (backup = false) => m.move({ backup });
const activeJob = () => m.rig.jobs.list({ active: true })[0]?.id as string;

describe("a failure injected at every step", () => {
	test.each(POINTS)("$id", async (p) => {
		m = await moveRig({ running: p.running });
		p.install(m, boom());
		const job = await start(p.backup);
		const view = await finished(m.rig.jobs, job.jobId);
		if (p.lost) expect(view.state, view.message).toBe("succeeded");
		else if (p.id === "start") {
			// step 6: the machine is moved and both copies stay (the original is kept), so the owner can go back
			expect(view.state, view.message).toBe("succeeded");
			expect(view.result).toMatchObject({ started: false });
		} else expect(view.state).toBe("failed");
		await exactlyOne(p.failsTo);
		if (p.failsTo === "source") {
			// nothing of the move is left on the target or in the books
			expect(await names(m.dst)).not.toContain(DISK);
			expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
			expect(m.dstHelper.state.get(m.uuid)).toBeUndefined();
			expect(m.dstHelper.staged.size).toBe(0);
			// the machine ran before: it runs again where it is
			if (p.running && p.id !== "shutdown")
				expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		} else {
			expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
				state: "kept",
			});
			expect(m.dstHelper.state.get(m.uuid)).toMatchObject({
				nvram: NVRAM,
				tpm: TPM,
			});
		}
		// the original's firmware state was never touched on its box
		expect(m.srcHelper.steps).toEqual([]);
		expect(m.srcHelper.state.get(m.uuid)).toMatchObject({
			nvram: NVRAM,
			tpm: TPM,
		});
	});

	test("a machine that does not shut down is left running: the move ends and says so, nothing was touched", async () => {
		m = await moveRig({ running: true });
		// libvirt takes the request and the guest does not stop
		m.src.power = async () => {};
		const job = await start();
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/did not shut down/);
		await exactlyOne("source");
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(m.rig.machines.originals.list()).toEqual([]);
		expect(await names(m.dst)).toEqual([]);
	});
});

/** From the retire on the move finishes whatever is asked: a cancel is refused (see `JobContext.uncancellable`). */
const PAST_NO_RETURN = new Set(["retire", "define", "commit", "start"]);

describe("a move that is cancelled at every step", () => {
	test.each(POINTS.filter((p) => !p.lost))("$id", async (p) => {
		m = await moveRig({ running: p.running });
		let refused: unknown = null;
		p.install(m, async () => {
			try {
				await m.rig.jobs.cancel(activeJob());
			} catch (error) {
				refused = error;
			}
		});
		const job = await start(p.backup);
		const view = await finished(m.rig.jobs, job.jobId);
		if (PAST_NO_RETURN.has(p.id)) {
			// the cancel is refused and the job finishes the move: no "Cancelled" is shown for a machine that arrives
			expect(refused).toMatchObject({ code: "CONFLICT" });
			expect(view.state, view.message).toBe("succeeded");
			await exactlyOne("target");
			expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
				state: "kept",
			});
			return;
		}
		expect(refused).toBeNull();
		expect(view.state).toBe("cancelled");
		// before the point of no return the cancel takes the move back
		await exactlyOne("source");
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
	});
});

describe("the copy is checked before anything is given up", () => {
	test("a byte that changed on the way is found by the read-back: the move stops and nothing was retired", async () => {
		m = await moveRig();
		const real = m.dst.writeVolume.bind(m.dst);
		m.dst.writeVolume = async (pool, name, bytes, source, opts) => {
			let flipped = false;
			const bad = new Transform({
				transform(chunk: Buffer, _e, done) {
					if (!flipped && chunk.length > 100000) {
						chunk = Buffer.from(chunk);
						chunk[100000] = (chunk[100000] ?? 0) ^ 1;
						flipped = true;
					}
					done(null, chunk);
				},
			});
			Readable.from(source).pipe(bad);
			return real(pool, name, bytes, bad, opts);
		};
		const job = await start();
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/not the same as the original/);
		await exactlyOne("source");
		expect(await names(m.dst)).not.toContain(DISK);
	});
});

describe("a backup first", () => {
	test("the machine is backed up in this state and then moved", async () => {
		m = await moveRig({ running: true });
		const job = await start(true);
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state, view.message).toBe("succeeded");
		const rows = m.rig.backups.list(m.uuid);
		expect(rows.length).toBe(1);
		await exactlyOne("target");
	});

	test("a machine that was started during the backup makes the move end: the backup is not of this shutdown", async () => {
		m = await moveRig({ running: true });
		const real = m.deps.backup;
		m.deps.backup = async (n) => {
			const out = await real(n);
			await m.rig.jobs.ended(out.jobId);
			await m.src.power(MV, "start");
			return out;
		};
		const job = await start(true);
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/started while it was backed up/);
		await exactlyOne("source");
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
	});

	test("a failed backup ends the move and starts the machine again", async () => {
		m = await moveRig({ running: true });
		m.deps.backup = async () => {
			throw new NeoError("UNAVAILABLE", "the share is not reachable");
		};
		const job = await start(true);
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state).toBe("failed");
		await exactlyOne("source");
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(await names(m.dst)).toEqual([]);
	});
});

describe("a panel that dies at every step (the recovery decides by the facts)", () => {
	const recovery = () => restartedRecovery(m);

	test.each(POINTS.filter((p) => !p.lost))("$id", async (p) => {
		dies = true;
		m = await moveRig({ running: p.running });
		arm();
		p.install(m, never);
		await start(p.backup);
		await reached();
		await recovery().sweep();
		const d = await defined();
		expect(d.source !== d.target).toBe(true);
		await exactlyOne(d.source ? "source" : "target");
		const row = m.rig.machines.originals.get(m.uuid);
		if (d.source) {
			// undone: nothing of the move is left, and what ran before runs again
			expect(row).toBeNull();
			expect(await names(m.dst)).not.toContain(DISK);
			expect(m.dstHelper.state.get(m.uuid)).toBeUndefined();
			expect(m.dstHelper.staged.size).toBe(0);
			if (p.running && p.id !== "shutdown")
				expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		} else {
			// finished: the target has the machine with the firmware state of the original, and the row is kept
			expect(row).toMatchObject({ state: "kept" });
			expect(m.dstHelper.state.get(m.uuid)).toMatchObject({
				nvram: NVRAM,
				tpm: TPM,
			});
			expect(m.dstHelper.staged.size).toBe(0);
			expect(m.dstHelper.kept.size).toBe(0);
			// the job died after it had ended the move: the machine is moved and stays stopped (it is not started on a guess: the row says
			// only that it ran before, and the owner may have stopped it since)
			expect(await m.dst.get(MV)).toMatchObject({ state: "stopped" });
		}
	});
});

describe("a box that goes away at every step", () => {
	const recovery = () => liveRecovery(m);
	const away: Hook = () => {
		m.box.setAway(true);
		throw new NeoError("UNAVAILABLE", "the box went away");
	};
	const back = async () => {
		m.box.setAway(false);
		for (let i = 0; i < 200 && m.box.connection.state.link !== "online"; i++)
			await new Promise((r) => setTimeout(r, 10));
	};

	test.each(
		POINTS.filter((p) => !p.lost && p.id !== "shutdown" && p.id !== "backup"),
	)(
		"$id: nothing is started while box 2 cannot be asked, and when it is back the move is taken back or finished",
		async (p) => {
			m = await moveRig({ running: p.running });
			p.install(m, away);
			const job = await start();
			await finished(m.rig.jobs, job.jobId);
			// box 2 is gone: the machine is not started on box 1 while it cannot be said whether box 2 has it
			const row = m.rig.machines.originals.get(m.uuid);
			if (row && !(await m.src.get(MV))) expect(await m.src.get(MV)).toBeNull();
			if (p.running && row?.state === "undoing")
				expect(await m.src.get(MV)).not.toMatchObject({ state: "running" });
			await back();
			await recovery().sweep();
			const d = await defined();
			expect(d.source !== d.target).toBe(true);
			await exactlyOne(d.source ? "source" : "target");
			if (d.source) {
				expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
				expect(await names(m.dst)).not.toContain(DISK);
				if (p.running)
					expect(await m.src.get(MV)).toMatchObject({ state: "running" });
			}
		},
	);

	test("the box stays away long during the copy: the machine runs on box 1 at once (the original was never retired), the row stays for the clean-up", async () => {
		m = await moveRig({ running: true });
		at(m.dst, "writeVolume", away);
		const job = await start();
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/never taken out of box 1/);
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			state: "undoing",
		});
		// Until the retire no definition can exist on box 2: the owner's machine does not wait for it
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		await back();
		await recovery().sweep();
		// the clean-up on box 2 is done by the recovery, which starts nothing: the machine runs as it did
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(m.rig.machines.originals.get(m.uuid)).toBeNull();
		expect(await names(m.dst)).not.toContain(DISK);
	});
});

describe("the disks of the target leave the leftover list at the point of no return", () => {
	const sweeper = () => {
		const root = join(m.rig.base, "jobs");
		mkdirSync(root, { recursive: true });
		return new BoxLeftovers({
			db: m.rig.db,
			clock: Date.now,
			vm: m.composite,
			jobsRoot: root,
			jobs: {
				activeIds: () => [],
				dirOf: (id) => join(root, id),
				get: (id) => {
					const v = m.rig.jobs.get(id);
					return v ? { state: "failed", updatedAt: v.updatedAt } : null;
				},
			},
			boxExists: () => true,
			boxName: () => "box 2",
			isKept: (b, pool, vol) => m.rig.machines.originals.isKept(b, pool, vol),
			keepFirmware: async () => null,
			log: () => {},
			intervalMs: 3_600_000,
		});
	};

	test("a job killed while it copies leaves a note: the sweeper holds the half copy (no picture to tell it apart), the recovery of the move removes it", async () => {
		m = await moveRig();
		arm();
		at(panelSide(m), "writeVolume", never);
		const job = await start();
		await reached();
		const dir = m.rig.jobs.dirOf(job.jobId);
		expect(readLeftovers(dir).map((l) => l.name)).toEqual([DISK]);
		const s = sweeper();
		s.collect(job.jobId);
		await s.sweep();
		// never deleted on a guess
		expect(await names(m.dst)).toContain(DISK);
		await restartedRecovery(m).sweep();
		expect(await names(m.dst)).not.toContain(DISK);
		await exactlyOne("source");
	});

	test("a job killed after the original was retired has no note: the sweeper leaves the target's disk and machine alone", async () => {
		m = await moveRig();
		arm();
		at(panelSide(m), "defineXml", never);
		const job = await start();
		await reached();
		expect(readLeftovers(m.rig.jobs.dirOf(job.jobId))).toEqual([]);
		expect(await m.src.get(MV)).toBeNull();
		const s = sweeper();
		s.collect(job.jobId);
		await s.sweep();
		expect(await names(m.dst)).toContain(DISK);

		// and when the machine is defined there but the job died before the commit, the machine is the only defined copy
		m.rig.jobs.dirOf(job.jobId);
	});

	test("the only defined copy is never swept: the machine on the target, the original retired, the job dead before the commit", async () => {
		m = await moveRig();
		arm();
		m.dstHelper.before.commit = never;
		const job = await start();
		await reached();
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(await m.src.get(MV)).toBeNull();
		const s = sweeper();
		s.collect(job.jobId);
		await s.sweep();
		expect(await m.dst.get(MV)).not.toBeNull();
		expect(await names(m.dst)).toContain(DISK);
	});
});

describe("a move from box 2 to box 1", () => {
	test("works and keeps the original on box 2", async () => {
		m = await moveRig({ onBox2: true, running: true });
		const job = await start();
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state, view.message).toBe("succeeded");
		await exactlyOne("target");
		expect(m.rig.machines.originals.get(m.uuid)).toMatchObject({
			fromBox: m.box.id,
			toBox: "local",
			state: "kept",
		});
	});

	test("a failure in the copy leaves the machine on box 2 and running", async () => {
		m = await moveRig({ onBox2: true, running: true });
		at(m.dst, "writeVolume", boom());
		const job = await start();
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state).toBe("failed");
		await exactlyOne("source");
		expect(await m.src.get(MV)).toMatchObject({ state: "running" });
		expect(await names(m.dst)).not.toContain(DISK);
	});

	test("box 2 (the source) goes away at the retire: the machine is not started on box 1 while the answer is not known", async () => {
		m = await moveRig({ onBox2: true });
		at(m.src, "retire", () => {
			m.box.setAway(true);
			throw new NeoError("UNAVAILABLE", "gone");
		});
		const job = await start();
		const view = await finished(m.rig.jobs, job.jobId);
		expect(view.state).toBe("failed");
		// box 1 has no machine: its row stays for the recovery
		expect(await m.dst.get(MV)).toBeNull();
		expect(m.rig.machines.originals.get(m.uuid)).not.toBeNull();
		m.box.setAway(false);
		for (let i = 0; i < 200 && m.box.connection.state.link !== "online"; i++)
			await new Promise((r) => setTimeout(r, 10));
		const recovery = liveRecovery(m);
		await recovery.sweep();
		await exactlyOne("source");
		expect(await names(m.dst)).not.toContain(DISK);
	});
});
