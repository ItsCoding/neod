import type { HelperClient, VmDriver } from "@neo/host";
import {
	type MachineDetail,
	NeoError,
	type QemuImgInfo,
	type Snapshot,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { SnapshotSizes } from "./snapshot-sizes.js";

const GIB = 2 ** 30;

const snap = (over: Partial<Snapshot> & { name: string }): Snapshot => ({
	description: "",
	createdAt: 1,
	state: "shutoff",
	includesMemory: false,
	kind: "internal",
	parent: null,
	current: false,
	sizeBytes: null,
	memoryBytes: null,
	...over,
});

const disk = (volume: string, format = "qcow2", pool = "neo-vms") => ({
	target: "vda",
	bus: "virtio",
	pool,
	volume,
	path: `/x/${volume}`,
	format,
	capacityBytes: 1,
	allocationBytes: 1,
	readonly: false,
});

const vol = (name: string, allocationBytes: number) => ({
	name,
	path: `/x/${name}`,
	format: "qcow2",
	capacityBytes: allocationBytes,
	allocationBytes,
	mtime: null,
});

interface Rig {
	sizes: SnapshotSizes;
	refreshed: boolean[];
	helperCalls: Array<{ op: string; args: unknown }>;
	now: { value: number };
	release: () => void;
}

function rig(opts: {
	disks?: ReturnType<typeof disk>[];
	volumes?: ReturnType<typeof vol>[];
	info?: QemuImgInfo;
	helper?: "down" | "hangs" | "ok";
	timeoutMs?: number;
}): Rig {
	const refreshed: boolean[] = [];
	const helperCalls: Rig["helperCalls"] = [];
	const now = { value: 1_000_000 };
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const driver = {
		get: async () =>
			({ disks: opts.disks ?? [disk("vm-disk0.qcow2")] }) as MachineDetail,
		pools: async (o?: { refresh?: boolean }) => {
			refreshed.push(o?.refresh === true);
			return [];
		},
		volumes: async () => opts.volumes ?? [],
	} as unknown as VmDriver;
	const mode = opts.helper ?? "ok";
	const helper: HelperClient = {
		available: async () => mode !== "down",
		call: (async (op: string, args: unknown) => {
			helperCalls.push({ op, args });
			if (mode === "down")
				throw new NeoError("UNAVAILABLE", "neo-helper is not running");
			if (mode === "hangs") {
				await gate;
			}
			return (
				opts.info ?? {
					format: "qcow2",
					virtualSize: 1,
					actualSize: 1,
					backing: false,
					snapshots: [],
				}
			);
		}) as HelperClient["call"],
	};
	const sizes = new SnapshotSizes({
		driver,
		helper,
		clock: () => now.value,
		timeoutMs: opts.timeoutMs ?? 2000,
		ttlMs: 30_000,
	});
	return { sizes, refreshed, helperCalls, now, release };
}

describe("snapshot sizes", () => {
	test("external snapshot size adds the overlays and the memory file", async () => {
		const r = rig({
			volumes: [
				vol("vm-disk0.snap1.qcow2", 1000),
				vol("vm-disk1.snap1.qcow2", 500),
				vol("vm.snap1.mem", 8000),
				// not this snapshot, not this machine
				vol("vm-disk0.snap10.qcow2", 111),
				vol("vm-disk0.snap2.qcow2", 222),
				vol("vm2-disk0.snap1.qcow2", 333),
				vol("vm.snap2.mem", 444),
				vol("vm-disk0.qcow2", 99999),
			],
		});
		const out = await r.sizes.fill("vm", [
			snap({
				name: "snap1",
				kind: "external",
				includesMemory: true,
				state: "running",
			}),
		]);
		expect(out[0]).toMatchObject({ sizeBytes: 9500, memoryBytes: 8000 });
		expect(r.refreshed).toEqual([true]);
		expect(r.helperCalls).toEqual([]);
	});

	test("dots in snapshot names are literal, and a chain is matched by the known earlier names only", async () => {
		const r = rig({
			volumes: [
				vol("web-disk0.snap.qcow2", 100),
				// the overlay of `pre.snap`, taken after `snap`: not `snap`'s
				vol("web-disk0.snap.pre.snap.qcow2", 200),
				vol("web-disk0.v1.0.qcow2", 300),
				// `v1x0` would match an unescaped `v1.0`
				vol("web-disk0.v1x0.qcow2", 400),
				// an earlier snapshot that is not known (deleted) is not guessed
				vol("web-disk0.gone.snap.qcow2", 500),
			],
		});
		const out = await r.sizes.fill("web", [
			snap({ name: "snap", kind: "external" }),
			snap({ name: "pre.snap", kind: "external" }),
			snap({ name: "v1.0", kind: "external" }),
		]);
		expect(out.map((s) => [s.name, s.sizeBytes])).toEqual([
			["snap", 100],
			["pre.snap", 200],
			["v1.0", 300],
		]);
	});

	test("an external snapshot without memory has overlays only; one with no files is unknown", async () => {
		const r = rig({ volumes: [vol("vm-disk0.snap1.qcow2", 1000)] });
		const out = await r.sizes.fill("vm", [
			snap({ name: "snap1", kind: "external" }),
			snap({ name: "gone", kind: "external" }),
		]);
		expect(out[0]).toMatchObject({ sizeBytes: 1000, memoryBytes: null });
		expect(out[1]).toMatchObject({ sizeBytes: null, memoryBytes: null });
	});

	test("an internal snapshot is its vm state size, the disk delta is unknown", async () => {
		const r = rig({
			info: {
				format: "qcow2",
				virtualSize: 64 * GIB,
				actualSize: 21 * GIB,
				backing: false,
				snapshots: [
					{ name: "with-ram", vmStateSize: 2 * GIB, createdAt: 1 },
					{ name: "disk-only", vmStateSize: 0, createdAt: 2 },
				],
			},
		});
		const out = await r.sizes.fill("vm", [
			snap({ name: "with-ram", includesMemory: true, state: "running" }),
			snap({ name: "disk-only" }),
		]);
		expect(out[0]).toMatchObject({ sizeBytes: null, memoryBytes: 2 * GIB });
		expect(out[1]).toMatchObject({ sizeBytes: null, memoryBytes: null });
		expect(r.helperCalls).toEqual([
			{
				op: "qemu-img.info",
				args: { pool: "neo-vms", volume: "vm-disk0.qcow2" },
			},
		]);
	});

	test("the first qcow2 disk of the pool is asked, not a raw one or one outside the pool", async () => {
		const r = rig({
			disks: [
				disk("vm-raw.raw", "raw"),
				disk("nas.qcow2", "qcow2", "neo-nas"),
				disk("vm-disk1.qcow2"),
			],
		});
		await r.sizes.fill("vm", [
			snap({ name: "a", includesMemory: true, state: "running" }),
		]);
		expect(r.helperCalls[0]?.args).toEqual({
			pool: "neo-vms",
			volume: "vm-disk1.qcow2",
		});
	});

	test("a slow helper gives null sizes within the limit, and the late answer is used next time", async () => {
		const r = rig({
			helper: "hangs",
			timeoutMs: 50,
			info: {
				format: "qcow2",
				virtualSize: 1,
				actualSize: 1,
				backing: false,
				snapshots: [{ name: "a", vmStateSize: 777, createdAt: 1 }],
			},
		});
		const list = [snap({ name: "a", includesMemory: true, state: "running" })];
		const started = Date.now();
		const first = await r.sizes.fill("vm", list);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(first[0]).toMatchObject({ sizeBytes: null, memoryBytes: null });
		r.release();
		await new Promise((done) => setTimeout(done, 20));
		const second = await r.sizes.fill("vm", list);
		expect(second[0]?.memoryBytes).toBe(777);
		expect(r.helperCalls).toHaveLength(1);
	});

	test("the answer is cached for 30 s per machine and snapshot list", async () => {
		const r = rig({ volumes: [vol("vm-disk0.snap1.qcow2", 1000)] });
		const list = [snap({ name: "snap1", kind: "external" })];
		await r.sizes.fill("vm", list);
		await r.sizes.fill("vm", list);
		expect(r.refreshed).toHaveLength(1);
		// A new snapshot is a new list: computed again.
		await r.sizes.fill("vm", [
			...list,
			snap({ name: "snap2", kind: "external" }),
		]);
		expect(r.refreshed).toHaveLength(2);
		r.now.value += 29_000;
		await r.sizes.fill("vm", [
			...list,
			snap({ name: "snap2", kind: "external" }),
		]);
		expect(r.refreshed).toHaveLength(2);
		r.now.value += 2000;
		await r.sizes.fill("vm", [
			...list,
			snap({ name: "snap2", kind: "external" }),
		]);
		expect(r.refreshed).toHaveLength(3);
	});

	test("a helper that is down leaves internal sizes unknown and is asked again next time", async () => {
		const r = rig({ helper: "down" });
		const list = [snap({ name: "a", includesMemory: true, state: "running" })];
		const first = await r.sizes.fill("vm", list);
		expect(first[0]).toMatchObject({ sizeBytes: null, memoryBytes: null });
		await r.sizes.fill("vm", list);
		expect(r.helperCalls).toHaveLength(2);
	});

	test("a machine without snapshots asks nobody", async () => {
		const r = rig({});
		expect(await r.sizes.fill("vm", [])).toEqual([]);
		expect(r.helperCalls).toEqual([]);
		expect(r.refreshed).toEqual([]);
	});
});
