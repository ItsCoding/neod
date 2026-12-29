import { type DockerPlace, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DiskRooms } from "../../machines/rooms.js";
import { Cut, GB, JOB, type Rig, storeRig } from "./rig.js";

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
			"docker.store.discard",
			"docker.store.measure",
			"docker.store.stop",
			"docker.store.copy",
			"docker.store.switch",
			"docker.store.status",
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
			broken
				? /db \(shop\) did not start again: exec format error/
				: /1 images are missing/,
		);
		settled("system");
		// not before a second try
		const starts = rig.host.calls.filter((c) => c === "docker.store.start");
		expect(starts).toHaveLength(3);
	});

	test("an app that needs a second try is no reason to go back", async () => {
		rig.host.broken = { at: "disk1", id: "b2", times: 1 };
		await rig.run(rig.neod());
		settled("disk1");
		expect(rig.lines.join("\n")).toMatch(
			/db \(shop\) did not start again: exec format error: trying it once more/,
		);
	});

	test.each([
		["restarted all the time", { state: "restarting" }],
		["was unhealthy", { health: "unhealthy" }],
		[
			"had restarted minutes before",
			{ restartCount: 3, startedAt: 1_800_000_000_000 - 60_000 },
		],
	])(
		"an app that %s before the move does not decide about it",
		async (_, was) => {
			const { host } = rig;
			Object.assign(host.containers.find((c) => c.id === "b2") ?? {}, was);
			host.broken = { at: "disk1", id: "b2" };
			await rig.run(rig.neod());
			expect(host.place).toBe("disk1");
			expect(host.up2()).toEqual(["web", "scratch"]);
			// it was told to start all the same
			expect(host.calls).toContain("start b2");
		},
	);

	test("one that restarted long ago counts like any other", async () => {
		Object.assign(rig.host.containers.find((c) => c.id === "b2") ?? {}, {
			restartCount: 3,
		});
		rig.host.broken = { at: "disk1", id: "b2" };
		await expect(rig.run(rig.neod())).rejects.toThrow(/did not start again/);
		settled("system");
	});

	test("one of `docker compose run --rm` is gone when Docker stops: that is no reason to go back", async () => {
		const { host } = rig;
		const [web] = host.containers;
		if (web)
			host.containers.push({
				...web,
				id: "e5",
				name: "shop-run-1",
				autoRemove: true,
			});
		await rig.run(rig.neod());
		settled("disk1");
		expect(rig.lines.join("\n")).toContain("shop-run-1 (shop) was removed");
	});

	test("back again also when an app made a container in between: the host is told that it is the same move", async () => {
		const { host } = rig;
		host.broken = { at: "disk1", id: "b2" };
		const args: unknown[] = [];
		const change = host.ops["docker.store.switch"];
		host.ops["docker.store.switch"] = (a) => {
			args.push(a);
			return change?.(a);
		};
		await expect(rig.run(rig.neod())).rejects.toThrow();
		expect(args).toEqual([{ place: "disk1" }, { place: "system", undo: true }]);
	});

	test.each([
		["fails", () => new NeoError("UNAVAILABLE", "I/O error")],
		["is stopped by the owner", () => new NeoError("CONFLICT", "stopped")],
	])(
		"the copy %s on a disk that can only be read now: Docker runs again, and what is left is tried later",
		async (_, error) => {
			const { host } = rig;
			host.ops["docker.store.copy"] = () => {
				host.stores.set("disk1", { whole: false, containers: [], images: [] });
				host.stuck = true;
				throw error();
			};
			const store = rig.neod();
			await expect(rig.run(store)).rejects.toThrow(/apps run again/);
			expect(host.running).toBe(true);
			expect(host.held).toBe(false);
			expect(host.up2()).toEqual(BEFORE);
			expect(host.wrong).toEqual([]);
			expect(store.notes.read()).toMatchObject({ move: null, tidy: true });
			const discards = () =>
				host.calls.filter((c) => c === "docker.store.discard").length;
			const before = discards();
			await store.tick();
			await store.tidy();
			expect(rig.lines.join("\n")).toMatch(/could not be deleted yet/);
			// not every half minute
			await store.tick();
			expect(discards()).toBe(before + 1);
			// the next move does not stop an app for a disk it cannot clean
			await expect(rig.run(store)).rejects.toThrow(/only be read/);
			expect(host.running).toBe(true);
			host.stuck = false;
			rig.now.value += 11 * 60_000;
			await store.tick();
			await store.tidy();
			expect(store.notes.read().tidy).toBe(false);
			settled("system");
		},
	);

	test("a broken disk that is no part of it does not stop a move", async () => {
		onDisk();
		const { host } = rig;
		host.deadDisk2 = true;
		const store = rig.neod();
		store.notes.change({ tidy: true });
		await rig.run(store, BACK);
		expect(host.place).toBe("system");
		expect(host.up2()).toEqual(BEFORE);
		expect(host.wrong).toEqual([]);
		expect(rig.lines.join("\n")).toMatch(/left on disk2 could not be deleted/);
		// and it is still to be done
		expect(store.notes.read().tidy).toBe(true);
	});

	test("while an earlier rest is deleted the apps and neod's own work go on, and it can be stopped", async () => {
		const { host } = rig;
		const store = rig.neod();
		rig.jobs.active.push({ id: JOB, kind: "docker.images-move", params: {} });
		const stop = new AbortController();
		let held: string | null = "not asked";
		host.ops["docker.store.discard"] = (_, opts) => {
			held = store.held();
			stop.abort();
			opts?.signal?.throwIfAborted();
			return { ok: true };
		};
		await expect(rig.run(store, {}, stop.signal)).rejects.toThrow(/abort/i);
		expect(held).toBe(null);
		expect(store.held()).toMatch(/being moved/);
		expect(host.calls).not.toContain("docker.store.stop");
	});

	test("work with Docker that began meanwhile goes first", async () => {
		const { host } = rig;
		host.ops["docker.store.discard"] = () => {
			rig.jobs.active.push({ id: "x", kind: "volume.backup", params: {} });
			return { ok: true };
		};
		await expect(rig.run(rig.neod())).rejects.toThrow(/Another job/);
		expect(host.calls).not.toContain("docker.store.stop");
	});

	test("an app that runs at the first look and has fallen over at the second does not run", async () => {
		rig.host.falls = { id: "a1", times: 1000 };
		await expect(rig.run(rig.neod())).rejects.toThrow(
			/web \(shop\) did not start again: it ended with code 1/,
		);
		settled("system");
	});

	test("one that Docker restarts again and again is not taken for one that runs", async () => {
		const { host } = rig;
		const list = host.docker.containers.bind(host.docker);
		host.docker.containers = async (filter) => {
			if (host.place === "disk1")
				for (const c of host.containers) if (c.id === "a1") c.restartCount += 1;
			return list(filter);
		};
		await expect(rig.run(rig.neod())).rejects.toThrow(
			/web \(shop\) did not start again: it stops and restarts/,
		);
		settled("system");
	});

	test("a removal that takes an hour keeps nothing else waiting", async () => {
		const { host } = rig;
		const store = rig.neod();
		store.notes.change({ tidy: true });
		let end = () => {};
		host.ops["docker.store.discard"] = () =>
			new Promise<{ ok: true }>((resolve) => {
				end = () => resolve({ ok: true });
			});
		await store.tick();
		expect(store.held()).toBe(null);
		expect(store.work()).toBe(null);
		await expect(store.move("disk1")).rejects.toThrow(/still deletes/);
		end();
		await store.tidy();
		await store.move("disk1");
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
		const store = rig.neod();
		await expect(rig.run(store, {}, stop.signal)).rejects.toThrow(
			/where they were/,
		);
		expect(host.up2()).toEqual(BEFORE);
		await store.tidy();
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

describe("the room other work was promised on the same disk", () => {
	test("counts, before anything is stopped, and the sentence says to wait", async () => {
		rig.rooms = new DiskRooms((path) => path);
		const { bytes } = rig.host;
		rig.host.free = 100 * GB + bytes + GB;
		const release = rig.rooms.hold("/srv/disks/disk1", 2 * GB);
		await expect(rig.run(rig.neod())).rejects.toThrow(
			/not enough room.*still going on: try again when it is done/,
		);
		expect(rig.host.calls).not.toContain("docker.store.stop");
		release();
		await rig.run(rig.neod());
		settled("disk1");
	});

	test.each([false, true])(
		"its own is held while it copies and given back in the end (it fails: %s)",
		async (fails) => {
			const rooms = new DiskRooms((path) => path);
			rig.rooms = rooms;
			let during = 0;
			const copy = rig.host.ops["docker.store.copy"];
			rig.host.ops["docker.store.copy"] = (args, opts) => {
				during = rooms.promisedAt("/srv/disks/disk1");
				if (fails) throw new Error("no room");
				return copy?.(args, opts);
			};
			const done = rig.run(rig.neod());
			if (fails) await expect(done).rejects.toThrow(/no room/);
			else await done;
			expect(during).toBe(rig.host.bytes);
			expect(rooms.promisedAt("/srv/disks/disk1")).toBe(0);
		},
	);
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
					await second.tidy();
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
		await rig.run(rig.neod({ at: 8, after: true })).catch(() => {});
		expect(rig.host.calls.at(-1)).toBe("docker.store.copy");
		for (let at = 1; at < 12; at++) {
			const next = rig.neod({ at, after: true });
			await next.tick();
			if (!next.reached) break;
		}
		const last = rig.neod();
		await last.tick();
		await last.tidy();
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

	test("a disk that dies slowly: what fails first is still remembered as an app that ran", async () => {
		onDisk();
		const { host } = rig;
		host.oldFits = false;
		const store = rig.neod();
		await store.tick();
		expect(store.notes.read().seen?.stacks).toEqual(["shop"]);
		// every read fails, one app after the other ends with an error
		for (const c of host.containers.filter((c) => c.project === "shop"))
			Object.assign(c, { state: "exited", exitCode: 1 });
		await store.tick();
		expect(store.notes.read().seen?.stacks).toEqual(["shop"]);
		// then the disk is no longer whole, while Docker still answers
		host.containers = [];
		host.condition = "read-only";
		await store.tick();
		expect(store.notes.read().seen?.stacks).toEqual(["shop"]);
	});

	test("an app the owner stopped is not one of them", async () => {
		onDisk();
		const { host } = rig;
		const store = rig.neod();
		await store.tick();
		for (const c of host.containers.filter((c) => c.project === "shop"))
			Object.assign(c, { state: "exited", exitCode: 143 });
		await store.tick();
		expect(store.notes.read().seen?.stacks).toEqual([]);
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
		[
			"an old copy on the system disk, which the next one would have to replace",
			() => (rig.host.oldCopy = true),
			/old copy.*system disk\. Delete it first/,
		],
		[
			"a Docker that forgets containers without their layers",
			() => (rig.host.version = "29.3.1"),
			/Update Docker first: this server runs 29\.3\.1/,
		],
		[
			"an older one",
			() => (rig.host.version = "28.5.2"),
			/Update Docker first/,
		],
		[
			"one that does not say which it is",
			() => (rig.host.version = ""),
			/Update Docker first: this server runs an unknown version/,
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

	test("a newer Docker, and the way back to the system disk with any", async () => {
		rig.host.version = "30.0.1";
		await rig.neod().move("disk1");
		rig.jobs.active.length = 0;
		onDisk();
		rig.host.version = "28.5.2";
		const store = rig.neod();
		expect((await store.view()).refused).toBe(null);
		await store.move("system");
	});

	test("asked again by the job itself, which can start later than it was asked for", async () => {
		rig.host.oldCopy = true;
		await expect(rig.run(rig.neod())).rejects.toThrow(/Delete it first/);
		rig.host.oldCopy = false;
		rig.host.version = "29.3.0";
		await expect(rig.run(rig.neod())).rejects.toThrow(/Update Docker first/);
		expect(rig.host.calls).not.toContain("docker.store.stop");
		settled("system");
	});

	test("a job that began while the disk was connected", async () => {
		rig.mounting = () =>
			rig.jobs.active.push({ id: "x", kind: "image.build", params: {} });
		await expect(rig.neod().move("disk1")).rejects.toThrow(/Another job/);
		expect(rig.jobs.active).toHaveLength(1);
	});

	test("the disk the images are on already, and one there is not", async () => {
		const store = rig.neod();
		await expect(store.move("system")).rejects.toThrow(/already/);
		await expect(store.move("disk5")).rejects.toThrow(/no data disk/);
	});

	test("the disks of a move are in use, both of them", async () => {
		await rig.run(rig.neod({ at: 8, after: false })).catch(() => {});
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
