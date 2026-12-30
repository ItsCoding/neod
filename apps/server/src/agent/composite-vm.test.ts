import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CompositeVm,
	connectionLink,
	createCompositeVm,
	createMockVm,
	type MockVm,
	type OfflineMachines,
	type VmEvent,
} from "@neo/host";
import type { BoxId, Machine } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { startTestBox, type TestBox } from "./test-rig.js";

// The composite driver with box 1's mock host and one box behind the real agent (an in-process pipe): merge, routing, names, away, back.

const MIB = 2 ** 20;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A box with one stopped machine of its own and none of the click dummy's. */
async function emptyBox(
	names: string[] = [],
	agentOps?: NonNullable<Parameters<typeof startTestBox>[0]>["agentOps"],
): Promise<TestBox> {
	const vm = createMockVm();
	for (const m of await vm.list()) {
		await vm.power(m.name, "forceOff").catch(() => undefined);
		await vm.deleteMachine(m.name, { deleteDisks: true });
	}
	const box = await startTestBox({ vm, ...(agentOps ? { agentOps } : {}) });
	for (const name of names) await scratch(box.vm, name);
	return box;
}

async function scratch(vm: MockVm, name: string): Promise<void> {
	const { minimalSpec } = await import(
		"../../../../packages/host/src/contract/vm.contract.js"
	);
	const caps = await vm.capabilities();
	await vm.createVolume("neo-vms", `${name}-disk0.qcow2`, 64 * MIB, "qcow2");
	const spec = minimalSpec(name, caps);
	await vm.define({
		...spec,
		disks: spec.disks.map((d) => ({ ...d, volume: `${name}-disk0.qcow2` })),
	});
}

const boxes: TestBox[] = [];
afterEach(async () => {
	for (const box of boxes.splice(0)) await box.stop();
});

async function setup(
	opts: { names?: string[]; offline?: OfflineMachines } = {},
): Promise<{
	local: MockVm;
	box: TestBox;
	composite: CompositeVm;
	id: BoxId;
}> {
	const box = await emptyBox(opts.names ?? ["box-vm-1"]);
	boxes.push(box);
	const local = createMockVm();
	const composite = createCompositeVm({ local, offline: opts.offline });
	composite.attach(box.id, box.driver, connectionLink(box.connection, "box-2"));
	return { local, box, composite, id: box.id };
}

const names = (machines: Machine[]) => machines.map((m) => m.name).sort();

describe("with no box adopted", () => {
	test("every call is the local driver's, and every machine is on box 1", async () => {
		const local = createMockVm();
		const composite = createCompositeVm({ local });
		const listed = await composite.list();
		expect(names(listed)).toEqual(names(await local.list()));
		expect(listed.every((m) => m.box === "local" && m.offline === false)).toBe(
			true,
		);
		await composite.power("haos", "start");
		expect((await local.get("haos"))?.state).toBe("running");
		expect(await composite.boxOf("haos")).toBe("local");
		expect(await composite.get("no-such-machine")).toBeNull();
		await expect(
			composite.power("no-such-machine", "start"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(composite.power("-x", "start")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(composite.boxOf("no-such-machine")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(() => composite.on("box-0000ffff")).toThrowError(/no such box/);
		expect(composite.on("local")).toBeDefined();
	});
});

describe("with a box", () => {
	test("the lists merge and every machine says where it is", async () => {
		const { composite, id } = await setup();
		const all = await composite.list();
		expect(names(all)).toEqual(
			["box-vm-1", "dev-debian-01", "haos", "win11-desktop"].sort(),
		);
		expect(all.find((m) => m.name === "box-vm-1")).toMatchObject({
			box: id,
			offline: false,
		});
		expect(all.find((m) => m.name === "haos")).toMatchObject({
			box: "local",
		});
	});

	test("a call with a machine name goes to the box that has the machine", async () => {
		const { composite, local, box, id } = await setup();
		await composite.power("box-vm-1", "start");
		expect((await box.vm.get("box-vm-1"))?.state).toBe("running");
		expect(await local.get("box-vm-1")).toBeNull();
		expect(await composite.boxOf("box-vm-1")).toBe(id);
		expect(await composite.boxOf("haos")).toBe("local");
		expect(await composite.get("box-vm-1")).toMatchObject({
			box: id,
			state: "running",
		});
		await composite.power("haos", "start");
		expect((await local.get("haos"))?.state).toBe("running");
		expect((await box.vm.get("box-vm-1"))?.state).toBe("running");
	});

	test("a name no box has is box 1's answer, as it always was", async () => {
		const { composite } = await setup();
		expect(await composite.get("nobody")).toBeNull();
		await expect(composite.power("nobody", "start")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(composite.dumpXml("-x")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(composite.boxOf("nobody")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("pool and volume calls mean box 1 unless a box is named", async () => {
		const { composite, local, box, id } = await setup();
		await composite.createVolume("neo-vms", "own.qcow2", 8 * MIB, "qcow2");
		expect(
			(await local.volumes("neo-vms")).some((v) => v.name === "own.qcow2"),
		).toBe(true);
		expect(
			(await box.vm.volumes("neo-vms")).some((v) => v.name === "own.qcow2"),
		).toBe(false);
		await composite
			.on(id)
			.createVolume("neo-vms", "theirs.qcow2", 8 * MIB, "qcow2");
		expect(
			(await box.vm.volumes("neo-vms")).some((v) => v.name === "theirs.qcow2"),
		).toBe(true);
		expect(
			(await local.volumes("neo-vms")).some((v) => v.name === "theirs.qcow2"),
		).toBe(false);
	});

	test("a machine is made on the box its spec names, and nowhere else", async () => {
		const { composite, local, box, id } = await setup();
		const caps = await composite.capabilities();
		const { minimalSpec } = await import(
			"../../../../packages/host/src/contract/vm.contract.js"
		);
		await composite
			.on(id)
			.createVolume("neo-vms", "fresh-disk0.qcow2", 8 * MIB, "qcow2");
		const spec = minimalSpec("fresh", caps);
		await composite.define({
			...spec,
			box: id,
			disks: spec.disks.map((d) => ({ ...d, volume: "fresh-disk0.qcow2" })),
		});
		expect(await box.vm.get("fresh")).not.toBeNull();
		expect(await local.get("fresh")).toBeNull();
		expect(await composite.boxOf("fresh")).toBe(id);
	});

	test("a name is unique across the boxes", async () => {
		const { composite, id } = await setup();
		const caps = await composite.capabilities();
		const { minimalSpec } = await import(
			"../../../../packages/host/src/contract/vm.contract.js"
		);
		// a name the box has, asked for on box 1, and the other way round
		const spec = (name: string) => {
			const s = minimalSpec(name, caps);
			return {
				...s,
				disks: s.disks.map((d) => ({ ...d, volume: `${name}-disk0.qcow2` })),
			};
		};
		await composite.createVolume(
			"neo-vms",
			"box-vm-1-disk0.qcow2",
			MIB,
			"qcow2",
		);
		await expect(composite.define(spec("box-vm-1"))).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(
			composite.define({ ...spec("haos"), box: id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const xml = await composite.dumpXml("box-vm-1");
		await expect(composite.defineXml(xml, "create")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(
			composite.on("local").defineXml(xml, "create"),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("a machine that was taken out of a box (retire) is not there any more", async () => {
		const { composite, box } = await setup();
		const { xml } = await composite.retire("box-vm-1");
		expect(xml).toContain("box-vm-1");
		expect(await box.vm.get("box-vm-1")).toBeNull();
		expect(names(await composite.list())).not.toContain("box-vm-1");
	});

	test("the events of every box arrive, and a resync when a box comes or goes", async () => {
		const { composite, box } = await setup();
		const events: VmEvent[] = [];
		const stop = composite.watch((e) => events.push(e));
		await composite.power("haos", "start");
		await composite.power("box-vm-1", "start");
		await sleep(100);
		const domains = events.flatMap((e) =>
			e.type === "domain" ? [e.name] : [],
		);
		expect(domains).toContain("haos");
		expect(domains).toContain("box-vm-1");
		const before = events.filter((e) => e.type === "resync").length;
		box.setAway(true);
		await sleep(100);
		expect(events.filter((e) => e.type === "resync").length).toBeGreaterThan(
			before,
		);
		stop();
	});
});

describe("a box that is away", () => {
	test("its machines stay listed, with what was known and offline, and every action fails at once", async () => {
		const { composite, box, id } = await setup();
		await composite.list();
		box.setAway(true);
		await sleep(80);
		const all = await composite.list();
		expect(all.find((m) => m.name === "box-vm-1")).toMatchObject({
			box: id,
			offline: true,
			state: "stopped",
		});
		// box 1's own machines do not notice
		expect(all.find((m) => m.name === "haos")).toMatchObject({
			offline: false,
		});
		const started = Date.now();
		await expect(composite.power("box-vm-1", "start")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(Date.now() - started).toBeLessThan(2000);
		await composite.power("haos", "start");
		// the name is still taken
		await expect(composite.dumpXml("box-vm-1")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("the name of a machine on a box that is away cannot be taken on box 1", async () => {
		const { composite, box } = await setup();
		await composite.list();
		box.setAway(true);
		await sleep(80);
		const { minimalSpec } = await import(
			"../../../../packages/host/src/contract/vm.contract.js"
		);
		const caps = await composite.capabilities();
		const s = minimalSpec("box-vm-1", caps);
		await expect(
			composite.define({
				...s,
				disks: s.disks.map((d) => ({ ...d, volume: "x-disk0.qcow2" })),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("the last list is kept through a restart: a box that is away at the start is still listed", async () => {
		const store = new Map<string, Machine[]>();
		const offline: OfflineMachines = {
			load: (box) => store.get(box) ?? [],
			save: (box, machines) => void store.set(box, machines),
			forget: (box) => void store.delete(box),
		};
		const first = await setup({ offline });
		await first.composite.list();
		expect(store.get(first.id)?.map((m) => m.name)).toEqual(["box-vm-1"]);
		// a new composite, a box that is not there
		const box = await emptyBox();
		boxes.push(box);
		box.setAway(true);
		await sleep(50);
		const again = createCompositeVm({ local: createMockVm(), offline });
		again.attach(first.id, box.driver, connectionLink(box.connection, "box-2"));
		const all = await again.list();
		expect(all.find((m) => m.name === "box-vm-1")).toMatchObject({
			offline: true,
			box: first.id,
		});
	});

	test("when the box is back the machines are read again and are no longer offline", async () => {
		const { composite, box } = await setup();
		await composite.list();
		box.setAway(true);
		await sleep(80);
		expect(
			(await composite.list()).find((m) => m.name === "box-vm-1")?.offline,
		).toBe(true);
		// it changed while it was away
		await box.vm.power("box-vm-1", "start");
		box.setAway(false);
		for (let i = 0; i < 100 && box.connection.state.link !== "online"; i++)
			await sleep(20);
		expect(box.connection.state.link).toBe("online");
		expect(
			(await composite.list()).find((m) => m.name === "box-vm-1"),
		).toMatchObject({ offline: false, state: "running" });
		await composite.power("box-vm-1", "forceOff");
	});

	test("a box that is removed takes its machines out of the lists", async () => {
		const { composite, id } = await setup();
		expect(names(await composite.list())).toContain("box-vm-1");
		composite.detach(id);
		expect(names(await composite.list())).not.toContain("box-vm-1");
		expect(composite.boxes()).toEqual([]);
	});
});

describe("the console of a machine on a box", () => {
	test("the console socket, the screenshot and the keys all go through the connection", async () => {
		const { composite, box } = await setup();
		await composite.power("box-vm-1", "start");
		// The socket is a file of box 1 (mode 0600) that a viewer connects to; the bytes go over the ssh connection.
		const path = await composite.consoleSocket("box-vm-1");
		expect(statSync(path).mode & 0o777).toBe(0o600);
		const out = join(mkdtempSync(join(tmpdir(), "neo-shot-")), "screen.png");
		await composite.screenshot("box-vm-1", out);
		expect(statSync(out).size).toBeGreaterThan(0);
		await composite.input("box-vm-1", [{ type: "key", key: "Return" }]);
		expect(box.vm.inputLog("box-vm-1").length).toBeGreaterThan(0);
		// the same calls for a machine that is not on any box are NOT_FOUND, not a socket on box 1
		await expect(composite.consoleSocket("nowhere")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await composite.power("box-vm-1", "forceOff");
	});
});

describe("memory a guest frees, on the other box", () => {
	const attached = async (box: TestBox) => {
		boxes.push(box);
		const composite = createCompositeVm({ local: createMockVm() });
		composite.attach(
			box.id,
			box.driver,
			connectionLink(box.connection, "box-2"),
		);
		return composite;
	};

	test("the box changes its own definition and says so in the machine's detail", async () => {
		const box = await emptyBox(["box-vm-1"]);
		const composite = await attached(box);
		box.vm.setFreedMemory("box-vm-1", "unset");
		expect((await composite.get("box-vm-1"))?.freedMemory?.next).toBe(false);
		expect(await composite.returnFreedMemory("box-vm-1")).toEqual({
			outcome: "added",
			reason: null,
		});
		expect((await composite.get("box-vm-1"))?.freedMemory?.next).toBe(true);
		box.vm.setFreedMemory("box-vm-1", "fixed");
		expect(await composite.returnFreedMemory("box-vm-1")).toMatchObject({
			outcome: "left",
		});
	});

	test("a box of an older release is left alone, and its connection stays", async () => {
		const box = await emptyBox(["box-vm-1"], (real) => {
			const { "vm.freedmemory": _def, ...defs } = real.defs;
			const { "vm.freedmemory": _handler, ...handlers } = real.handlers;
			return { ...real, defs, handlers } as typeof real;
		});
		const composite = await attached(box);
		box.vm.setFreedMemory("box-vm-1", "unset");
		expect(await composite.returnFreedMemory("box-vm-1")).toMatchObject({
			outcome: "left",
		});
		expect(await composite.get("box-vm-1")).not.toBeNull();
	});
});
