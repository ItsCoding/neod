import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	countContainers,
	NasWanted,
	NasWatch,
} from "../../stacks/nas-watch.js";
import { StorageGates } from "../../stacks/storage-gate.js";
import { createBlockGate } from "../data-disks/gate.js";
import { type Rig, storeRig } from "./rig.js";

// Docker's images and the data of an app on one disk. When that comes back two things of neod act on it: the store starts Docker, and
// the watch of the data disks starts what waited. Between them each app is started once.

let rig: Rig;
beforeEach(() => {
	rig = storeRig();
	const store = rig.host.stores.get("system");
	if (!store) throw new Error("no store");
	rig.host.stores.set("disk1", store);
	rig.host.stores.delete("system");
	rig.host.place = "disk1";
});
afterEach(() => rig.close());

/** The stack `shop` (web, which Docker starts itself, and db, which it does not) with a folder on the disk. */
const watchOf = () => {
	const { host } = rig;
	const ups: string[] = [];
	/** What each container went through: how often it went from off to running. */
	const starts = new Map<string, number>();
	let ran = new Set(host.up2());
	const count = () => {
		const now = new Set(host.up2());
		for (const name of now)
			if (!ran.has(name)) starts.set(name, (starts.get(name) ?? 0) + 1);
		ran = now;
	};
	const clock = () => rig.now.value;
	const gates = new StorageGates();
	gates.register(
		"block",
		createBlockGate(
			() => ({
				ensureMounted: async () => "/srv/disks/disk1",
				lookAt: async () => host.now(),
				about: () => null,
			}),
			clock,
		),
	);
	const watch = new NasWatch({
		gates,
		wanted: new NasWanted(rig.db, clock),
		clock,
		onError: () => {},
		host: {
			stacks: () => [{ id: "id1", name: "shop" }],
			depsOf: async () => [{ kind: "block", slot: "disk1" }],
			containers: async (name) =>
				countContainers(
					(await host.docker.containers({ all: true })).filter(
						(c) => c.project === name,
					),
				),
			busy: () => false,
			// `docker compose up`: what runs is left alone
			up: async (name) => {
				ups.push(name);
				for (const c of host.containers)
					if (c.project === name && c.state !== "running") c.state = "running";
				count();
			},
			stop: async () => {},
		},
	});
	return { watch, ups, starts, count };
};

describe("Docker's images and an app's data on the same disk", () => {
	test.each(["store first", "watch first", "at once"] as const)(
		"the disk comes back: each app is started once (%s)",
		async (order) => {
			const { host } = rig;
			const store = rig.neod();
			const { watch, ups, starts, count } = watchOf();
			const pass = async () => {
				if (order === "at once")
					await Promise.all([store.tick(), watch.tick()]);
				else if (order === "store first") {
					await store.tick();
					await watch.tick();
				} else {
					await watch.tick();
					await store.tick();
				}
				count();
			};
			await pass();
			expect(ups).toEqual([]);

			// pulled out: Docker goes with it, and every app
			host.here = false;
			host.ops["docker.store.stop"]?.({ place: "disk1" });
			host.held = false;
			for (let i = 0; i < 3; i += 1) await pass();
			expect(host.running).toBe(false);
			expect(ups).toEqual([]);

			// back: not at once, and then once
			host.here = true;
			host.readyAt = rig.now.value;
			await pass();
			expect(host.up2()).toEqual([]);
			for (let i = 0; i < 6; i += 1) {
				rig.now.value += 31_000;
				await pass();
			}
			expect(host.running).toBe(true);
			expect(host.up2()).toEqual(expect.arrayContaining(["web", "db"]));
			// web by Docker itself, db by the watch, neither a second time
			expect(Object.fromEntries(starts)).toEqual({ web: 1, db: 1 });
			expect(ups).toEqual(["shop"]);
			expect(host.calls.filter((c) => c.startsWith("start "))).toEqual([]);
			expect(host.wrong).toEqual([]);
		},
	);

	test("a disk that went right after a move, with apps still to be started: also once", async () => {
		const { host } = rig;
		const store = rig.neod();
		const { watch, starts, count } = watchOf();
		await watch.tick();
		// what the move had not started yet when the disk went
		store.notes.change({ again: ["a1", "b2", "d4"] });
		host.ops["docker.store.stop"]?.({ place: "disk1" });
		host.held = false;
		count();
		host.readyAt = rig.now.value;
		for (let i = 0; i < 5; i += 1) {
			rig.now.value += 31_000;
			await store.tick();
			count();
			await watch.tick();
			count();
		}
		expect(Object.fromEntries(starts)).toEqual({ web: 1, db: 1, scratch: 1 });
	});
});
