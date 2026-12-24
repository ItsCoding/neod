import { Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { NAME, type StreamRig, sha, streamRig } from "./box-stream-rig.js";
import { finished } from "./test-rig.js";

// A direct backup of a running machine on box 2 with box 2 away, restarted, updated, or its unit gone at each step. What holds in
// every case: no backup (no head) unless box 2 merged because this run asked; a layer that is left is one box 2 or box 1 merges;
// and the next backup works.

let s: StreamRig;
afterEach(async () => {
	vi.restoreAllMocks();
	await s.dispose();
});

const lost = () => new NeoError("UNAVAILABLE", "the box went away");
const NEXT = "This backup was not kept. The next one starts from the beginning";
const UNREACHED = `neod could not reach box 2 to merge the machine's disks; box 2 puts them back together by itself after 5 minutes without word from neod. If box 2 was restarted or lost power, neod does it when box 2 is connected again. ${NEXT}`;
const UNIT_GONE = `On box 2: The unit that held the layer stopped before the disks were merged. neod merges them later. ${NEXT}`;
const STOPPED = `box 2 stopped the unit that held the machine's layer (was it restarted or updated?), and merged the disks by itself. ${NEXT}`;
const LEASE = `The connection to box 2 was gone for more than 5 minutes, so box 2 put its disk back together by itself. ${NEXT}`;

/** Starts a backup whose job waits until `go`: the route is chosen, the job has not asked box 2 for anything yet. */
async function held() {
	let go: () => void = () => {};
	s.rig.gate.wait = new Promise<void>((r) => {
		go = r;
	});
	const started = await s.rig.backups.run({ name: "box-vm-1" });
	return {
		jobId: started.jobId,
		async end() {
			go();
			s.rig.gate.wait = null;
			return await finished(s.rig.jobs, started.jobId);
		},
	};
}

/** Box 2 is there again, a layer that was left is merged, and a backup of the machine succeeds. */
async function nextWorks() {
	s.th.box.setAway(false);
	await vi.waitFor(() => s.th.box.driver.list());
	await s.rig.backups.recoverOverlays();
	await vi.waitFor(async () => expect(await s.left()).toBe(0));
	expect(await s.layered()).toBe(false);
	const before = s.heads();
	const next = await s.backup();
	expect(next.state, next.message).toBe("succeeded");
	expect(s.heads()).toBe(before + 1);
	expect(await s.left()).toBe(0);
}

/**
 * The read of a whole disk (not the look at its header) does `cut` after half of it: `nth` counts the disks. `then` ends the
 * stream ("on": the rest follows; "break": it fails; "hang": nothing more ever comes).
 */
function cutRead(
	nth: number,
	cut: () => unknown,
	then: "on" | "break" | "hang" = "on",
) {
	const real = s.th.box.vm.readVolume.bind(s.th.box.vm);
	let reads = 0;
	vi.spyOn(s.th.box.vm, "readVolume").mockImplementation(
		async (pool, name, opts) => {
			const read = await real(pool, name, opts);
			// only what box 1 asks for once the job has its layer: a header, then the whole disk (the box's own looks have no signal)
			if (s.layers.started.length === 0 || !opts?.signal) return read;
			reads += 1;
			// each disk is read twice: once for its header, then as a whole
			if (reads !== nth * 2) return read;
			async function* parts() {
				const all: Buffer[] = [];
				for await (const chunk of read.stream) all.push(chunk as Buffer);
				const bytes = Buffer.concat(all);
				const half = Math.floor(bytes.length / 2);
				yield bytes.subarray(0, half);
				await cut();
				if (then === "break") throw lost();
				if (then === "hang") await new Promise(() => {});
				yield bytes.subarray(half);
			}
			return { bytes: read.bytes, stream: Readable.from(parts()) };
		},
	);
}

const partsOfRepo = () =>
	(s.rig.restic?.repo?.snapshots ?? []).filter((p) =>
		p.tags.includes("part:disk"),
	).length;

describe("before the layer is asked for", () => {
	test("box 2 is away: the run fails, nothing is made there, the next one works", async () => {
		s = await streamRig();
		const job = await held();
		s.th.box.setAway(true);
		const view = await job.end();
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/box-?\s?2/i);
		expect(s.heads()).toBe(0);
		expect(s.layers.started).toHaveLength(0);
		await nextWorks();
	});
});

describe("while the layer is made", () => {
	test("the answer is lost and box 2 is there at once: the same unit is asked again and the backup succeeds", async () => {
		s = await streamRig();
		const keeper = s.th.box.driver.layers;
		if (!keeper) throw new Error("no keeper");
		const real = keeper.begin;
		let first = true;
		keeper.begin = async (input, opts) => {
			const made = await real(input, opts);
			if (!first) return made;
			first = false;
			throw lost();
		};
		const made = await s.backup();
		expect(made.state, made.message).toBe("succeeded");
		expect(s.layers.started).toHaveLength(1);
		expect(await s.left()).toBe(0);
	});

	test("box 2 stays away: the run fails, box 2 merges by itself after 5 minutes without word, the next one works", async () => {
		s = await streamRig();
		const hold = s.layers.holdAt("snapshot");
		const started = await s.rig.backups.run({ name: "box-vm-1" });
		await hold.reached;
		s.th.box.setAway(true);
		hold.release();
		const view = await finished(s.rig.jobs, started.jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/box-?\s?2/i);
		expect(s.heads()).toBe(0);
		// the unit finished the layer without box 1 and holds it until its lease is over
		expect(await s.left()).toBe(1);
		s.layers.skip(5 * 60_000);
		await s.layers.ended(started.jobId);
		expect(await s.left()).toBe(0);
		await nextWorks();
	});

	test("box 2 restarts: its unit is stopped, the run fails, no layer stays", async () => {
		s = await streamRig();
		const hold = s.layers.holdAt("snapshot");
		const started = await s.rig.backups.run({ name: "box-vm-1" });
		await hold.reached;
		s.layers.terminate(started.jobId);
		s.awayFor(40);
		hold.release();
		const view = await finished(s.rig.jobs, started.jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/box 2/);
		expect(s.heads()).toBe(0);
		await s.layers.ended(started.jobId);
		expect(await s.left()).toBe(0);
		await nextWorks();
	});
});

describe("while the layer is made, more", () => {
	test("the unit is killed: the run says so, and the recovery merges what was made", async () => {
		s = await streamRig();
		const hold = s.layers.holdAt("snapshot");
		const started = await s.rig.backups.run({ name: NAME });
		await hold.reached;
		s.layers.kill(started.jobId);
		const view = await finished(s.rig.jobs, started.jobId);
		expect(view).toMatchObject({
			state: "failed",
			message:
				"On box 2: The unit that was to hold the layer stopped before it was in place",
		});
		expect(s.heads()).toBe(0);
		await vi.waitFor(async () => expect(await s.layered()).toBe(false));
		await nextWorks();
	});

	test("cancelled: the layer that is being made is merged at once", async () => {
		s = await streamRig();
		const hold = s.layers.holdAt("snapshot");
		const started = await s.rig.backups.run({ name: NAME });
		await hold.reached;
		await s.rig.jobs.cancel(started.jobId);
		hold.release();
		const view = await finished(s.rig.jobs, started.jobId);
		expect(view.state).toBe("cancelled");
		await s.layers.ended(started.jobId);
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(0);
		expect(await s.layered()).toBe(false);
		await nextWorks();
	});

	test("cancelled while another copy is waited for: the wait ends at once", async () => {
		// a pause longer than the test may run: only the cancel can end it
		s = await streamRig({
			rig: { busyWait: { maxMs: 600_000, pollMs: 600_000 } },
		});
		const job = await held();
		vi.spyOn(s.th.box.vm, "volumes").mockRejectedValue(
			new NeoError("UNAVAILABLE", "the pool is busy"),
		);
		let waiting: () => void = () => {};
		const reached = new Promise<void>((r) => {
			waiting = r;
		});
		s.rig.jobs.watch(job.jobId, (view) => {
			if (view.message.startsWith("Waiting for box 2:")) waiting();
		});
		const ended = job.end();
		await reached;
		await s.rig.jobs.cancel(job.jobId);
		expect((await ended).state).toBe("cancelled");
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(0);
		vi.restoreAllMocks();
		await nextWorks();
	});

	// cancelled before box 2 has made the unit's folder: there is nothing to end, and the unit comes to life afterwards
	test("cancelled before box 2 knows of the run: the next backup is refused while that unit lives", async () => {
		s = await streamRig();
		const keeper = s.th.box.driver.layers;
		if (!keeper) throw new Error("no keeper");
		const real = keeper.begin;
		let asked: (input: Parameters<typeof real>[0]) => void = () => {};
		const onTheWay = new Promise<Parameters<typeof real>[0]>((r) => {
			asked = r;
		});
		keeper.begin = async (input, opts) => {
			asked(input);
			return await new Promise<never>((_, reject) =>
				opts?.signal?.addEventListener("abort", () =>
					reject(opts.signal?.reason),
				),
			);
		};
		const started = await s.rig.backups.run({ name: NAME });
		const input = await onTheWay;
		await s.rig.jobs.cancel(started.jobId);
		expect((await finished(s.rig.jobs, started.jobId)).state).toBe("cancelled");
		keeper.begin = real;
		// the question arrives on box 2 now; its unit has no layer yet
		const hold = s.layers.holdAt("locks");
		const late = real(input);
		await hold.reached;
		expect(await s.left()).toBe(0);
		await expect(s.rig.backups.run({ name: NAME })).rejects.toThrow(
			`The last backup of ${NAME} on box 2 left its working layer in place; neod merges it first. Try again in a few minutes`,
		);
		hold.release();
		await late;
		await s.lease(started.jobId);
		expect(s.heads()).toBe(0);
		await nextWorks();
	});
});

describe("while a disk is read", () => {
	test("box 2 is gone for good in the second disk: the first part stays, no head, box 2 merges by itself", async () => {
		s = await streamRig({ disks: 2 });
		cutRead(2, () => s.th.box.setAway(true), "hang");
		const made = await s.backup();
		expect(made).toMatchObject({ state: "failed", message: UNREACHED });
		expect(s.heads()).toBe(0);
		expect(partsOfRepo()).toBe(1);
		expect(await s.left()).toBe(2);
		s.layers.skip(5 * 60_000);
		await s.layers.ended(made.jobId);
		expect(await s.left()).toBe(0);
		vi.restoreAllMocks();
		await nextWorks();
	});

	test("the connection is cut for a moment: the run fails and box 2 merges on neod's word", async () => {
		s = await streamRig({ disks: 2 });
		cutRead(2, () => s.awayFor(40), "break");
		const made = await s.backup();
		expect(made.state).toBe("failed");
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(0);
		expect(await s.layered()).toBe(false);
		vi.restoreAllMocks();
		await nextWorks();
	});

	test("the unit is killed: neod stops reading, the layer stays for the recovery, which merges it", async () => {
		s = await streamRig();
		let jobId = "";
		cutRead(
			1,
			() => {
				jobId = s.layers.started[0]?.id as string;
				s.layers.kill(jobId);
			},
			"hang",
		);
		const made = await s.backup();
		expect(made).toMatchObject({ state: "failed", message: UNIT_GONE });
		expect(s.heads()).toBe(0);
		expect(partsOfRepo()).toBe(0);
		// the recovery that follows every backup finds the layer without a unit and merges it
		await vi.waitFor(async () => expect(await s.layered()).toBe(false));
		vi.restoreAllMocks();
		await nextWorks();
	});

	test("box 2 is restarted or updated: its unit merges by itself and the run says so", async () => {
		s = await streamRig();
		cutRead(
			1,
			async () => {
				const id = s.layers.started[0]?.id as string;
				s.layers.terminate(id);
				await s.layers.ended(id);
			},
			"hang",
		);
		const made = await s.backup();
		expect(made).toMatchObject({ state: "failed", message: STOPPED });
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(0);
		vi.restoreAllMocks();
		await nextWorks();
	});

	test("no renewal reaches box 2 for longer than the job waits: it stops reading", async () => {
		s = await streamRig();
		const keeper = s.th.box.driver.layers;
		if (!keeper) throw new Error("no keeper");
		const real = keeper.keep;
		cutRead(
			1,
			() => {
				keeper.keep = async () => {
					throw lost();
				};
			},
			"hang",
		);
		const made = await s.backup();
		expect(made.state).toBe("failed");
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(0);
		keeper.keep = real;
		vi.restoreAllMocks();
		await nextWorks();
	});
});

// D4: the machine's disks were merged, but not because this run asked: what was read may have been written into meanwhile, however
// whole the stream looks
describe("box 2 merges by itself while every byte still arrives", () => {
	test.each([
		["its lease ran out", () => s.layers.skip(5 * 60_000), LEASE],
		[
			"its disk got too full",
			() => {
				s.layers.free = 0;
			},
			null,
		],
		[
			"its unit was stopped",
			() => s.layers.terminate(s.layers.started[0]?.id as string),
			STOPPED,
		],
	])("%s: no backup", async (_what, how, sentence) => {
		s = await streamRig();
		let see: () => void = () => {};
		cutRead(1, async () => {
			see = s.blind();
			await new Promise((r) => setTimeout(r, 30));
			how();
			await s.layers.ended(s.layers.started[0]?.id as string);
		});
		const made = await s.backup();
		expect(made.state).toBe("failed");
		// every byte of the disk went into the repository, and still no head
		expect(partsOfRepo()).toBe(1);
		expect(s.heads()).toBe(0);
		if (sentence) expect(made.message).toBe(sentence);
		else
			expect(made.message).toMatch(
				/^On box 2: The disk that holds the VM pool got too full .*; neod stopped the backup and box 2 merged the machine's disks again\. This backup was not kept\. The next one starts from the beginning\. Free up space on box 2, or back it up while it is shut down$/,
			);
		expect(await s.left()).toBe(0);
		see();
		vi.restoreAllMocks();
		s.layers.free = 100 * 2 ** 30;
		await nextWorks();
	});
});

// the other half of D4: merged because this run asked, but not all of it by that merge
describe("the disks are merged by something else while they are read", () => {
	test("no backup, though every byte arrives", async () => {
		s = await streamRig();
		cutRead(1, async () => {
			const id = s.layers.started[0]?.id as string;
			await s.th.box.vm.endBackupSnapshot(NAME, id, ["vda"]);
		});
		const made = await s.backup();
		expect(made).toMatchObject({
			state: "failed",
			message: `The disks of ${NAME} on box 2 were merged by something else while they were read, so the copy cannot be trusted; run the backup again`,
		});
		expect(partsOfRepo()).toBe(1);
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(0);
		vi.restoreAllMocks();
		await nextWorks();
	});
});

describe("every disk is read, the merge is still to come", () => {
	test("the unit is killed: no head, the recovery merges the layer", async () => {
		s = await streamRig();
		const keeper = s.th.box.driver.layers;
		if (!keeper) throw new Error("no keeper");
		const real = keeper.end;
		keeper.end = async (id) => {
			s.layers.kill(id);
			return real(id);
		};
		const made = await s.backup();
		expect(made).toMatchObject({ state: "failed", message: UNIT_GONE });
		expect(partsOfRepo()).toBe(1);
		expect(s.heads()).toBe(0);
		await vi.waitFor(async () => expect(await s.layered()).toBe(false));
		keeper.end = real;
		await nextWorks();
	});

	test("box 2 is gone: no head, box 2 merges by itself", async () => {
		s = await streamRig();
		const keeper = s.th.box.driver.layers;
		if (!keeper) throw new Error("no keeper");
		const real = keeper.end;
		keeper.end = async (id) => {
			s.th.box.setAway(true);
			return real(id);
		};
		const made = await s.backup();
		expect(made).toMatchObject({ state: "failed", message: UNREACHED });
		expect(partsOfRepo()).toBe(1);
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(1);
		keeper.end = real;
		s.layers.skip(5 * 60_000);
		await s.layers.ended(made.jobId);
		expect(await s.left()).toBe(0);
		await nextWorks();
	});
});

describe("during the merge", () => {
	test("box 2 comes back within the wait: it is asked again and the backup is good", async () => {
		s = await streamRig();
		const keeper = s.th.box.driver.layers;
		if (!keeper) throw new Error("no keeper");
		const real = keeper.end;
		let first = true;
		keeper.end = async (id) => {
			const answer = await real(id);
			if (!first) return answer;
			first = false;
			s.awayFor(40);
			throw lost();
		};
		const made = await s.backup();
		expect(made.state, made.message).toBe("succeeded");
		expect(s.heads()).toBe(1);
		expect(s.manifest().disks[0]?.sha256).toBe(sha(s.content[0] as Buffer));
		expect(await s.left()).toBe(0);
	});

	test("box 2 stays away: the merge is done there all the same, and the run keeps nothing", async () => {
		s = await streamRig();
		const keeper = s.th.box.driver.layers;
		if (!keeper) throw new Error("no keeper");
		const real = keeper.end;
		keeper.end = async (id) => {
			await real(id);
			s.th.box.setAway(true);
			throw lost();
		};
		const made = await s.backup();
		expect(made).toMatchObject({ state: "failed", message: UNREACHED });
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(0);
		keeper.end = real;
		await nextWorks();
	});

	test("the unit is killed while it merges: the layer stays, the recovery merges it", async () => {
		s = await streamRig();
		let reached: () => void = () => {};
		const merging = new Promise<void>((r) => {
			reached = r;
		});
		vi.spyOn(s.th.box.vm, "endBackupSnapshot").mockImplementationOnce(
			async () => {
				reached();
				return await new Promise<never>(() => {});
			},
		);
		const started = await s.rig.backups.run({ name: "box-vm-1" });
		await merging;
		s.layers.kill(started.jobId);
		const view = await finished(s.rig.jobs, started.jobId);
		expect(view).toMatchObject({ state: "failed", message: UNIT_GONE });
		expect(s.heads()).toBe(0);
		await vi.waitFor(async () => expect(await s.layered()).toBe(false));
		await nextWorks();
	});
});

describe("after the merge, before the head", () => {
	test("box 2 is lost: the backup is good, since it merged and said so", async () => {
		s = await streamRig();
		const keeper = s.th.box.driver.layers;
		if (!keeper) throw new Error("no keeper");
		const real = keeper.end;
		keeper.end = async (id) => {
			const answer = await real(id);
			s.th.box.setAway(true);
			return answer;
		};
		const made = await s.backup();
		expect(made.state, made.message).toBe("succeeded");
		expect(s.heads()).toBe(1);
		expect(await s.left()).toBe(0);
	});
});

describe("the owner cancels", () => {
	test("while a disk is read: box 2 merges at once, nothing is kept, the next one works", async () => {
		s = await streamRig();
		let reached: () => void = () => {};
		const reading = new Promise<void>((r) => {
			reached = r;
		});
		cutRead(1, () => reached(), "hang");
		const started = await s.rig.backups.run({ name: "box-vm-1" });
		await reading;
		await s.rig.jobs.cancel(started.jobId);
		const view = await finished(s.rig.jobs, started.jobId);
		expect(view.state).toBe("cancelled");
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(0);
		expect(await s.layered()).toBe(false);
		vi.restoreAllMocks();
		await nextWorks();
	});
});

describe("neod itself stops", () => {
	test("in the middle of a disk, as a killed job: box 2 merges by itself and no head is made", async () => {
		s = await streamRig();
		let reached: () => void = () => {};
		const reading = new Promise<void>((r) => {
			reached = r;
		});
		const keeper = s.th.box.driver.layers;
		if (!keeper) throw new Error("no keeper");
		cutRead(
			1,
			() => {
				// nothing of this neod reaches box 2 from here on
				s.blind();
				keeper.end = async () => {
					throw lost();
				};
				reached();
			},
			"hang",
		);
		const started = await s.rig.backups.run({ name: "box-vm-1" });
		await reading;
		await s.rig.jobs.stop();
		expect(s.rig.jobs.get(started.jobId)?.state).toBe("interrupted");
		expect(s.heads()).toBe(0);
		expect(await s.left()).toBe(1);
		s.layers.skip(5 * 60_000);
		await s.layers.ended(started.jobId);
		expect(await s.left()).toBe(0);
		expect(await s.layered()).toBe(false);
	});
});
