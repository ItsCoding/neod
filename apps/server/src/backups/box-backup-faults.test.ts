import {
	existsSync,
	mkdirSync,
	readdirSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type BoxRig, boxRig, NAME, TARGET } from "./box-test-helper.js";
import { finished } from "./test-rig.js";

// A backup of a running machine on box 2 with the connection lost at each step (second box, phase 2, milestone 2, review I-5): the
// scratch copy that libvirt made in box 2's pool goes in every case, by the job when the box is back in time, by the sweep otherwise.

let b: BoxRig;
const scratchLeft = async () =>
	(await b.th.box.vm.volumes("neo-vms"))
		.map((v) => v.name)
		.filter((n) => n.startsWith("neo-backup-"));
const lost = () => new NeoError("UNAVAILABLE", "the box went away");
/** The box is away for a short while: its sessions die now and it answers again after `ms`. */
const awayFor = (ms: number) => {
	b.th.box.setAway(true);
	setTimeout(() => b.th.box.setAway(false), ms);
};
const run = async () => {
	const started = await b.rig.backups.run({ name: NAME, target: TARGET });
	return { started, view: await finished(b.rig.jobs, started.jobId) };
};
const partials = () => {
	const parent = join(b.rig.base, "mnt", "nas", "neo-backups", "vms");
	return existsSync(parent)
		? readdirSync(parent).flatMap((d) => readdirSync(join(parent, d)))
		: [];
};

beforeEach(async () => {
	b = await boxRig();
	await b.th.box.vm.power(NAME, "start");
});
afterEach(() => b.dispose());

describe("a backup of a running machine, the connection lost", () => {
	test("in the middle of the stream of the disk: the backup fails, the scratch copy is removed when the box is back, no partial folder stays", async () => {
		const real = b.th.box.vm.readVolume.bind(b.th.box.vm);
		b.th.box.vm.readVolume = async (pool, name, opts) => {
			const read = await real(pool, name, opts);
			if (!name.startsWith("neo-backup-")) return read;
			async function* broken() {
				const all: Buffer[] = [];
				for await (const chunk of read.stream) all.push(chunk as Buffer);
				const bytes = Buffer.concat(all);
				// half of the disk goes out, the connection breaks, the rest is never taken
				const half = Math.floor(bytes.length / 2);
				yield bytes.subarray(0, half);
				awayFor(40);
				await new Promise((r) => setTimeout(r, 15));
				yield bytes.subarray(half);
			}
			return { bytes: read.bytes, stream: Readable.from(broken()) };
		};
		const { view } = await run();
		expect(view.state).toBe("failed");
		expect(await scratchLeft()).toEqual([]);
		expect(partials().filter((n) => n.startsWith(".partial"))).toEqual([]);
	});

	test("while the firmware state is read at the copy point: the backup fails and the scratch copy is removed", async () => {
		b.bh.down.value = true;
		const { view } = await run();
		expect(view.state).toBe("failed");
		expect(await scratchLeft()).toEqual([]);
	});

	test("the answer that the scratch copy was made is lost: the job knows its name by the job's id and removes it", async () => {
		const real = b.th.box.vm.backupDisk.bind(b.th.box.vm);
		b.th.box.vm.backupDisk = async (...args) => {
			await real(...args);
			throw lost();
		};
		const { view } = await run();
		expect(view.state).toBe("failed");
		expect(await scratchLeft()).toEqual([]);
	});

	test("while the scratch copy is removed after the copy: the box comes back inside the wait and the backup succeeds", async () => {
		const real = b.th.box.vm.deleteVolume.bind(b.th.box.vm);
		let first = true;
		b.th.box.vm.deleteVolume = async (pool, name) => {
			if (first && name.startsWith("neo-backup-")) {
				first = false;
				awayFor(40);
				throw lost();
			}
			return real(pool, name);
		};
		const { view } = await run();
		expect(view.state, view.message).toBe("succeeded");
		expect(await scratchLeft()).toEqual([]);
	});

	test("the job is killed while the disk is moved: the scratch copy stays on box 2 until the sweep removes it by the job's id", async () => {
		let hang: () => void = () => {};
		const reached = new Promise<void>((r) => {
			hang = r;
		});
		b.th.box.driver.downloadVolume = async () => {
			hang();
			await new Promise(() => {});
		};
		const started = await b.rig.backups.run({ name: NAME, target: TARGET });
		await reached;
		await b.rig.jobs.stop();
		expect(b.rig.jobs.get(started.jobId)?.state).toBe("interrupted");
		expect((await scratchLeft()).length).toBe(1);
		const removed = await b.rig.backups.sweepScratch();
		expect(removed).toHaveLength(1);
		expect(await scratchLeft()).toEqual([]);
	});
});

describe("the working folders of killed jobs (review m-2)", () => {
	test("a staging folder of a job that is over, an hour old, goes; a young one, one of another name and one of a running job stay", async () => {
		// a rig with the repository: its engine has a staging folder of its own
		await b.dispose();
		b = await boxRig({ restic: true });
		const staging = b.rig.stagingDir;
		const old = Date.now() / 1000 - 2 * 3600;
		const make = (name: string, age?: number) => {
			mkdirSync(join(staging, name), { recursive: true });
			writeFileSync(join(staging, name, "vda.img"), "a whole disk");
			if (age !== undefined) utimesSync(join(staging, name), age, age);
		};
		make("abcdefghijkl", old);
		make("abcdefghijkl-snapshot", old);
		make("mnopqrstuvwx");
		make("notes-of-mine", old);
		// a job that runs now keeps its folder, however old it looks
		let open: () => void = () => {};
		b.rig.gate.wait = new Promise<void>((r) => {
			open = r;
		});
		const running = await b.rig.backups.run({ name: NAME, target: TARGET });
		make(running.jobId, old);
		const removed = await b.rig.backups.sweepStaging();
		expect(removed.sort()).toEqual(["abcdefghijkl", "abcdefghijkl-snapshot"]);
		expect(readdirSync(staging).sort()).toEqual(
			["mnopqrstuvwx", "notes-of-mine", running.jobId].sort(),
		);
		open();
		await finished(b.rig.jobs, running.jobId);
	});
});
