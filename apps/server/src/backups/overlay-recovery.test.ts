import { describe, expect, test } from "vitest";
import {
	type OverlayRecoveryDeps,
	recoverBackupOverlays,
} from "./overlay-recovery.js";

type Found = { id: string; volume: string; machine: string | null };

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
	} = {},
) {
	const calls: string[] = [];
	const deps: OverlayRecoveryDeps = {
		driver: {
			backupOverlays: async () => found,
			endBackupSnapshot: async (machine, id) => {
				calls.push(`end ${machine} ${id}`);
				if (opts.fails?.includes(machine)) throw new Error("block job failed");
				return "merged";
			},
			deleteVolume: async (pool, volume) => {
				calls.push(`delete ${pool} ${volume}`);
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
	};
	return { calls, run: () => recoverBackupOverlays(deps) };
}

describe("recoverBackupOverlays", () => {
	test("the layer of a job that still runs is left alone", async () => {
		for (const state of ["queued", "running"]) {
			const w = world(
				[layer("web", "aaaaaaaaaaaa"), layer(null, "aaaaaaaaaaaa")],
				{
					jobs: { aaaaaaaaaaaa: state },
				},
			);
			expect(await w.run()).toEqual({ merged: [], failed: [], skipped: [] });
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

	test("a layer that no machine uses is deleted", async () => {
		const w = world([layer(null, "aaaaaaaaaaaa")]);
		await w.run();
		expect(w.calls).toEqual([
			"delete neo-vms gone-disk0.neo-bk-aaaaaaaaaaaa.qcow2",
		]);
	});

	test("a machine that is busy is left for the next round, not counted as failed", async () => {
		const w = world([layer("web", "aaaaaaaaaaaa")], { busy: ["web"] });
		expect(await w.run()).toEqual({
			merged: [],
			failed: [],
			skipped: ["web"],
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
		});
		expect(w.calls).toContain("release web");
	});
});
