import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	type ImageHarness,
	imageHarness,
} from "../docker/image-projects/test-support.js";
import { ProxyIpam } from "../stacks/ipam.js";
import { startIdleSweep, sweepIdle } from "./idle.js";
import { createAppService } from "./service.js";

// The idle stop of dev stacks with a fake clock: the harness's `now` is the clock of the app service and of the activity.

const MIN = 60_000;

let h: ImageHarness;
let apps: ReturnType<typeof createAppService>;
let errors: unknown[];
beforeEach(async () => {
	h = imageHarness();
	errors = [];
	apps = createAppService({
		images: h.images,
		files: h.files,
		stacks: h.service,
		publishing: { addInternal: async () => ({}) as never },
		jobs: h.jobs,
		docker: h.host.docker,
		ipam: new ProxyIpam(h.db, "172.30.0.0/16"),
		clock: () => h.now.value,
		appsRoot: () => null,
		owner: { uid: 1000, gid: 1000 },
		addressOf: (label) => `https://${label}.lab.test`,
		pollMs: 5,
	});
	await apps.create({ name: "hello", template: "api", actor: "t" });
});
afterEach(async () => {
	vi.useRealTimers();
	await h.close();
});

const sweep = () =>
	sweepIdle({
		activity: apps.activity,
		stacks: h.service,
		docker: h.host.docker,
		jobs: h.jobs,
		isLocal: (name) => h.images.store.byName(name)?.appState === "local",
		onError: (e) => errors.push(e),
	});

const devState = async () =>
	(await h.host.docker.containers({ project: "hello-dev", all: true })).find(
		(c) => c.service === "dev",
	)?.state;

describe("idle stop of dev stacks", () => {
	test("stopped at 30:01 without activity, not at 29:59 (stopped, not removed)", async () => {
		h.now.value += 29 * MIN + 59_000;
		expect(await sweep()).toEqual([]);
		expect(await devState()).toBe("running");
		h.now.value += 2_000;
		expect(await sweep()).toEqual(["hello"]);
		expect(await devState()).toBe("exited");
		// the stack and its volumes are still there
		expect(h.service.store.byName("hello-dev")).not.toBeNull();
		expect(
			(await h.host.docker.volumes()).some((v) =>
				v.name.startsWith("hello-dev_"),
			),
		).toBe(true);
		// a stack that is stopped is not stopped again
		expect(await sweep()).toEqual([]);
	});

	test("any activity starts the 30 minutes again", async () => {
		h.now.value += 25 * MIN;
		apps.touch("hello");
		h.now.value += 25 * MIN;
		expect(await sweep()).toEqual([]);
		h.now.value += 6 * MIN;
		expect(await sweep()).toEqual(["hello"]);
	});

	test("an app that was never touched counts from its creation; an offloaded app and a plain project are left alone", async () => {
		await h.images.create("plain");
		const hello = h.images.store.byName("hello");
		h.images.store.update(hello?.id as string, { lastActivityAt: null });
		h.now.value += 31 * MIN;
		h.images.store.update(hello?.id as string, { appState: "offloaded" });
		expect(await sweep()).toEqual([]);
		expect(await devState()).toBe("running");
		h.images.store.update(hello?.id as string, { appState: "local" });
		expect(await sweep()).toEqual(["hello"]);
	});

	test("an app that was touched while an earlier one was being stopped is not stopped (A2-M2)", async () => {
		await apps.create({ name: "second", template: "api", actor: "t" });
		h.now.value += 31 * MIN;
		const action = h.service.action.bind(h.service);
		vi.spyOn(h.service, "action").mockImplementation(async (input) => {
			// a call lands on the other app while the first is being stopped
			apps.touch(input.name === "hello-dev" ? "second" : "hello");
			return action(input);
		});
		expect(await sweep()).toHaveLength(1);
		const states = await h.host.docker.containers({ all: true });
		const running = states.filter(
			(c) => c.service === "dev" && c.state === "running",
		);
		expect(running).toHaveLength(1);
	});

	test("a stack that cannot be stopped is reported and the others still are", async () => {
		await apps.create({ name: "second", template: "api", actor: "t" });
		h.now.value += 31 * MIN;
		const action = vi.spyOn(h.service, "action");
		action.mockRejectedValueOnce(new Error("busy"));
		expect(await sweep()).toEqual(["second"]);
		expect(errors).toHaveLength(1);
	});

	test("the sweep runs every 5 minutes and stops when asked", async () => {
		vi.useFakeTimers();
		const sweeps = vi.fn(async () => []);
		const stop = startIdleSweep({
			activity: { idleSince: () => (sweeps(), []) },
			stacks: h.service,
			docker: h.host.docker,
			jobs: h.jobs,
			isLocal: () => true,
		});
		await vi.advanceTimersByTimeAsync(4 * MIN + 59_000);
		expect(sweeps).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(sweeps).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(5 * MIN);
		expect(sweeps).toHaveBeenCalledTimes(2);
		stop();
		await vi.advanceTimersByTimeAsync(10 * MIN);
		expect(sweeps).toHaveBeenCalledTimes(2);
	});
});
