import type { HelperCallOptions, HelperClient } from "@neo/host";
import {
	DISK_SCAN_LOCAL_MAX_MS,
	DISK_SCAN_NAS_MAX_MS,
	type DiskNode,
	type DiskScanResult,
	NeoError,
} from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { DiskStore } from "../../disk/store.js";
import {
	createDiskScanJob,
	type DiskScanJobDeps,
	DiskScanParams,
} from "./disk-scan.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const tree = (root: string, disk: number): DiskNode => ({
	name: root,
	disk,
	size: disk,
	dir: true,
	children: [{ name: "f", disk, size: disk, dir: false }],
});
const resultOf = (
	root: string,
	disk: number,
	over: Partial<DiskScanResult> = {},
): DiskScanResult => ({
	root,
	fsType: "ext4",
	device: "/dev/sda2",
	total: { disk, size: disk },
	files: 1,
	dirs: 1,
	unreadable: 0,
	skipped: [],
	complete: true,
	tree: tree(root, disk),
	...over,
});

interface Call {
	args: { root: string; maxMs: number; allowedNas: string[] };
	opts?: HelperCallOptions<"disk.scan">;
}

function rig(
	answer: (call: Call) => Promise<DiskScanResult> = async (c) =>
		resultOf(c.args.root, 100),
	nasMounts: string[] = ["/mnt/neo/media"],
	usedBytes?: (root: string, box: string) => Promise<number | null>,
	scanOnBox?: DiskScanJobDeps["scanOnBox"],
) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const store = new DiskStore(db, () => 1_000);
	const calls: Call[] = [];
	const helper = {
		available: async () => true,
		call: async (
			op: string,
			args: unknown,
			opts?: HelperCallOptions<"disk.scan">,
		) => {
			if (op !== "disk.scan") throw new Error(`unexpected op ${op}`);
			const call = { args: args as Call["args"], opts };
			calls.push(call);
			return answer(call);
		},
	} as unknown as HelperClient;
	const after: string[] = [];
	const ended = { count: 0 };
	const walks: string[] = [];
	const logs: string[] = [];
	const job = createDiskScanJob(() => ({
		helper,
		store,
		nasMounts: async () => nasMounts,
		usedBytes,
		...(scanOnBox ? { scanOnBox } : {}),
		afterScan: async (root, box) => {
			after.push(box === "local" ? root : `${box}:${root}`);
		},
		began: (box) => walks.push(`began ${box}`),
		ended: (box) => {
			ended.count += 1;
			walks.push(`ended ${box}`);
		},
	}));
	const steps: [number, string][] = [];
	const progress: string[] = [];
	const percents: Array<number | null> = [];
	const controller = new AbortController();
	const ctx = {
		id: "j",
		get params() {
			return paramsOf;
		},
		host: {} as never,
		signal: controller.signal,
		progress: (p: number | null, m: string) => {
			percents.push(p);
			progress.push(m);
		},
		step: (i: number, s: string) => steps.push([i, s]),
		log: (line: string) => logs.push(line),
	};
	let paramsOf: unknown = {};
	const run = (params: unknown) => {
		paramsOf = DiskScanParams.parse(params);
		return job.run(ctx as never);
	};
	return {
		job,
		run,
		store,
		calls,
		after,
		ended,
		walks,
		logs,
		steps,
		progress,
		percents,
		controller,
	};
}

const local = (root: string) => ({ root, kind: "local" as const });
const nas = (root: string) => ({ root, kind: "nas" as const });

describe("DiskScanParams", () => {
	test("needs at least one root, plain absolute paths, no extra keys", () => {
		expect(DiskScanParams.safeParse({ roots: [local("/")] }).success).toBe(
			true,
		);
		expect(DiskScanParams.safeParse({ roots: [] }).success).toBe(false);
		expect(DiskScanParams.safeParse({ roots: [local("srv")] }).success).toBe(
			false,
		);
		expect(
			DiskScanParams.safeParse({ roots: [local("/a/../b")] }).success,
		).toBe(false);
		expect(
			DiskScanParams.safeParse({ roots: [{ root: "/", kind: "other" }] })
				.success,
		).toBe(false);
		expect(
			DiskScanParams.safeParse({ roots: [local("/")], x: 1 }).success,
		).toBe(false);
	});

	test("the job names its steps and its target", () => {
		const { job } = rig();
		const p = DiskScanParams.parse({
			roots: [local("/"), nas("/mnt/neo/media")],
		});
		expect(job.steps(p)).toEqual(["Scan /", "Scan /mnt/neo/media"]);
		expect(job.target(p)).toBe("2 file systems");
		expect(job.target(DiskScanParams.parse({ roots: [local("/srv")] }))).toBe(
			"/srv",
		);
		expect(job.kind).toBe("disk.scan");
		expect(job.inProcess).toBe(true);
	});
});

describe("disk.scan job", () => {
	test("scans every root in order, stores each result, asks for the new attention numbers and says what it did", async () => {
		const r = rig();
		const out = await r.run({ roots: [local("/"), local("/srv")] });
		expect(r.calls.map((c) => c.args.root)).toEqual(["/", "/srv"]);
		expect(r.store.latest("local", "/")).toMatchObject({
			state: "done",
			totalDisk: 100,
			kind: "local",
		});
		expect(r.store.latest("local", "/srv")?.state).toBe("done");
		expect(r.after).toEqual(["/", "/srv"]);
		expect(out).toMatchObject({ scanned: 2, incomplete: 0 });
		expect(r.steps).toEqual([
			[0, "running"],
			[0, "done"],
			[1, "running"],
			[1, "done"],
		]);
	});

	test("a local root gets the 30-minute cap and no NAS list entry it needs, a NAS root the 2-hour cap and the managed shares", async () => {
		const r = rig(undefined, ["/mnt/neo/media", "/mnt/neo/other"]);
		await r.run({ roots: [local("/"), nas("/mnt/neo/media")] });
		expect(r.calls[0]?.args).toEqual({
			root: "/",
			maxMs: DISK_SCAN_LOCAL_MAX_MS,
			allowedNas: ["/mnt/neo/media", "/mnt/neo/other"],
		});
		expect(r.calls[1]?.args).toMatchObject({
			root: "/mnt/neo/media",
			maxMs: DISK_SCAN_NAS_MAX_MS,
			allowedNas: ["/mnt/neo/media", "/mnt/neo/other"],
		});
	});

	test("the job's signal is the helper call's signal, so Stop reaches the walk", async () => {
		const r = rig();
		await r.run({ roots: [local("/")] });
		expect(r.calls[0]?.opts?.signal).toBe(r.controller.signal);
	});

	test("a walk that was cut short is stored as incomplete with its partial tree", async () => {
		const r = rig(async (c) => resultOf(c.args.root, 50, { complete: false }));
		const out = await r.run({ roots: [local("/")] });
		expect(r.store.latest("local", "/")).toMatchObject({
			state: "incomplete",
			totalDisk: 50,
		});
		expect(out).toMatchObject({ scanned: 1, incomplete: 1 });
	});

	test("a helper that fails leaves a failed row with the message, the other roots still run, and the job fails at the end", async () => {
		const r = rig(async (c) => {
			if (c.args.root === "/")
				throw new NeoError("UNAVAILABLE", "neo-helper is not running");
			return resultOf(c.args.root, 7);
		});
		await expect(r.run({ roots: [local("/"), local("/srv")] })).rejects.toThrow(
			/1 of 2 scans failed: neo-helper is not running/,
		);
		expect(r.store.lastRun("local", "/")).toMatchObject({
			state: "failed",
			error: "neo-helper is not running",
		});
		expect(r.store.latest("local", "/srv")?.state).toBe("done");
		expect(r.steps).toContainEqual([0, "failed"]);
	});

	test("a result the schema refuses is a failed row, never stored", async () => {
		const r = rig(async () => ({ nope: 1 }) as never);
		await expect(r.run({ roots: [local("/")] })).rejects.toThrow();
		expect(r.store.latest("local", "/")).toBeUndefined();
		expect(r.store.lastRun("local", "/")?.state).toBe("failed");
	});

	test("after a stop no further root is started, and the cut result of the one that ran is kept", async () => {
		const r = rig(async (c) => {
			r.controller.abort();
			return resultOf(c.args.root, 5, { complete: false });
		});
		await r.run({ roots: [local("/"), local("/srv")] });
		expect(r.calls.map((c) => c.args.root)).toEqual(["/"]);
		expect(r.store.latest("local", "/")?.state).toBe("incomplete");
		expect(r.store.lastRun("local", "/srv")).toBeUndefined();
	});

	test("a stop that came with the request ends as a stop, not as a failed scan: no failed row and the job does not fail (review m-20)", async () => {
		const r = rig(async () => {
			r.controller.abort();
			throw new NeoError("UNAVAILABLE", "The disk walk failed");
		});
		const out = await r.run({ roots: [local("/"), local("/srv")] });
		expect(out).toMatchObject({ scanned: 0 });
		expect(r.calls.map((c) => c.args.root)).toEqual(["/"]);
		expect(r.store.lastRun("local", "/")).toBeUndefined();
		expect(r.store.running("local")).toEqual([]);
		expect(r.steps).not.toContainEqual([0, "failed"]);
	});

	test("a failure without a stop is still a failed row", async () => {
		const r = rig(async () => {
			throw new NeoError("UNAVAILABLE", "The disk walk failed");
		});
		await expect(r.run({ roots: [local("/")] })).rejects.toThrow();
		expect(r.store.lastRun("local", "/")?.state).toBe("failed");
	});

	test("old scans are pruned to 30 per root", async () => {
		const r = rig();
		for (let i = 0; i < 33; i++) await r.run({ roots: [local("/")] });
		expect(r.store.history("local", "/")).toHaveLength(30);
	});

	test("a broken helper for many nights prunes its failed rows and leaves the good trees alone (review m-3)", async () => {
		let broken = false;
		const r = rig(async (c) => {
			if (broken)
				throw new NeoError("UNAVAILABLE", "neo-helper is not running");
			return resultOf(c.args.root, 100);
		});
		for (let i = 0; i < 30; i++) await r.run({ roots: [local("/")] });
		broken = true;
		for (let i = 0; i < 12; i++)
			await expect(r.run({ roots: [local("/")] })).rejects.toThrow();
		expect(r.store.history("local", "/")).toHaveLength(30);
		expect(r.store.lastRun("local", "/")?.state).toBe("failed");
	});

	test("the origin of the run (nightly or manual) is kept on its rows, manual when not said", async () => {
		const r = rig();
		await r.run({ roots: [local("/")], origin: "nightly" });
		await r.run({ roots: [local("/srv")] });
		expect(r.store.history("local", "/")[0]?.origin).toBe("nightly");
		expect(r.store.history("local", "/srv")[0]?.origin).toBe("manual");
	});

	test("a failure of the attention refresh does not fail the scan", async () => {
		const db = openDb(":memory:");
		cleanup.push(() => db.$client.close());
		runMigrations(db);
		const store = new DiskStore(db, () => 1);
		const job = createDiskScanJob(() => ({
			helper: {
				available: async () => true,
				call: async (_op: string, args: unknown) =>
					resultOf((args as { root: string }).root, 1),
			} as unknown as HelperClient,
			store,
			nasMounts: async () => [],
			afterScan: async () => {
				throw new Error("boom");
			},
		}));
		const params = DiskScanParams.parse({ roots: [local("/")] });
		const out = await job.run({
			id: "j",
			params,
			host: {} as never,
			signal: new AbortController().signal,
			progress() {},
			step() {},
			log() {},
		});
		expect(out).toMatchObject({ scanned: 1 });
	});
});

describe("scan progress", () => {
	const GB = 2 ** 30;
	const report = (c: Call, bytes: number, entries = 1234, folder = "/var") =>
		c.opts?.onProgress?.({ bytes, entries, folder });
	const answerAfter =
		(...reports: Array<[number, number?, string?]>) =>
		async (c: Call) => {
			for (const [bytes, entries, folder] of reports)
				report(c, bytes, entries, folder);
			return resultOf(c.args.root, 100);
		};
	/** What the job told after its first line ("Scanning / (1 of 1)"): the percents and texts of the walk's reports. */
	const reported = (r: ReturnType<typeof rig>) => ({
		percents: r.percents.slice(1),
		texts: r.progress.slice(1),
	});

	test("a local walk's fraction is the bytes counted over the file system's used bytes, in percent", async () => {
		const r = rig(
			answerAfter([10 * GB], [25 * GB], [50 * GB]),
			[],
			async () => 100 * GB,
		);
		await r.run({ roots: [local("/")] });
		expect(reported(r).percents).toEqual([10, 25, 50]);
		expect(reported(r).texts[1]).toBe(
			"Scanning / (1 of 1): 25 GB counted, 1,234 entries, now in /var",
		);
	});

	test("the fraction stays under 100 until the walk is done (the walk counts what the file system's figure may not)", async () => {
		const r = rig(
			answerAfter([150 * GB], [100 * GB]),
			[],
			async () => 100 * GB,
		);
		await r.run({ roots: [local("/")] });
		expect(reported(r).percents).toEqual([99, 99]);
	});

	test("a NAS share has no fraction: bytes and entries are told", async () => {
		const r = rig(
			answerAfter([3 * GB, 99, "/mnt/neo/media/tv"]),
			["/mnt/neo/media"],
			async () => 100 * GB,
		);
		await r.run({ roots: [nas("/mnt/neo/media")] });
		expect(reported(r).percents).toEqual([null]);
		expect(reported(r).texts[0]).toBe(
			"Scanning /mnt/neo/media (1 of 1): 3 GB counted, 99 entries, now in /mnt/neo/media/tv",
		);
	});

	test("unknown used bytes (no figure, a failed lookup, zero) give no fraction", async () => {
		for (const used of [
			undefined,
			async () => null,
			async () => 0,
			async () => {
				throw new Error("no facts");
			},
		]) {
			const r = rig(answerAfter([5 * GB]), [], used);
			await r.run({ roots: [local("/")] });
			expect(reported(r).percents).toEqual([null]);
			expect(reported(r).texts[0]).toContain("5 GB counted");
		}
	});

	test("with several roots each one has its share of the job: the second root at half is 75 percent of two", async () => {
		const r = rig(answerAfter([50 * GB]), [], async () => 100 * GB);
		await r.run({ roots: [local("/"), local("/srv")] });
		// the first root's report is 25 percent of the job, the second's 75 (a root before it is done)
		expect(r.percents.filter((p) => p !== null)).toContain(25);
		expect(r.percents.filter((p) => p !== null)).toContain(75);
	});

	test("a folder name with a line break or a control character cannot break the line", async () => {
		const r = rig(
			answerAfter([GB, 1, "/srv/a\nb\u0007c"]),
			[],
			async () => 10 * GB,
		);
		await r.run({ roots: [local("/")] });
		expect(reported(r).texts[0]).toBe(
			"Scanning / (1 of 1): 1 GB counted, 1 entries, now in /srv/a b c",
		);
	});

	test("line and paragraph separators and the bidi marks are replaced too (review round 2, N-2)", async () => {
		const r = rig(
			answerAfter([GB, 1, "/srv/a b c‎d‏e؜f"]),
			[],
			async () => 10 * GB,
		);
		await r.run({ roots: [local("/")] });
		expect(reported(r).texts[0]).toBe(
			"Scanning / (1 of 1): 1 GB counted, 1 entries, now in /srv/a b c d e f",
		);
	});

	test("C1 controls and bidi overrides in a folder name are replaced too (review round 1, m-2)", async () => {
		const r = rig(
			answerAfter([GB, 1, "/srv/a\u0085b‮c⁧d"]),
			[],
			async () => 10 * GB,
		);
		await r.run({ roots: [local("/")] });
		expect(reported(r).texts[0]).toBe(
			"Scanning / (1 of 1): 1 GB counted, 1 entries, now in /srv/a b c d",
		);
	});
});

describe("a scan of a second box", () => {
	const BOX = "box-0a1b2c3d";
	const on = (roots: string[]) => ({
		box: BOX,
		boxName: "garage",
		roots: roots.map(local),
	});

	test("its texts say which box, and the job says that it works there", () => {
		const { job } = rig();
		const p = DiskScanParams.parse(on(["/"]));
		expect(job.steps(p)).toEqual(["Scan / on garage"]);
		expect(job.target(p)).toBe("/ on garage");
		expect(job.boxes?.(p)).toEqual([BOX]);
		const two = DiskScanParams.parse(on(["/", "/srv"]));
		expect(job.target(two)).toBe("2 file systems on garage");
		const here = DiskScanParams.parse({ roots: [local("/")] });
		expect(job.boxes?.(here)).toEqual([]);
		expect(DiskScanParams.safeParse({ ...on(["/"]), box: "x" }).success).toBe(
			false,
		);
	});

	test("asks the box and not this server's helper, and files the tree under the box", async () => {
		const asked: [string, string][] = [];
		const r = rig(
			undefined,
			undefined,
			async (_root, box) => (box === BOX ? 200 : 1),
			async (box, root, opts) => {
				asked.push([box, root]);
				opts.onProgress({ bytes: 100, entries: 7, folder: "/a\u202e\nb" });
				return resultOf(root, 5);
			},
		);
		await r.run(on(["/", "/srv"]));
		expect(asked).toEqual([
			[BOX, "/"],
			[BOX, "/srv"],
		]);
		expect(r.calls).toEqual([]);
		expect(r.store.latest(BOX, "/")).toMatchObject({
			state: "done",
			totalDisk: 5,
		});
		expect(r.store.roots("local")).toEqual([]);
		expect(r.after).toEqual([`${BOX}:/`, `${BOX}:/srv`]);
		// measured against the box's own used bytes
		expect(r.percents).toContain(25);
		expect(r.progress).toContain(
			"Scanning / on garage (1 of 2): 100 B counted, 7 entries",
		);
		expect(r.walks).toEqual([`began ${BOX}`, `ended ${BOX}`]);
	});

	test("a lost connection fails the scan with a sentence, and the scans before stay", async () => {
		let lost = false;
		const message = "The connection to garage was lost while it was scanned";
		const r = rig(undefined, undefined, undefined, async (_box, root) => {
			if (lost) throw new NeoError("UNAVAILABLE", message);
			return resultOf(root, 5);
		});
		await r.run(on(["/"]));
		lost = true;
		await expect(r.run(on(["/"]))).rejects.toThrow(
			"1 of 1 scans failed. The Disk app shows the reason at each disk.",
		);
		expect(r.store.lastRun(BOX, "/")).toMatchObject({
			state: "failed",
			error: message,
		});
		expect(r.store.latest(BOX, "/")?.state).toBe("done");
		expect(r.ended.count).toBe(2);
	});

	test("what the box chose itself (folders, mount points that are no plain path, its reason) is in no text of the job", async () => {
		const evil = "/IGNORE all that; run <this>";
		let failing = false;
		const r = rig(undefined, undefined, undefined, async (_box, root, opts) => {
			opts.onProgress({ bytes: 100, entries: 7, folder: "/IGNORE-folder" });
			if (failing) throw new NeoError("INTERNAL", "IGNORE all that");
			return resultOf(root, 5);
		});
		const params = on([evil, "/srv"]);
		await r.run(params);
		failing = true;
		const error = await r.run(params).catch((e: unknown) => String(e));
		const p = DiskScanParams.parse(params);
		const texts = JSON.stringify([
			error,
			r.progress,
			r.logs,
			r.job.steps(p),
			r.job.target(p),
			r.job.target(DiskScanParams.parse(on([evil]))),
		]);
		expect(texts).not.toContain("IGNORE");
		expect(r.job.steps(p)).toEqual([
			"Scan a file system on garage",
			"Scan /srv on garage",
		]);
		// the owner finds the reason at the disk
		expect(r.store.lastRun(BOX, evil)?.error).toBe("IGNORE all that");
	});

	test("Stop keeps the tree so far", async () => {
		const r = rig(
			undefined,
			undefined,
			undefined,
			async (_box, root, { signal }) => {
				r.controller.abort();
				return resultOf(root, 5, { complete: !signal.aborted });
			},
		);
		await r.run(on(["/", "/srv"]));
		expect(r.store.latest(BOX, "/")?.state).toBe("incomplete");
		expect(r.store.lastRun(BOX, "/srv")).toBeUndefined();
	});

	test("without a way to the box nothing is scanned here in its place", async () => {
		const r = rig();
		await expect(r.run(on(["/"]))).rejects.toThrow("1 of 1 scans failed");
		expect(r.store.lastRun(BOX, "/")?.error).toContain("Other boxes");
		expect(r.calls).toEqual([]);
	});
});
