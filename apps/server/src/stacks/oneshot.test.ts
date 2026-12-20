import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	inlineInput,
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

const COMPOSE = `services:
  web:
    image: busybox:1.36
    command: sleep 3600
  owner:
    image: busybox:1.36
    command: "true"
    restart: "no"
    labels:
      neo.oneshot: "true"
`;

let h: StackHarness;

beforeEach(() => {
	h = stackHarness();
});
afterEach(() => h.close());

async function deployed() {
	await h.service.create(inlineInput("media", { compose: COMPOSE }));
	const { jobId } = await h.service.deploy({
		name: "media",
		opId: opId(),
		acknowledge: [],
	});
	await h.jobs.ended(jobId);
	expect(h.jobs.get(jobId)?.state).toBe("succeeded");
	await waitFor(
		() => !h.service.busyByName().has("media"),
		"the stack to be idle",
	);
}

async function end(service: string, how: "stop" | "kill") {
	const all = await h.host.docker.containers({ all: true });
	const found = all.find((c) => c.service === service);
	if (!found) throw new Error(`no container for ${service}`);
	await h.host.docker.containerAction(found.id, how);
}

describe("a service that runs once", () => {
	test("having ended well, it does not make the stack partial", async () => {
		await deployed();
		await end("owner", "stop");
		const [view] = await h.service.list();
		expect(view?.state).toBe("running");
		expect(view?.containers).toEqual({ up: 1, total: 1 });
		// still there to read its log
		const detail = await h.service.get("media");
		expect(detail?.containerList.map((c) => c.service).sort()).toEqual([
			"owner",
			"web",
		]);
	});

	test("having failed, it counts", async () => {
		await deployed();
		await end("owner", "kill");
		const [view] = await h.service.list();
		expect(view?.state).toBe("partial");
		expect(view?.containers).toEqual({ up: 1, total: 2 });
	});
});
