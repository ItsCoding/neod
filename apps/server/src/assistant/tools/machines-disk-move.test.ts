import { afterEach, beforeEach, expect, test } from "vitest";
import type { Context } from "../../context.js";
import { createMachineCreateJob } from "../../jobs/kinds/machine-create.js";
import type { JobImpl } from "../../jobs/service.js";
import { type DiskRig, diskRig, VM1 } from "../../machines/disk-move-rig.js";
import { appRouter } from "../../routers/index.js";
import {
	createRegistry,
	registerToolModules,
	type ToolCtx,
} from "../registry.js";
import { machineModule } from "./machines.js";

// `machine_disk_move`, and the place of `machine_create` and `machine_get`, through the real routers and the real jobs. The data disks
// are "Films" (disk1) and "Games" (disk2).

let rig: DiskRig;
beforeEach(async () => {
	rig = await diskRig({ running: true });
	rig.jobs.register(
		createMachineCreateJob({ stepDelayMs: () => 0 }) as JobImpl<unknown>,
	);
});
afterEach(() => rig.dispose());

function toolCtx(owner = false): ToolCtx {
	const caller = appRouter.createCaller({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {
			guard: rig.machines.guard,
			machines: rig.machines,
			jobs: rig.jobs,
			diskMoves: rig.moves,
		},
		deps: {
			db: rig.db,
			clock: Date.now,
			config: { features: [] },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context);
	return {
		chatId: "chat-1",
		runId: "run-1",
		signal: new AbortController().signal,
		caller,
		audit: () => {},
		access: () => undefined,
		machines: {
			granted: () => false,
			created: () => {},
			active: () => undefined,
			setActive: () => {},
		},
		ownerControls: () => owner,
		emit: () => {},
	} as unknown as ToolCtx;
}

async function run(name: string, input: unknown, ctx = toolCtx()) {
	const registry = createRegistry();
	registerToolModules(registry, {}, [
		machineModule({ jobWait: { timeoutMs: 10_000, pollMs: 5 } }),
	]);
	const def = registry.tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	return def.execute(def.input.parse(input), ctx);
}
const move = (over: Record<string, unknown> = {}, ctx?: ToolCtx) =>
	run(
		"machine_disk_move",
		{ name: VM1, target: "vda", to: "Films", ...over },
		ctx,
	);
const poolNow = async (name = VM1) =>
	(await rig.host.get(name))?.disks[0]?.pool;

test("a running machine is refused unless the shutdown was agreed to, and nothing happens", async () => {
	await expect(move()).rejects.toThrow(/is running\. Shut it down first/);
	expect(await poolNow()).toBe("neo-vms");
	expect((await rig.host.get(VM1))?.state).toBe("running");
});

test("moves the disk to the place with that name, and the machine runs again", async () => {
	const result = await move({ to: "films", shutDown: true });
	expect(result.text).toMatch(
		/^Moved the disk vda of vm-1 to films\. The old file is kept/,
	);
	expect(await poolNow()).toBe("neo-disk1");
	expect((await rig.host.get(VM1))?.state).toBe("running");
	const got = await run("machine_get", { name: VM1 });
	expect(got.text).toMatch(/^disk vda: .*, on Films\)$/m);
});

test("an unknown place is answered with the places there are", async () => {
	rig.disks.disk2.state = "missing";
	await expect(move({ to: "/mnt/ssd" })).rejects.toThrow(
		/There is no place with the name \/mnt\/ssd\. The places are: system \(System disk, .* free\), disk1 \(Films, .*\), disk2 \(Games, not connected\)\./,
	);
});

test("no path can be given: the tool takes a machine, a disk and a place", async () => {
	await expect(move({ shutDown: true, path: "/etc/shadow" })).rejects.toThrow(
		/Unrecognized key/,
	);
	expect(await poolNow()).toBe("neo-vms");
});

test("waits while the owner has the console", async () => {
	await expect(move({ shutDown: true }, toolCtx(true))).rejects.toThrow(
		"The owner has the console",
	);
	expect(await poolNow()).toBe("neo-vms");
});

test("machine_create puts the disk on the place that is named, and refuses one that is not there", async () => {
	const input = {
		name: "vm-2",
		preset: "linux",
		source: { kind: "blank" },
		vcpus: 1,
		memoryMiB: 512,
		diskGiB: 1,
		diskBus: "virtio",
		network: { kind: "nat" },
		startAfter: false,
	};
	await expect(
		run("machine_create", { ...input, place: "Music" }),
	).rejects.toThrow("There is no place with the name Music");
	const made = await run("machine_create", { ...input, place: "Games" });
	expect(made.text).toMatch(/^Created vm-2\./);
	expect(await poolNow("vm-2")).toBe("neo-disk2");
});
