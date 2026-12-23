import { createMockVm } from "@neo/host";
import { AttentionItem, type HostCapacity, type Machine } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { AttentionService, computeAttention } from "./attention.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { permissiveGuard } from "./machines/guard.js";
import { MachineService } from "./machines/service.js";

const GIB = 2 ** 30;

const machine = (over: Partial<Machine>): Machine => ({
	id: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a77",
	name: "dev-01",
	title: null,
	managed: true,
	preset: "linux",
	os: { family: "linux", label: "Debian" },
	state: "running",
	pausedReason: null,
	busy: null,
	vcpus: 2,
	memoryMiB: 2048,
	maxMemoryMiB: 2048,
	diskCapacityBytes: 20 * GIB,
	diskAllocationBytes: GIB,
	ip: null,
	ipSource: null,
	autostart: false,
	firmware: "uefi",
	tpm: false,
	startedAt: null,
	stoppedAt: null,
	cpuPercent: null,
	memoryUsedMiB: null,
	box: "local",
	offline: false,
	...over,
});

const capacity = (over: Partial<HostCapacity> = {}): HostCapacity => ({
	arch: "x86_64",
	accel: "kvm",
	threads: 8,
	memoryMiB: 16384,
	assignedVcpus: 2,
	assignedMemoryMiB: 2048,
	pool: {
		capacityBytes: 100 * GIB,
		allocationBytes: 10 * GIB,
		availableBytes: 90 * GIB,
	},
	provisionedBytes: 20 * GIB,
	reservePercent: 10,
	reserveBytes: 10 * GIB,
	overcommitted: false,
	belowReserve: false,
	bridges: ["br0"],
	natAvailable: true,
	presets: ["linux", "windows11", "other"],
	...over,
});

describe("computeAttention", () => {
	test("a healthy host has nothing to report", () => {
		expect(computeAttention([machine({})], capacity())).toEqual([]);
		expect(computeAttention([], null)).toEqual([]);
	});

	test("pool below reserve is an error that names the numbers and links to Machines", () => {
		const [item] = computeAttention(
			[],
			capacity({
				belowReserve: true,
				pool: {
					capacityBytes: 100 * GIB,
					allocationBytes: 95 * GIB,
					availableBytes: 5 * GIB,
				},
			}),
		);
		expect(item).toMatchObject({
			id: "pool-below-reserve",
			level: "error",
			title: "Pool below reserve",
			href: "/machines",
		});
		expect(item?.detail).toContain("5.0 GB free");
		expect(item?.detail).toContain("10.0 GB are kept free");
	});

	test("thin disks that overcommit the pool are a warning", () => {
		const [item] = computeAttention(
			[],
			capacity({ overcommitted: true, provisionedBytes: 400 * GIB }),
		);
		expect(item).toMatchObject({
			id: "pool-overcommitted",
			level: "warn",
			title: "Thin disks overcommit the pool",
		});
		expect(item?.detail).toContain("400.0 GB");
	});

	test("a machine paused by the host running out of disk space is an error with a link to it", () => {
		const items = computeAttention(
			[
				machine({ name: "db", state: "paused", pausedReason: "ioerror" }),
				machine({ name: "by-user", state: "paused", pausedReason: "user" }),
			],
			capacity(),
		);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			id: "paused-ioerror:db",
			level: "error",
			title: "db is paused: the host ran out of disk space",
			href: "/machines/db",
		});
	});

	test("a crashed machine is an error", () => {
		const [item] = computeAttention(
			[machine({ name: "win11", state: "crashed" })],
			capacity(),
		);
		expect(item).toMatchObject({
			id: "crashed:win11",
			level: "error",
			title: "win11 crashed",
			href: "/machines/win11",
		});
	});

	test("errors come before warnings, machines by name", () => {
		const items = computeAttention(
			[
				machine({ name: "b", state: "crashed" }),
				machine({ name: "a", state: "crashed" }),
			],
			capacity({ overcommitted: true }),
		);
		expect(items.map((i) => i.id)).toEqual([
			"crashed:a",
			"crashed:b",
			"pool-overcommitted",
		]);
	});

	test("every item passes the shared schema, also for odd machine names", () => {
		const items = computeAttention(
			[
				machine({ name: "a b/../c?d=1&e#f", state: "crashed" }),
				machine({ name: "ünï €", state: "crashed" }),
				machine({ name: "x'(y)*!", state: "crashed" }),
			],
			capacity({ belowReserve: true, overcommitted: true }),
		);
		expect(items).toHaveLength(5);
		for (const item of items) {
			expect(AttentionItem.safeParse(item).success, item.id).toBe(true);
		}
		const odd = items.find((i) => i.id.startsWith("crashed:a b"));
		expect(odd?.href).toBe("/machines/a%20b%2F..%2Fc%3Fd%3D1%26e%23f");
	});
});

describe("AttentionService", () => {
	test("without the machines feature the list is empty", async () => {
		expect(await new AttentionService(undefined).list()).toEqual([]);
	});

	test("reads the machines and the pool of a mock host", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		// a pool of 100 GB with room left for 5 %: below the 10 % reserve
		const service = new MachineService({
			driver: createMockVm({ poolBytes: 440_000_000_000 }),
			db,
			clock: Date.now,
			guard: permissiveGuard,
			pollMs: 3_600_000,
		});
		await service.start();
		try {
			const items = await new AttentionService(service).list();
			expect(items.map((i) => i.id)).toContain("pool-below-reserve");
		} finally {
			await service.stop();
		}
	});

	test("a healthy mock host has no items", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const service = new MachineService({
			driver: createMockVm(),
			db,
			clock: Date.now,
			guard: permissiveGuard,
			pollMs: 3_600_000,
		});
		await service.start();
		try {
			expect(await new AttentionService(service).list()).toEqual([]);
		} finally {
			await service.stop();
		}
	});
});
