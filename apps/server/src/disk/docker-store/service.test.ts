import type { DockerPlace } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Cut, GB, type Rig, storeRig } from "./rig.js";

// The move of Docker's images, there and back, and every place it can be cut at.

let rig: Rig;
beforeEach(() => {
	rig = storeRig();
});
afterEach(() => rig.close());

const BEFORE = ["web", "db", "scratch"];

/** What has to be true whenever nothing is under way any more. */
const settled = (at: DockerPlace) => {
	const { host } = rig;
	expect(host.wrong).toEqual([]);
	expect(host.place).toBe(at);
	expect(host.running).toBe(true);
	expect(host.held).toBe(false);
	expect(host.up2()).toEqual(BEFORE);
	expect([...host.stores.values()].every((copy) => copy.whole)).toBe(true);
};

/** The other way: the images lie on the disk, and the old copy is gone. */
const onDisk = () => {
	const { host } = rig;
	const store = host.stores.get("system");
	if (!store) throw new Error("no store");
	host.stores.set("disk1", store);
	host.stores.delete("system");
	host.place = "disk1";
};
const BACK = {
	from: "disk1",
	to: "system",
	fromName: "Media",
	toName: "System disk",
} as const;

describe("a move", () => {
	test("stops, copies, switches, starts, and has everything again; the old copy stays", async () => {
		const store = rig.neod();
		await rig.run(store);
		settled("disk1");
		expect(rig.host.calls.filter((c) => c.startsWith("docker."))).toEqual([
			"docker.store.status",
			"docker.store.measure",
			"docker.store.stop",
			"docker.store.copy",
			"docker.store.switch",
			"docker.store.status",
			"docker.store.discard",
			"docker.store.start",
			"docker.store.status",
		]);
		expect([...rig.host.stores.keys()].sort()).toEqual(["disk1", "system"]);
		expect(store.notes.read().move).toBe(null);
		expect(rig.lines.join("\n")).toContain("until you delete it");
	});

	test("the other way is the same", async () => {
		onDisk();
		await rig.run(rig.neod(), BACK);
		settled("system");
		expect([...rig.host.stores.keys()].sort()).toEqual(["disk1", "system"]);
	});

	test("what the owner had stopped by hand is off afterwards, also when Docker starts it", async () => {
		const idle = rig.host.containers.find((c) => c.name === "idle");
		if (idle) idle.exitCode = 137;
		await rig.run(rig.neod());
		settled("disk1");
	});

	test.each([
		["an app that does not start there", { at: "disk1", id: "b2" } as const],
		["an image that is missing there", null],
	])("%s: back to the old place, and the job says why", async (_, broken) => {
		rig.host.broken = broken;
		rig.host.loses = broken === null;
		await expect(rig.run(rig.neod())).rejects.toThrow(
			broken ? /db did not start again/ : /1 images are missing/,
		);
		settled("system");
	});

	test("the disk goes right after the switch: it stays there and waits, for the copy on it may be the newer one", async () => {
		const { host } = rig;
		const start = host.ops["docker.store.start"];
		host.ops["docker.store.start"] = (args) => {
			host.here = false;
			return start?.(args);
		};
		const store = rig.neod();
		await rig.run(store);
		expect(host.place).toBe("disk1");
		expect(host.running).toBe(false);
		expect(host.wrong).toEqual([]);
		// ... and once it is back everything runs again
		host.here = true;
		host.readyAt = rig.now.value;
		rig.now.value += 60_000;
		if (start) host.ops["docker.store.start"] = start;
		await store.tick();
		settled("disk1");
		expect(store.notes.read().again).toEqual([]);
	});

	test("stopped by the owner while it copies: everything is as it was, with no part left", async () => {
		const stop = new AbortController();
		const { host } = rig;
		const copy = host.ops["docker.store.copy"];
		host.ops["docker.store.copy"] = (args, opts) => {
			stop.abort();
			return copy?.(args, { ...opts, signal: stop.signal });
		};
		await expect(rig.run(rig.neod(), {}, stop.signal)).rejects.toThrow(
			/where they were/,
		);
		settled("system");
		expect([...host.stores.keys()]).toEqual(["system"]);
	});

	test("no room, found while every app still runs", async () => {
		rig.host.free = 130 * GB;
		await expect(rig.run(rig.neod())).rejects.toThrow(/not enough room/);
		expect(rig.host.calls).not.toContain("docker.store.stop");
		settled("system");
	});
});

describe("neod is killed in the middle", () => {
	for (const [name, params, to] of [
		["to the disk", {}, "disk1"],
		["back to the system", BACK, "system"],
	] as const)
		for (const after of [false, true])
			test(`${name}, ${after ? "after" : "before"} each thing it asks of the host: the next start settles it`, async () => {
				const seen = new Set<string>();
				for (let at = 1; ; at++) {
					rig.close();
					rig = storeRig();
					if (to === "system") onDisk();
					const first = rig.neod({ at, after });
					await rig.run(first, params).catch((error) => {
						// settling is refused too once neod is dead
						if (!(error instanceof Cut) && !/^Cut|$/.test(String(error)))
							throw error;
					});
					if (!first.reached) {
						expect(at).toBeGreaterThan(12);
						break;
					}
					const cutAt = rig.host.calls.at(-1) ?? "";
					const second = rig.neod();
					await second.tick();
					const { host } = rig;
					expect(second.notes.read().move, `${at} ${cutAt}`).toBe(null);
					expect(["system", "disk1"]).toContain(host.place);
					settled(host.place);
					seen.add(`${cutAt} ${host.place}`);
				}
				const from = to === "disk1" ? "system" : "disk1";
				// before the switch it is the old place, from the switch on the new one
				expect(seen).toContain(`docker.store.stop ${from}`);
				expect(seen).toContain(`docker.store.copy ${from}`);
				expect(seen).toContain(`docker.store.switch ${after ? to : from}`);
				expect(seen).toContain(`docker.store.start ${to}`);
			});

	test("killed again and again while it settles: it still ends", async () => {
		await rig.run(rig.neod({ at: 6, after: true })).catch(() => {});
		for (let at = 1; at < 12; at++) {
			const next = rig.neod({ at, after: true });
			await next.tick();
			if (!next.reached) break;
		}
		await rig.neod().tick();
		settled(rig.host.place);
	});
});

test("Docker does not come up again after a move that failed: neod says so, tries again, and starts what ran", async () => {
	const { host } = rig;
	host.ops["docker.store.copy"] = () => {
		throw new Error("no room");
	};
	const start = host.ops["docker.store.start"];
	host.ops["docker.store.start"] = () => {
		throw new Error("the helper does not answer");
	};
	const store = rig.neod();
	await expect(rig.run(store)).rejects.toThrow(/no room.*does not answer/);
	await store.tick();
	expect(host.running).toBe(false);
	expect(store.attention()).toMatchObject([
		{ id: "docker-store-stopped", level: "error" },
	]);
	if (start) host.ops["docker.store.start"] = start;
	await store.tick();
	settled("system");
	expect(store.attention()).toEqual([]);
	// one the owner stops later stays stopped
	host.running = false;
	await store.tick();
	expect(host.running).toBe(false);
});

test("with the images on the system disk the host is asked once, not every half minute", async () => {
	const store = rig.neod();
	await store.tick();
	await store.tick();
	await store.tick();
	expect(rig.host.calls).toEqual(["docker.store.status"]);
});

describe("while Docker cannot run", () => {
	test("the disk is away: everything that asks gets the same reason, and so does Home", async () => {
		onDisk();
		const { host } = rig;
		host.here = false;
		host.running = false;
		const store = rig.neod();
		await store.tick();
		expect(store.held()).toBe(
			"The disk Media is not connected. Docker's images are on it, so Docker does not run",
		);
		expect(store.attention()).toMatchObject([
			{ id: "docker-store-away", level: "error" },
		]);
		expect(await store.keptOn("disk1")).toEqual(["Docker's images"]);
		expect(await store.keptOn("disk2")).toEqual([]);
		// back for half a minute: started
		host.here = true;
		host.readyAt = rig.now.value;
		await store.tick();
		expect(host.running).toBe(false);
		rig.now.value += 31_000;
		await store.tick();
		expect(host.running).toBe(true);
		expect(store.held()).toBe(null);
		expect(store.attention()).toEqual([]);
	});

	test("the system disk again, with the copy that fits: nothing is made again", async () => {
		onDisk();
		const { host } = rig;
		host.stores.set("system", { whole: true, containers: [], images: [] });
		host.here = false;
		host.running = false;
		const store = rig.neod();
		await store.tick();
		expect((await store.view()).loss).toMatchObject({ oldCopy: true });
		expect(await store.useSystem()).toEqual({ used: "old", stacks: 0 });
		expect(host.place).toBe("system");
		expect(rig.made).toEqual([]);
	});

	test("the system disk again, empty: the page names what is lost, and the stacks are made again as they were", async () => {
		onDisk();
		const { host } = rig;
		host.oldFits = false;
		const store = rig.neod();
		// what Docker had is remembered while it can be asked
		await store.tick();
		host.here = false;
		host.running = false;
		await store.tick();
		expect((await store.view()).loss).toEqual({
			oldCopy: false,
			builtHere: ["local/1:latest", "local/2:latest"],
			byHand: ["scratch"],
		});
		expect(await store.useSystem()).toEqual({ used: "empty", stacks: 2 });
		expect(rig.made).toEqual([
			["shop", "started"],
			["tools", "stopped"],
		]);
		expect(store.notes.read().remake).toEqual([]);
	});

	test("killed right after the system disk is chosen: Docker and the stacks come at the next start", async () => {
		onDisk();
		const { host } = rig;
		host.oldFits = false;
		await rig.neod().tick();
		host.here = false;
		host.running = false;
		const store = rig.neod();
		await store.tick();
		const start = host.ops["docker.store.start"];
		host.ops["docker.store.start"] = () => {
			throw new Cut();
		};
		await expect(store.useSystem()).rejects.toThrow();
		if (start) host.ops["docker.store.start"] = start;
		await rig.neod().tick();
		expect(host.running).toBe(true);
		expect(rig.made.map(([name]) => name)).toEqual(["shop", "tools"]);
	});
});

describe("what is refused while every app still runs", () => {
	test.each([
		[
			"the older image store",
			() => (rig.host.driver = "overlay2"),
			/older store/,
		],
		[
			"a host it cannot be done on",
			() => (rig.host.problem = "live-restore"),
			/live-restore/,
		],
		["no room", () => (rig.host.free = 100 * GB), /not enough room/],
		[
			"a copy that is still there",
			() =>
				rig.host.stores.set("disk1", {
					whole: true,
					containers: [],
					images: [],
				}),
			/older copy/,
		],
		["the disk is away", () => (rig.host.here = false), /not connected/],
		[
			"another job with Docker",
			() => rig.jobs.active.push({ id: "x", kind: "stack.deploy", params: {} }),
			/Another job/,
		],
	])("%s", async (_, change, says) => {
		change();
		const store = rig.neod();
		await store.view();
		// the size is measured in the background, for the page
		await new Promise((resolve) => setTimeout(resolve, 5));
		await expect(store.move("disk1")).rejects.toThrow(says as RegExp);
		expect(rig.host.calls).not.toContain("docker.store.stop");
		settled("system");
	});

	test("the disk the images are on already, and one there is not", async () => {
		const store = rig.neod();
		await expect(store.move("system")).rejects.toThrow(/already/);
		await expect(store.move("disk5")).rejects.toThrow(/no data disk/);
	});

	test("the disks of a move are in use, both of them", async () => {
		await rig.run(rig.neod({ at: 6, after: false })).catch(() => {});
		expect(await rig.neod().usedBy("disk1")).toEqual([
			"a move of Docker's images",
		]);
	});
});

describe("asked at the server's own shell", () => {
	const ask = (to: DockerPlace) =>
		rig
			.neod()
			.notes.change({ wanted: { to, at: rig.now.value, answer: null } });

	test("the running neod starts the job and answers", async () => {
		ask("disk1");
		const store = rig.neod();
		await store.tick();
		expect(store.notes.read().wanted?.answer?.ok).toBe(true);
		expect(rig.jobs.active).toMatchObject([{ kind: "docker.images-move" }]);
	});
	test("without the disk it goes back to the system disk", async () => {
		onDisk();
		rig.host.here = false;
		rig.host.running = false;
		rig.host.oldFits = false;
		ask("system");
		const store = rig.neod();
		await store.tick();
		expect(store.notes.read().wanted?.answer?.ok).toBe(true);
		expect(rig.host.place).toBe("system");
	});
	test("one nobody waits for any more is not begun", async () => {
		ask("disk1");
		rig.now.value += 200_000;
		const store = rig.neod();
		await store.tick();
		expect(store.notes.read().wanted?.answer).toMatchObject({ ok: false });
		expect(rig.jobs.active).toEqual([]);
	});
});
