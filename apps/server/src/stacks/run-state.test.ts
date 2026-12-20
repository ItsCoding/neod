import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ownerRunState, stackOwnerRun } from "../desktop/service.js";
import { seedMockStacks } from "./mock-seed.js";
import {
	inlineInput,
	type StackHarness,
	stackHarness,
} from "./test-support.js";

// The Desktop view says whether the stack behind an app runs: the stack service's one container read, and the lookup per route.

let h: StackHarness;
beforeEach(() => {
	h = stackHarness();
	seedMockStacks(h.service);
});
afterEach(async () => {
	await h.close();
});

describe("StackService.runningServices", () => {
	test("counts the up containers per stack and per service; a stopped one is in the total only", async () => {
		const [vaapi] = (
			await h.host.docker.containers({ project: "jellyfin", all: true })
		).filter((c) => c.service === "vaapi-helper");
		if (!vaapi) throw new Error("the seed has no vaapi-helper");
		await h.host.docker.containerAction(vaapi.id, "stop");

		const runs = await h.service.runningServices();
		const jellyfin = runs?.get("jellyfin");
		expect(jellyfin?.total).toBe(2);
		expect(jellyfin?.up).toBe(1);
		expect([...(jellyfin?.services ?? [])]).toEqual([["jellyfin", 1]]);
		// a restarting container is up (a crash loop is not a stopped stack); an exited one is not
		const tracker = runs?.get("tracker");
		expect(tracker?.total).toBe(3);
		expect(tracker?.up).toBe(2);
		expect(tracker?.services.get("app")).toBe(1);
		expect(tracker?.services.has("db")).toBe(false);
	});

	test("a stack without containers is not in the map", async () => {
		await h.service.create(inlineInput("quiet"));
		const runs = await h.service.runningServices();
		expect(runs?.has("quiet")).toBe(false);
		expect(runs?.has("jellyfin")).toBe(true);
	});

	test("null when Docker cannot be read", async () => {
		const errors: unknown[] = [];
		const broken = stackHarness({
			onError: (e) => errors.push(e),
		});
		try {
			const docker = broken.host.docker;
			docker.containers = async () => {
				throw new Error("docker is down");
			};
			expect(await broken.service.runningServices()).toBeNull();
			expect(errors).toHaveLength(1);
		} finally {
			await broken.close();
		}
	});
});

describe("stackOwnerRun over the real stack service", () => {
	function lookup() {
		const slots: Record<string, string> = {
			"jellyfin|web": "jellyfin",
			"jellyfin|helper": "vaapi-helper",
			"tracker|app": "app",
			"tracker|db": "db",
			"quiet|web": "web",
		};
		return stackOwnerRun({
			runningServices: () => h.service.runningServices(),
			stackName: (id) => h.service.store.byId(id)?.name,
			serviceOf: (id, slot) => {
				const name = h.service.store.byId(id)?.name;
				return slots[`${name}|${slot}`];
			},
		});
	}
	const idOf = (name: string) => {
		const id = h.service.store.byName(name)?.id;
		if (!id) throw new Error(`no stack ${name}`);
		return id;
	};

	test("running, partial (the route's service is down), crash loop still running, and stopped", async () => {
		await h.service.create(inlineInput("quiet"));
		const find = await lookup()();
		if (!find) throw new Error("no lookup");
		expect(find(idOf("jellyfin"), "web")).toEqual({
			state: "running",
			service: "jellyfin",
		});
		expect(find(idOf("tracker"), "db")).toEqual({
			state: "partial",
			service: "db",
		});
		expect(find(idOf("tracker"), "app")?.state).toBe("running");
		expect(find(idOf("quiet"), "web")).toEqual({
			state: "stopped",
			service: "web",
		});
	});

	test("a sleeping stack counts as up: opening its app wakes it, so the Desktop must not offer Start", async () => {
		await h.service.create(inlineInput("quiet"));
		const asleep = new Set<string>();
		const find = await stackOwnerRun({
			runningServices: () => h.service.runningServices(),
			stackName: (id) => h.service.store.byId(id)?.name,
			serviceOf: () => "web",
			asleep: (id) => asleep.has(id),
		})();
		if (!find) throw new Error("no lookup");
		expect(find(idOf("quiet"), "web")?.state).toBe("stopped");
		asleep.add(idOf("quiet"));
		expect(find(idOf("quiet"), "web")).toEqual({
			state: "running",
			service: "web",
		});
	});

	test("a stack that is gone has no answer; a route without a known service needs every container up", async () => {
		const find = await lookup()();
		if (!find) throw new Error("no lookup");
		expect(find("nope", "web")).toBeNull();
		expect(find(idOf("tracker"), "unknown-slot")).toBeNull();
		expect(find(idOf("nextcloud"), "unknown-slot")?.state).toBe("running");
	});

	test("no answer at all when Docker cannot be read", async () => {
		h.host.docker.containers = async () => {
			throw new Error("docker is down");
		};
		expect(await lookup()()).toBeNull();
	});
});

describe("ownerRunState", () => {
	const run = (up: number, total: number, svc: [string, number][] = []) => ({
		up,
		total,
		services: new Map(svc),
	});
	test("no container up is stopped, also without a stack read", () => {
		expect(ownerRunState(undefined, "web")).toBe("stopped");
		expect(ownerRunState(run(0, 2), "web")).toBe("stopped");
	});
	test("the route's service decides when it is known", () => {
		expect(ownerRunState(run(1, 2, [["db", 1]]), "web")).toBe("partial");
		expect(ownerRunState(run(1, 2, [["web", 1]]), "web")).toBe("running");
	});
	test("without a service only a whole stack up is believed", () => {
		expect(ownerRunState(run(1, 2), undefined)).toBeNull();
		expect(ownerRunState(run(2, 2), undefined)).toBe("running");
	});
});
