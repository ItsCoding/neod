import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMockDocker } from "../mock/docker.js";
import type { DockerDriver, DockerEvent } from "../ports.js";
import {
	createBoxedDocker,
	type DockerLists,
	type OfflineDockerLists,
} from "./boxed-docker.js";

// Box 1's Docker and the Docker of the other boxes as one: the lists carry the box of each thing, an action goes to the box it
// names, and a box that is away (or slow) never breaks or holds up the lists of the others.

const BOX = "box-00000b02";
afterEach(() => vi.useRealTimers());

/** A box's Docker that can be switched off (every call then fails as a lost connection does) or made to hang. */
function remote(name = "box-2") {
	const docker = createMockDocker({ seed: "box-2" });
	let mode: "online" | "offline" | "hang" = "online";
	const changes = new Set<() => void>();
	const gate = <T>(call: () => Promise<T>): Promise<T> => {
		if (mode === "offline")
			return Promise.reject(new NeoError("UNAVAILABLE", `${name} is offline`));
		if (mode === "hang") return new Promise<T>(() => {});
		return call();
	};
	const driver: DockerDriver = {
		...docker,
		containers: (filter) => gate(() => docker.containers(filter)),
		container: (id) => gate(() => docker.container(id)),
		images: () => gate(() => docker.images()),
		volumes: () => gate(() => docker.volumes()),
		networks: () => gate(() => docker.networks()),
	};
	return {
		docker,
		driver,
		link: {
			name,
			onChange(callback: () => void) {
				changes.add(callback);
				return () => changes.delete(callback);
			},
		},
		set(next: typeof mode) {
			const was = mode;
			mode = next;
			if ((was === "online") !== (next === "online"))
				for (const callback of changes) callback();
		},
	};
}

function memoryStore() {
	const rows = new Map<
		string,
		NonNullable<ReturnType<OfflineDockerLists["load"]>>
	>();
	const store: OfflineDockerLists = {
		load: (box) => structuredClone(rows.get(box) ?? null),
		save(box, lists, seenAt) {
			rows.set(box, structuredClone({ lists, seenAt }));
		},
		forget: (box) => void rows.delete(box),
	};
	return { rows, store };
}

function setup(o: { store?: OfflineDockerLists; timeout?: number } = {}) {
	const local = createMockDocker();
	const boxed = createBoxedDocker({
		local: () => local,
		offline: o.store,
		listTimeoutMs: o.timeout ?? 50,
	});
	return { local, boxed };
}

const namesOn = (list: { name: string; box?: string }[], box: string) =>
	list.filter((c) => c.box === box).map((c) => c.name);

describe("with no other box", () => {
	test("the lists are box 1's and its driver is the local one itself", async () => {
		const { local, boxed } = setup();
		expect(boxed.on("local")).toBe(local);
		const all = await boxed.containers({ all: true });
		expect(all).toHaveLength((await local.containers({ all: true })).length);
		for (const c of all) expect(c).toMatchObject({ box: "local" });
		expect(await boxed.remote.containers({ all: true })).toEqual([]);
		expect(boxed.boxes()).toEqual([]);
	});

	test("an unknown box is NOT_FOUND", () => {
		const { boxed } = setup();
		expect(() => boxed.on(BOX)).toThrow(NeoError);
	});
});

describe("with a second box", () => {
	test("every list merges both, each entry with the box box 1 attached it as", async () => {
		const { boxed } = setup();
		const b = remote();
		// a box that claims to be box 1 is still box 2
		b.driver.containers = async () =>
			(await b.docker.containers({ all: true })).map((c) => ({
				...c,
				box: "local" as const,
				offline: true,
			}));
		boxed.attach(BOX, b.driver, b.link);
		const containers = await boxed.containers({ all: true });
		expect(namesOn(containers, BOX)).toEqual([
			"uptime-web-1",
			"uptime-whoami-1",
		]);
		expect(namesOn(containers, "local")).toContain("jellyfin");
		for (const c of containers) expect(c.offline).toBe(false);
		for (const list of [
			await boxed.images(),
			await boxed.volumes(),
			await boxed.networks(),
		]) {
			expect(list.some((x) => x.box === BOX)).toBe(true);
			expect(list.some((x) => x.box === "local")).toBe(true);
		}
		expect(boxed.nameOf(BOX)).toBe("box-2");
	});

	test("running containers only: stopped ones of a box are left out", async () => {
		const { boxed } = setup();
		const b = remote();
		boxed.attach(BOX, b.driver, b.link);
		expect(namesOn(await boxed.containers(), BOX)).toEqual(["uptime-web-1"]);
	});

	test("a call with a box goes to that box", async () => {
		const { local, boxed } = setup();
		const b = remote();
		const removed: string[] = [];
		b.driver.removeImage = async (id) => void removed.push(id);
		boxed.attach(BOX, b.driver, b.link);
		await boxed.on(BOX).removeImage("sha256:abc");
		expect(removed).toEqual(["sha256:abc"]);
		expect(await local.images()).toHaveLength(23);
	});

	test("a box that is away keeps its last lists, marked offline, with the time seen; nothing of it runs", async () => {
		const { boxed } = setup();
		const b = remote();
		boxed.attach(BOX, b.driver, b.link);
		await boxed.containers({ all: true });
		await boxed.images();
		b.set("offline");
		const all = await boxed.containers({ all: true });
		const away = all.filter((c) => c.box === BOX);
		expect(away).toHaveLength(2);
		for (const c of away) {
			expect(c.offline).toBe(true);
			expect(c.seenAt).toBeGreaterThan(0);
		}
		expect(namesOn(await boxed.containers(), BOX)).toEqual([]);
		expect(namesOn(all, "local").length).toBeGreaterThan(0);
		expect(
			(await boxed.images()).filter((i) => i.box === BOX && i.offline),
		).toHaveLength(2);
	});

	test("every list keeps the time it was last seen itself, also over a restart", async () => {
		let clock = 1000;
		const { store } = memoryStore();
		const start = (b: ReturnType<typeof remote>) => {
			const boxed = createBoxedDocker({
				local: () => createMockDocker(),
				offline: store,
				now: () => clock,
			});
			boxed.attach(BOX, b.driver, b.link);
			return boxed;
		};
		const b = remote();
		const boxed = start(b);
		await boxed.images();
		clock = 500_000;
		await boxed.containers({ all: true });
		const away = remote();
		away.set("offline");
		b.set("offline");
		for (const again of [boxed, start(away)]) {
			const images = await again.images();
			expect(images.find((i) => i.box === BOX)?.seenAt).toBe(1000);
			const containers = await again.containers({ all: true });
			expect(containers.find((c) => c.box === BOX)?.seenAt).toBe(500_000);
		}
	});

	test("a box that is removed while its list is waited for adds nothing to it", async () => {
		const { boxed } = setup({ timeout: 100 });
		const b = remote();
		const leave = boxed.attach(BOX, b.driver, b.link);
		await boxed.containers({ all: true });
		b.set("hang");
		const list = boxed.containers({ all: true });
		leave();
		expect((await list).filter((c) => c.box === BOX)).toEqual([]);
	});

	test("a box that never answered and is away adds nothing and fails nothing", async () => {
		const { boxed } = setup();
		const b = remote();
		b.set("offline");
		boxed.attach(BOX, b.driver, b.link);
		const all = await boxed.containers({ all: true });
		expect(all.every((c) => c.box === "local")).toBe(true);
	});

	test("a box that hangs holds a list up only once, for the limit", async () => {
		const { boxed } = setup({ timeout: 100 });
		const b = remote();
		b.set("hang");
		boxed.attach(BOX, b.driver, b.link);
		let started = Date.now();
		await boxed.containers({ all: true });
		expect(Date.now() - started).toBeLessThan(2000);
		started = Date.now();
		await boxed.containers({ all: true });
		expect(Date.now() - started).toBeLessThan(80);
	});

	test("a box that went on failing is not waited for again, also once its request has ended", async () => {
		const { boxed } = setup({ timeout: 100 });
		const b = remote();
		b.driver.containers = () =>
			new Promise((_resolve, reject) =>
				setTimeout(() => reject(new NeoError("UNAVAILABLE", "silent")), 150),
			);
		boxed.attach(BOX, b.driver, b.link);
		await boxed.containers({ all: true });
		// the request has ended by now, so the next list asks again
		await new Promise((resolve) => setTimeout(resolve, 200));
		const started = Date.now();
		await boxed.containers({ all: true });
		expect(Date.now() - started).toBeLessThan(80);
	});

	test("a box that answered before and is slow once is not called away at once", async () => {
		const { boxed } = setup({ timeout: 80 });
		const b = remote();
		boxed.attach(BOX, b.driver, b.link);
		await boxed.containers({ all: true });
		const answer = b.driver.containers;
		b.driver.containers = async (filter) => {
			await new Promise((resolve) => setTimeout(resolve, 120));
			return answer(filter);
		};
		const slow = await boxed.containers({ all: true });
		expect(slow.filter((c) => c.box === BOX && c.offline)).toEqual([]);
	});

	test("coming and going of a box says resync with its box, and its events carry it", async () => {
		const { boxed } = setup();
		const b = remote();
		const seen: (DockerEvent & { box: string })[] = [];
		const off = boxed.watch((e) => seen.push(e));
		const leave = boxed.attach(BOX, b.driver, b.link);
		expect(seen).toContainEqual({ type: "resync", box: BOX });
		seen.length = 0;
		b.set("offline");
		b.set("online");
		expect(seen.filter((e) => e.type === "resync")).toHaveLength(2);
		seen.length = 0;
		const web = (await b.docker.containers())[0];
		await b.docker.containerAction(web?.id as string, "stop");
		await vi.waitFor(() =>
			expect(seen).toContainEqual(
				expect.objectContaining({ action: "die", box: BOX }),
			),
		);
		leave();
		seen.length = 0;
		await b.docker.containerAction(web?.id as string, "start");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(seen).toEqual([]);
		off();
	});

	test("the last lists survive a restart of box 1", async () => {
		const { rows, store } = memoryStore();
		const first = setup({ store });
		const b = remote();
		first.boxed.attach(BOX, b.driver, b.link);
		await first.boxed.containers({ all: true });
		await first.boxed.volumes();
		expect(rows.get(BOX)?.lists.containers).toHaveLength(2);
		const second = setup({ store });
		const away = remote();
		away.set("offline");
		second.boxed.attach(BOX, away.driver, away.link);
		const all = await second.boxed.containers({ all: true });
		expect(namesOn(all, BOX)).toEqual(["uptime-web-1", "uptime-whoami-1"]);
		expect(all.filter((c) => c.box === BOX).every((c) => c.offline)).toBe(true);
		expect(
			(await second.boxed.volumes()).filter((v) => v.box === BOX),
		).toHaveLength(1);
		// a removed box leaves nothing behind
		second.boxed.detach(BOX);
		expect(rows.has(BOX)).toBe(false);
		expect(
			(await second.boxed.containers({ all: true })).some((c) => c.box === BOX),
		).toBe(false);
	});
});

describe("by container id", () => {
	test("finds the container on its box, and its logs come from there", async () => {
		const { local, boxed } = setup();
		const b = remote();
		boxed.attach(BOX, b.driver, b.link);
		const far = (await b.docker.containers())[0];
		const near = (await local.containers())[0];
		const id = far?.id.slice(0, 12) as string;
		expect(await boxed.locate(id)).toMatchObject({
			box: BOX,
			record: { name: "uptime-web-1" },
			offline: false,
		});
		expect(await boxed.locate(near?.id as string)).toBeNull();

		const routed = boxed.routed();
		expect((await routed.container(far?.id as string))?.name).toBe(
			"uptime-web-1",
		);
		expect((await routed.container(near?.id as string))?.name).toBe(near?.name);
		const lines: string[] = [];
		await routed.logs(
			[far?.id as string, near?.id as string],
			{ tail: 5, follow: false },
			(l) => lines.push(l.text),
		).done;
		expect(lines).toContain("web ready");
		expect(lines).toContain(`${near?.service} ready`);
		// a list by project stays box 1's: no app is on a box yet
		expect(await routed.containers({ project: "uptime", all: true })).toEqual(
			[],
		);
	});

	test("logs go to a box only under a whole id that was found there", async () => {
		const { boxed } = setup();
		const b = remote();
		boxed.attach(BOX, b.driver, b.link);
		const far = (await b.docker.containers())[0]?.id as string;
		const asked: string[][] = [];
		b.driver.logs = (ids) => {
			asked.push(ids);
			return { stop() {}, done: Promise.resolve() };
		};
		const routed = boxed.routed();
		await routed.container(far);
		// a shorter id is not looked for on a box: it is this server's, which has no such container
		expect(() =>
			routed.logs([far.slice(0, 12)], { tail: 1, follow: false }, () => {}),
		).toThrow("No such container");
		expect(asked).toEqual([]);
		await routed.logs([far], { tail: 1, follow: false }, () => {}).done;
		expect(asked).toEqual([[far]]);
	});
});
