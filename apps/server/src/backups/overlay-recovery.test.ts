import { describe, expect, test } from "vitest";
import {
	type OverlayRecoveryDeps,
	recoverBackupOverlays,
} from "./overlay-recovery.js";

type Found = { id: string; volume: string | null; machine: string | null };
const HOUR = 3_600_000;

const layer = (machine: string | null, id: string, disk = "disk0"): Found => ({
	id,
	machine,
	volume: `${machine ?? "gone"}-${disk}.neo-bk-${id}.qcow2`,
});

function world(
	found: Found[],
	opts: {
		jobs?: Record<string, string>;
		busy?: string[];
		fails?: string[];
		/** What the driver says of a layer nobody uses; default: it is empty, and goes when asked. */
		says?: () => "data" | "used" | "busy" | "empty";
		/** What a merge changes in the pool. */
		onEnd?: () => void;
		stopping?: () => boolean;
	} = {},
) {
	const calls: string[] = [];
	const clock = { now: 1_000_000 };
	const deps: OverlayRecoveryDeps = {
		clock: () => clock.now,
		unused: new Map(),
		driver: {
			backupOverlays: async () => found,
			endBackupSnapshot: async (machine, id) => {
				calls.push(`end ${machine} ${id}`);
				if (opts.fails?.includes(machine)) throw new Error("block job failed");
				opts.onEnd?.();
				return "merged";
			},
			removeBackupLayer: async (volume, { remove }) => {
				calls.push(`${remove ? "remove" : "look"} ${volume}`);
				const said = opts.says?.() ?? "empty";
				return said === "empty" && remove ? "removed" : said;
			},
		},
		jobs: {
			get: ((id: string) => {
				const state = opts.jobs?.[id];
				return state ? { state } : null;
			}) as never,
		},
		hold: async (machine) => {
			if (opts.busy?.includes(machine)) return null;
			calls.push(`hold ${machine}`);
			return () => calls.push(`release ${machine}`);
		},
		log: () => {},
		...(opts.stopping ? { stopping: opts.stopping } : {}),
	};
	return {
		calls,
		clock,
		unused: deps.unused,
		run: () => recoverBackupOverlays(deps),
	};
}

describe("recoverBackupOverlays", () => {
	test("a stop that arrives while the machine is being taken starts no merge, and the machine is let go", async () => {
		let asked = 0;
		// asked before the layer: not yet; asked again once the machine is held: the stop has come
		const w = world(
			[layer("web", "aaaaaaaaaaaa"), layer("db", "bbbbbbbbbbbb")],
			{ stopping: () => ++asked > 1 },
		);
		expect((await w.run()).merged).toEqual([]);
		expect(w.calls).toEqual(["hold web", "release web"]);
	});

	test("once neod is stopping, no further merge or removal is started", async () => {
		let stopping = false;
		const w = world(
			[
				layer("web", "aaaaaaaaaaaa"),
				layer("db", "bbbbbbbbbbbb"),
				layer(null, "cccccccccccc"),
			],
			{
				stopping: () => stopping,
				onEnd: () => {
					stopping = true;
				},
			},
		);
		const out = await w.run();
		// the merge that was running is finished with; the next start does the rest
		expect(out.merged).toEqual(["web"]);
		expect(w.calls).toEqual([
			"hold web",
			"end web aaaaaaaaaaaa",
			"release web",
		]);
	});

	test("the layer of a job that still runs is left alone", async () => {
		for (const state of ["queued", "running"]) {
			const w = world(
				[layer("web", "aaaaaaaaaaaa"), layer(null, "aaaaaaaaaaaa")],
				{
					jobs: { aaaaaaaaaaaa: state },
				},
			);
			expect(await w.run()).toEqual({
				merged: [],
				failed: [],
				skipped: [],
				kept: [],
				unread: [],
			});
			expect(w.calls).toEqual([]);
		}
	});

	test("a job that is over, or that nobody knows: the machine is held and merged, once for all its disks", async () => {
		const w = world(
			[
				layer("web", "aaaaaaaaaaaa"),
				layer("web", "aaaaaaaaaaaa", "disk1"),
				layer("db", "bbbbbbbbbbbb"),
			],
			{ jobs: { aaaaaaaaaaaa: "failed" } },
		);
		expect(await w.run()).toEqual({
			merged: ["web", "db"],
			failed: [],
			skipped: [],
			kept: [],
			unread: [],
		});
		expect(w.calls).toEqual([
			"hold web",
			"end web aaaaaaaaaaaa",
			"release web",
			"hold db",
			"end db bbbbbbbbbbbb",
			"release db",
		]);
	});

	const stray = "gone-disk0.neo-bk-aaaaaaaaaaaa.qcow2";

	test("a layer that no machine uses is removed only by a round an hour after the first that found it so", async () => {
		const w = world([layer(null, "aaaaaaaaaaaa")]);
		await w.run();
		// another round soon after (a failed job, a start) does not count
		w.clock.now += 10 * 60_000;
		await w.run();
		expect(w.calls).toEqual([`look ${stray}`, `look ${stray}`]);
		w.clock.now += HOUR;
		await w.run();
		expect(w.calls.at(-1)).toBe(`remove ${stray}`);
		expect(w.unused.size).toBe(0);
	});

	test.each(["used", "busy"] as const)(
		"one that was %s in between starts over",
		async (meanwhile) => {
			const said: ("empty" | "used" | "busy")[] = ["empty", meanwhile, "empty"];
			const w = world([layer(null, "aaaaaaaaaaaa")], {
				says: () => said.shift() ?? "empty",
			});
			await w.run();
			w.clock.now += HOUR;
			await w.run();
			w.clock.now += HOUR;
			await w.run();
			expect(w.calls).toEqual([
				`look ${stray}`,
				`remove ${stray}`,
				`look ${stray}`,
			]);
		},
	);

	test("one that holds data is kept and named, round after round", async () => {
		const w = world([layer(null, "aaaaaaaaaaaa")], { says: () => "data" });
		expect((await w.run()).kept).toEqual([stray]);
		w.clock.now += HOUR;
		expect((await w.run()).kept).toEqual([stray]);
		expect(w.calls).toEqual([`look ${stray}`, `look ${stray}`]);
	});

	// two disks, the first merged before the second failed: its layer is judged before the merge that takes it away
	test("one that the merge of the same round removes is not named as kept", async () => {
		const found = [
			layer(null, "aaaaaaaaaaaa"),
			layer("web", "aaaaaaaaaaaa", "disk1"),
		];
		const w = world(found, {
			says: () => "data",
			onEnd: () => found.splice(0),
		});
		const out = await w.run();
		expect(out.merged).toEqual(["web"]);
		expect(out.kept).toEqual([]);
	});

	test("a machine a merge of was not finished for is ended, also without a layer", async () => {
		const w = world([{ id: "aaaaaaaaaaaa", volume: null, machine: "web" }]);
		await w.run();
		expect(w.calls).toEqual([
			"hold web",
			"end web aaaaaaaaaaaa",
			"release web",
		]);
	});

	test("a machine that is busy is left for the next round, not counted as failed", async () => {
		const w = world([layer("web", "aaaaaaaaaaaa")], { busy: ["web"] });
		expect(await w.run()).toEqual({
			merged: [],
			failed: [],
			skipped: ["web"],
			kept: [],
			unread: [],
		});
		expect(w.calls).toEqual([]);
	});

	test("a merge that fails is reported with its reason, the machine is released, and the others go on", async () => {
		const w = world(
			[layer("web", "aaaaaaaaaaaa"), layer("db", "bbbbbbbbbbbb")],
			{ fails: ["web"] },
		);
		expect(await w.run()).toEqual({
			merged: ["db"],
			failed: [{ machine: "web", reason: "block job failed" }],
			skipped: [],
			kept: [],
			unread: [],
		});
		expect(w.calls).toContain("release web");
	});
});
