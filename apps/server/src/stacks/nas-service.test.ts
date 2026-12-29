import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createNasGate } from "./nas.js";
import { type FakeNas, fakeNas } from "./nas-test-support.js";
import { NasWanted, NasWatch } from "./nas-watch.js";
import { StorageGates } from "./storage-gate.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

// 3.18 through the stack engine: a stack with a NAS folder does not start while the share is down, nothing is created
// for it, and it starts by itself when the share is back. The mock Docker refuses a bind whose folder is gone.

const COMPOSE =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - /mnt/neo/nas/data:/data\n";

let h: StackHarness;
let nas: FakeNas;
let wanted: NasWanted;
let watch: NasWatch;

beforeEach(() => {
	nas = fakeNas([{ name: "nas" }]);
	h = stackHarness({
		storage: {
			list: async () =>
				(await nas.list()).map((s) => ({
					name: s.spec.name,
					path: nas.pathOf(s.spec.name),
					mounted: s.status.state === "mounted",
				})),
		},
	});
	const gates = new StorageGates();
	gates.register("nas", createNasGate(nas));
	wanted = new NasWanted(h.db, h.now.value ? () => h.now.value : () => 0);
	const service = h.service;
	const pathsOf = async (row: { name: string }) => {
		const text = await service.composeText(
			service.store.byName(row.name) as never,
		);
		return text?.match(/\/mnt\/neo\/[^\s:]+/g) ?? [];
	};
	watch = new NasWatch({
		gates,
		wanted,
		clock: () => h.now.value,
		host: {
			stacks: () =>
				service.store
					.list()
					.filter((s) => s.deployedRev !== null)
					.map((s) => ({ id: s.id, name: s.name })),
			depsOf: async (id) => {
				const row = service.store.byId(id);
				return row ? gates.depsOf(await pathsOf(row)) : [];
			},
			containers: async (name) => {
				const mine = await h.host.docker.containers({ all: true });
				const own = mine.filter((c) => c.project === name);
				return {
					total: own.length,
					running: own.filter((c) => c.state === "running").length,
				};
			},
			busy: (name) => service.busyByName().has(name),
			up: (name) =>
				service.action({ name: name as never, action: "up", opId: opId() }),
		},
	});
	service.attachNas({
		gates,
		depsOf: async (row) => gates.depsOf(await pathsOf(row)),
		nextDepsOf: async (row) => gates.depsOf(await pathsOf(row)),
		refused: (row, bad) => watch.refused(row.id, bad),
		wanted: (row) => wanted.mark(row.id),
		stopped: (row) => wanted.clear(row.id),
		waiting: (row) => watch.waitingFor(row.id),
	});
});
afterEach(async () => {
	watch.stop();
	await h.close();
});

const over = async (jobId: string) => {
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
};
const stateOf = async (name: string) =>
	(await h.service.list()).find((s) => s.name === name)?.state;
const jobsOf = () => h.jobs.list({}).length;

async function deployed(name = "media") {
	await h.service.create(inlineInput(name, { compose: COMPOSE }));
	const result = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge: [],
	});
	await over(result.jobId);
	expect(h.jobs.get(result.jobId)?.state).toBe("succeeded");
	return result;
}

describe("a stack with a NAS folder", () => {
	test("deploys while the share is mounted", async () => {
		await deployed();
		expect(await stateOf("media")).toBe("running");
	});

	test("a deploy while the share is down is refused with nas-down: no revision, no job", async () => {
		await h.service.create(inlineInput("media", { compose: COMPOSE }));
		nas.set("nas", "unmounted");
		const before = jobsOf();
		await expect(
			h.service.deploy({ name: "media", opId: opId(), acknowledge: [] }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "nas-down: nas is not mounted; the stack starts when it is back",
		});
		expect(jobsOf()).toBe(before);
		const row = h.service.store.byName("media");
		expect(row && h.service.store.maxRev(row.id)).toBe(0);
	});

	test("up while the share is down is refused and the stack shows waiting-nas; it starts when the share is back", async () => {
		await deployed();
		const down = await h.service.action({
			name: "media" as never,
			action: "down",
			opId: opId(),
		});
		await over(down.jobId);
		expect(await stateOf("media")).toBe("stopped");
		nas.set("nas", "unmounted");
		await watch.tick();
		// the owner stopped it: it is not wanted, so it does not wait
		expect(await stateOf("media")).toBe("stopped");
		const before = jobsOf();
		await expect(
			h.service.action({ name: "media" as never, action: "up", opId: opId() }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(jobsOf()).toBe(before);
		expect(await stateOf("media")).toBe("waiting-nas");
		// back: the watch starts it, once
		nas.set("nas", "mounted");
		await watch.tick();
		await waitFor(
			async () => (await stateOf("media")) === "running",
			"the stack to run",
		);
		expect(wanted.has(h.service.store.byName("media")?.id ?? "")).toBe(true);
	});

	test("a stack that was running when the host came up before the share is started once the share is there", async () => {
		await deployed();
		await watch.tick();
		expect(wanted.has(h.service.store.byName("media")?.id ?? "")).toBe(true);
		// the share is not there and the container did not start (Docker could not mount the folder)
		nas.set("nas", "unmounted");
		const names = await h.host.docker.containers({ all: true });
		for (const c of names.filter((x) => x.project === "media"))
			await h.host.docker.containerAction(c.id, "stop");
		await watch.tick();
		expect(await stateOf("media")).toBe("waiting-nas");
		nas.set("nas", "mounted");
		await watch.tick();
		await waitFor(
			async () => (await stateOf("media")) === "running",
			"the stack to run",
		);
	});

	test("an app that a move of its data left waiting for its disk starts when the disk is there", async () => {
		await deployed();
		await over(
			(
				await h.service.action({
					name: "media" as never,
					action: "stop",
					opId: opId(),
				})
			).jobId,
		);
		await watch.tick();
		expect(await stateOf("media")).not.toBe("running");
		const row = h.service.store.byName("media");
		if (!row) throw new Error("no stack");
		h.service.waitsForStorage(row);
		await watch.tick();
		await waitFor(
			() => !h.service.busyByName().has("media"),
			"the stack to be idle",
		);
		expect(await stateOf("media")).toBe("running");
	});

	test("a stack the owner stopped with stop is forgotten and not started when the share comes back", async () => {
		await deployed();
		await watch.tick();
		const stop = await h.service.action({
			name: "media" as never,
			action: "stop",
			opId: opId(),
		});
		await over(stop.jobId);
		expect(wanted.has(h.service.store.byName("media")?.id ?? "")).toBe(false);
		nas.set("nas", "unmounted");
		await watch.tick();
		nas.set("nas", "mounted");
		await watch.tick();
		await new Promise((r) => setTimeout(r, 30));
		expect(await stateOf("media")).toBe("stopped");
	});
});

describe("a stack with a folder on a data disk", () => {
	const wantedNow = () => wanted.has(h.service.store.byName("media")?.id ?? "");

	test("neod's own stop keeps that the owner wants it running; the owner's stop meanwhile takes that back", async () => {
		await deployed();
		await watch.tick();
		const own = await h.service.stopForStorage("media");
		expect(wantedNow()).toBe(true);
		await over(own.jobId);
		expect(await stateOf("media")).toBe("stopped");
		expect(wantedNow()).toBe(true);
		const up = await h.service.action({
			name: "media" as never,
			action: "up",
			opId: opId(),
		});
		await over(up.jobId);
		// Docker takes its time over neod's stop
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const compose = h.host.docker.compose;
		const act = compose.action.bind(compose);
		compose.action = async (...args) => {
			await held;
			return act(...args);
		};
		const again = await h.service.stopForStorage("media");
		// pressed while neod's stop is still running
		await expect(
			h.service.action({
				name: "media" as never,
				action: "stop",
				opId: opId(),
			}),
		).resolves.toEqual({ jobId: again.jobId });
		expect(wantedNow()).toBe(false);
		release();
		await over(again.jobId);
	});

	test("is refused while the disk is not connected, and says it waits for a disk", async () => {
		await deployed();
		const down = await h.service.action({
			name: "media" as never,
			action: "down",
			opId: opId(),
		});
		await over(down.jobId);
		const gates = new StorageGates();
		gates.register("block", {
			depsOf: () => [{ kind: "block", slot: "disk1" }],
			ready: async () => ({
				ok: false,
				message: "The disk Films is not connected",
			}),
			onReady: () => () => {},
		});
		h.service.attachNas({
			gates,
			depsOf: async () => gates.depsOf([]),
			nextDepsOf: async () => gates.depsOf([]),
			refused: (row, bad) => watch.refused(row.id, bad),
			wanted: (row) => wanted.mark(row.id),
			stopped: (row) => wanted.clear(row.id),
			waiting: (row) => watch.waitingFor(row.id),
		});
		const before = jobsOf();
		await expect(
			h.service.action({ name: "media" as never, action: "up", opId: opId() }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "The disk Films is not connected",
		});
		expect(jobsOf()).toBe(before);
		expect(await stateOf("media")).toBe("waiting-disk");
	});
});

describe("the deploy job looks at the mounts of the panel again", () => {
	test("a NAS folder added in the panel whose share the job was told is down fails the job with nas-down", async () => {
		const down = fakeNas([{ name: "nas", state: "unmounted" }]);
		const bare = stackHarness({
			storage: {
				list: async () =>
					(await down.list()).map((s) => ({
						name: s.spec.name,
						path: down.pathOf(s.spec.name),
						mounted: s.status.state === "mounted",
					})),
			},
		});
		try {
			// no gate is attached, so only the job's own look can stop this deploy
			await bare.service.create(inlineInput("direct"));
			const row = bare.service.store.byName("direct");
			bare.db.$client
				.prepare(
					"insert into stack_mount (stack_id, service, target, kind, source, read_only) values (?, 'web', '/data', 'nas', '/mnt/neo/nas/data', 0)",
				)
				.run(row?.id);
			const result = await bare.service.deploy({
				name: "direct",
				opId: opId(),
				acknowledge: [],
			});
			await bare.jobs.ended(result.jobId);
			const job = bare.jobs.get(result.jobId);
			expect(job?.state).toBe("failed");
			expect(job?.message).toContain("nas-down: nas is not mounted");
			expect(
				(await bare.host.docker.containers({ all: true })).filter(
					(c) => c.project === "direct",
				),
			).toEqual([]);
		} finally {
			await bare.close();
		}
	});
});
