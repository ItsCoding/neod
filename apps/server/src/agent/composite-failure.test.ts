import {
	type BoxLinkInfo,
	type CompositeVm,
	createCompositeVm,
	createMockVm,
	type OfflineMachines,
	type VmDriver,
	type VmEvent,
} from "@neo/host";
import { type BoxId, type Machine, NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";

// A box that fails in the wrong way (I-2) and names that cannot be checked (I-4): the composite is asked with a box driver of our own whose
// `list` and `get` do what the test says. Box 1 is a mock host.

const BOX: BoxId = "box-0000beef";
const link: BoxLinkInfo = { name: "box 2", onChange: () => () => {} };
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

type Behaviour = "ok" | "internal" | "plain" | "hang" | "unavailable";

async function boxMachine(name: string): Promise<Machine> {
	const [first] = await createMockVm().list();
	if (!first) throw new Error("the mock has no machine");
	return { ...first, name, box: BOX, offline: false };
}

/** A box driver with a scripted `list` and `get`; every other call is the mock's. */
async function scripted(names: string[]) {
	const machines = await Promise.all(names.map(boxMachine));
	const state = {
		list: "ok" as Behaviour,
		get: "ok" as Behaviour,
		hung: [] as Array<() => void>,
		lists: 0,
	};
	const fail = (how: Behaviour): never => {
		if (how === "plain") throw new Error("virsh: failed to connect to /var/x");
		if (how === "unavailable")
			throw new NeoError("UNAVAILABLE", "The box is away");
		throw new NeoError("INTERNAL", "The operation failed");
	};
	const driver = {
		...createMockVm(),
		list: async () => {
			state.lists++;
			if (state.list === "hang")
				await new Promise<void>((resolve) => state.hung.push(resolve));
			else if (state.list !== "ok") fail(state.list);
			return machines;
		},
		get: async (name: string) => {
			if (state.get !== "ok") fail(state.get);
			return machines.find((m) => m.name === name) ?? null;
		},
	} as unknown as VmDriver;
	return { driver, state, machines };
}

async function setup(
	names: string[],
	o: { offline?: OfflineMachines; listTimeoutMs?: number } = {},
) {
	const logged: string[] = [];
	const composite: CompositeVm = createCompositeVm({
		local: createMockVm(),
		offline: o.offline,
		log: (m) => logged.push(m),
		listTimeoutMs: o.listTimeoutMs ?? 5000,
	});
	const box = await scripted(names);
	composite.attach(BOX, box.driver, link);
	return { composite, box, logged };
}

const named = (list: Machine[], name: string) =>
	list.find((m) => m.name === name);

describe("a box that fails in the wrong way does not take box 1's list down", () => {
	for (const how of ["internal", "plain"] as const)
		test(`a list that fails with ${how}: box 1's machines are all there, the box's are as they were, offline`, async () => {
			const { composite, box, logged } = await setup(["two-vm"]);
			expect(named(await composite.list(), "two-vm")?.offline).toBe(false);
			box.state.list = how;
			const all = await composite.list();
			expect(named(all, "haos")).toMatchObject({
				box: "local",
				offline: false,
			});
			expect(named(all, "two-vm")).toMatchObject({ box: BOX, offline: true });
			// the reason is told once, however often the list is asked
			await composite.list();
			await composite.list();
			expect(logged).toHaveLength(1);
			expect(logged[0]).not.toContain("/var/x");
		});

	test("a box that is cleanly away is the same", async () => {
		const { composite, box, logged } = await setup(["two-vm"]);
		await composite.list();
		box.state.list = "unavailable";
		expect(named(await composite.list(), "two-vm")?.offline).toBe(true);
		expect(logged).toHaveLength(1);
	});

	test("the failure is told again after the box has answered once", async () => {
		const { composite, box, logged } = await setup(["two-vm"]);
		await composite.list();
		box.state.list = "internal";
		await composite.list();
		box.state.list = "ok";
		expect(named(await composite.list(), "two-vm")?.offline).toBe(false);
		box.state.list = "internal";
		await composite.list();
		expect(logged).toHaveLength(2);
	});

	test("a box that hangs holds the list up for the limit at most, and the next lists not at all", async () => {
		const { composite, box, logged } = await setup(["two-vm"], {
			listTimeoutMs: 60,
		});
		await composite.list();
		box.state.list = "hang";
		const t0 = Date.now();
		const first = await composite.list();
		expect(Date.now() - t0).toBeLessThan(1000);
		expect(named(first, "two-vm")?.offline).toBe(true);
		expect(named(first, "haos")?.offline).toBe(false);
		const t1 = Date.now();
		const second = await composite.list();
		expect(Date.now() - t1).toBeLessThan(40);
		expect(named(second, "two-vm")?.offline).toBe(true);
		// one request is out, not one for every poll
		expect(box.state.lists).toBe(2);
		expect(logged).toHaveLength(1);
		// the box answers late: it is back, and the lists are asked again
		const events: VmEvent[] = [];
		composite.watch((e) => events.push(e));
		box.state.list = "ok";
		for (const release of box.state.hung) release();
		await sleep(30);
		expect(events.some((e) => e.type === "resync")).toBe(true);
		expect(named(await composite.list(), "two-vm")?.offline).toBe(false);
	});

	test("a stored list that cannot be written does not fail the list", async () => {
		const offline: OfflineMachines = {
			load: () => [],
			save: () => {
				throw new Error("database is locked");
			},
			forget: () => {},
		};
		const { composite } = await setup(["two-vm"], { offline });
		expect(named(await composite.list(), "two-vm")?.offline).toBe(false);
	});

	test("the stored list is written when the list changed, not on every poll", async () => {
		let saves = 0;
		const offline: OfflineMachines = {
			load: () => [],
			save: () => void saves++,
			forget: () => {},
		};
		const { composite } = await setup(["two-vm"], { offline });
		await composite.list();
		await composite.list();
		await composite.list();
		expect(saves).toBe(1);
	});
});

describe("a name is never read as free when a box could not say", () => {
	const spec = async (composite: CompositeVm, name: string) => {
		const { minimalSpec } = await import(
			"../../../../packages/host/src/contract/vm.contract.js"
		);
		const s = minimalSpec(name, await composite.capabilities());
		return {
			...s,
			disks: s.disks.map((d) => ({ ...d, volume: `${name}-disk0.qcow2` })),
		};
	};

	test("a box whose get fails: the last list decides (taken)", async () => {
		const { composite, box } = await setup(["two-vm"]);
		await composite.list();
		box.state.get = "plain";
		await expect(
			composite.assertNameFree("two-vm", "local"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// and a name the last list does not have is free
		await expect(
			composite.assertNameFree("something-else", "local"),
		).resolves.toBeUndefined();
	});

	test("a box whose get fails and whose machines are not known refuses", async () => {
		const { composite, box } = await setup(["two-vm"]);
		box.state.get = "internal";
		await expect(
			composite.assertNameFree("two-vm", "local"),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(
			composite.assertNameFree("something-else", "local"),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("a stored list counts as known, an empty store does not", async () => {
		const stored = await boxMachine("two-vm");
		const offline: OfflineMachines = {
			load: () => [stored],
			has: () => true,
			save: () => {},
			forget: () => {},
		};
		const { composite, box } = await setup([], { offline });
		box.state.get = "plain";
		await expect(
			composite.assertNameFree("two-vm", "local"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			composite.assertNameFree("free", "local"),
		).resolves.toBeUndefined();
	});

	test("a machine made on the box through this driver counts before any list has seen it", async () => {
		const { composite, box } = await setup([]);
		await composite.list();
		await composite
			.on(BOX)
			.createVolume("neo-vms", "fresh-disk0.qcow2", 2 ** 20, "qcow2");
		await composite.define({ ...(await spec(composite, "fresh")), box: BOX });
		box.state.get = "plain";
		await expect(
			composite.assertNameFree("fresh", "local"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// and not any more once it is deleted
		await composite
			.deleteMachine("fresh", { deleteDisks: true })
			.catch(() => {});
	});

	test("define on box 1 is refused, not allowed, when the box cannot be asked", async () => {
		const { composite, box } = await setup(["two-vm"]);
		box.state.get = "plain";
		await expect(
			composite.define(await spec(composite, "new-one")),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(await composite.on("local").get("new-one")).toBeNull();
	});

	test("box 1 failing to answer is not a free name either", async () => {
		const local = createMockVm();
		const failing = createCompositeVm({
			local: {
				...local,
				get: async () => {
					throw new Error("virsh: no connection");
				},
			} as unknown as VmDriver,
		});
		const box = await scripted([]);
		failing.attach(BOX, box.driver, link);
		await expect(failing.assertNameFree("x", BOX)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});
