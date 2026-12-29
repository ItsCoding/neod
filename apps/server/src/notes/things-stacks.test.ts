// The states of stacks in the feed of Notes things: without `docker stats`, and in the words of the Docker app.

import type { ContainerRecord } from "@neo/host";
import type { NotesThing, Stack } from "@neo/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServices } from "../context.js";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
} from "../stacks/test-support.js";
import { createThings } from "./things.js";
import { thingParts } from "./things-sources.js";

const NAMES = ["run", "part", "stop", "sleeps", "woke", "loop", "nas", "again"];

const container = (
	project: string,
	n: number,
	state: ContainerRecord["state"],
	restartCount = 0,
): ContainerRecord =>
	({
		id: `${project}-${n}`,
		name: `${project}-web-${n}`,
		project,
		service: "web",
		image: "busybox",
		state,
		health: null,
		restartCount,
		exitCode: state === "exited" ? 1 : 0,
		labels: {},
		ports: [],
		mounts: [],
		networks: [],
		startedAt: null,
		createdAt: 0,
	}) as unknown as ContainerRecord;

let h: StackHarness;
afterEach(async () => {
	await h?.close();
});

/** Stacks in every state, over a Docker that a test controls. */
async function world() {
	h = stackHarness();
	for (const name of NAMES) await h.service.create(inlineInput(name));
	const ids = new Map(h.service.store.list().map((r) => [r.name, r.id]));
	h.service.sleepBadge = (id) =>
		id === ids.get("sleeps")
			? ({ state: "asleep", failed: false } as Stack["sleep"])
			: id === ids.get("woke")
				? ({ state: "asleep", failed: true } as Stack["sleep"])
				: undefined;
	h.service.attachNas({
		gates: {} as never,
		depsOf: async () => [],
		nextDepsOf: async () => [],
		refused: () => {},
		wanted: () => {},
		stopped: () => {},
		waiting: (row) => (row.name === "nas" ? "nas" : null),
	});
	const docker = {
		restarts: 0,
		/** While set, the list of containers waits for it. */
		hold: null as Promise<void> | null,
		containers: vi.fn(async () => {
			await docker.hold;
			return [
				container("run", 1, "running"),
				container("part", 1, "running"),
				container("part", 2, "exited"),
				container("stop", 1, "exited"),
				container("sleeps", 1, "exited"),
				container("woke", 1, "exited"),
				container("loop", 1, "restarting"),
				container("nas", 1, "exited"),
				// Runs now, and has restarted again and again since the first look.
				container("again", 1, "running", docker.restarts),
			];
		}),
		stats: vi.fn(async () => []),
	};
	h.host.docker.containers = docker.containers;
	h.host.docker.stats = docker.stats;
	const parts = thingParts({ stacks: h.service } as unknown as AppServices, {
		db: h.db,
		host: h.host,
	});
	const clock = { now: 1_000_000 };
	const things = createThings({
		parts: { stack: parts.stack as NonNullable<typeof parts.stack> },
		clock: () => clock.now,
		timeoutMs: 30,
	});
	const refs = NAMES.map((name) => ({
		kind: "stack" as const,
		id: ids.get(name) as string,
	}));
	const ask = () => things.status(refs, new Set());
	const words = (list: NotesThing[]) =>
		Object.fromEntries(list.map((t, i) => [NAMES[i], t.word]));
	return { docker, ask, words, clock };
}

const EXPECTED = {
	run: "Running",
	part: "Partly running",
	stop: "Stopped",
	sleeps: "Asleep",
	woke: "Wake failed",
	loop: "Crash loop",
	nas: "Waiting for NAS",
	again: "Crash loop",
};

describe("states of stacks in the things feed", () => {
	it("are what the Docker app says, without asking for numbers", async () => {
		const t = await world();
		await t.ask();
		t.docker.restarts = 3;
		t.clock.now += 12_000;
		t.docker.containers.mockClear();
		const got = await t.ask();
		expect(t.words(got)).toEqual(EXPECTED);
		expect(t.docker.stats).not.toHaveBeenCalled();
		expect(t.docker.containers).toHaveBeenCalledTimes(1);

		// The same states as the stack list of the Docker app gives.
		const app = await h.service.list();
		const word = (s: Stack) =>
			s.sleep?.state === "asleep"
				? s.sleep.failed
					? "Wake failed"
					: "Asleep"
				: {
						running: "Running",
						partial: "Partly running",
						stopped: "Stopped",
						crashloop: "Crash loop",
						starting: "Starting",
						stopping: "Stopping",
						updating: "Deploying",
						"waiting-nas": "Waiting for NAS",
						"waiting-disk": "Waiting for a disk",
					}[s.state];
		expect(t.words(got)).toEqual(
			Object.fromEntries(app.map((s) => [s.name, word(s)])),
		);
	});

	it("with a slow Docker: one read at a time, and the last known list with its age", async () => {
		const t = await world();
		await t.ask();
		t.docker.containers.mockClear();
		let release = () => {};
		t.docker.hold = new Promise<void>((r) => {
			release = r;
		});
		t.clock.now += 12_000;
		const late = await t.ask();
		expect(t.words(late).run).toBe("Running");
		expect(late[0]?.age).toBe(12);
		t.clock.now += 12_000;
		expect((await t.ask())[0]?.age).toBe(24);
		expect(t.docker.containers).toHaveBeenCalledTimes(1);
		release();
		await vi.waitFor(async () =>
			expect((await t.ask())[0]?.age).toBeUndefined(),
		);
		expect(t.docker.stats).not.toHaveBeenCalled();
	});

	it("with a Docker that hangs from the start: unknown, and asked only once", async () => {
		const t = await world();
		t.docker.hold = new Promise<void>(() => {});
		for (let i = 0; i < 3; i++) {
			expect(t.words(await t.ask()).run).toBe("Unknown");
			t.clock.now += 12_000;
		}
		expect(t.docker.containers).toHaveBeenCalledTimes(1);
	});
});
