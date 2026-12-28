import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createMockHelper,
	createMockVm,
	type HelperClient,
	type HostDrivers,
	type MockVm,
	qcow2Header,
	type VmDriver,
} from "@neo/host";
import {
	type DataDiskState,
	NeoError,
	poolOfPlace,
	type VmPoolName,
	vmPoolDir,
} from "@neo/shared";
import { minimalSpec } from "../../../../packages/host/src/contract/vm.contract.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { createDiskMoveJob } from "../jobs/kinds/machine-disk-move.js";
import { type JobImpl, JobService } from "../jobs/service.js";
import { DiskMoves } from "./disk-move.js";
import { type DiskGuard, permissiveGuard } from "./guard.js";
import { diskWorkOf, MachinePlaces } from "./places.js";
import { MachineService } from "./service.js";

// One server with a system disk and the data disks "Films" (disk1) and "Games" (disk2) on the mock host, for the tests of places and of
// a disk that moves between them. Its machine `vm-1` lies on the system disk. A restart of neod is `again()`: new services over the same
// database and the same host.

export const VM1 = "vm-1";
export const MIB = 2 ** 20;

/** A qcow2 disk with something in it that is not a bare header, and an empty part. */
export const content = (seed = 7): Buffer =>
	Buffer.concat([
		qcow2Header({ sizeBytes: 64 * MIB }),
		Buffer.alloc(2 * MIB + 17, seed),
		Buffer.alloc(9 * MIB),
		Buffer.alloc(1000, seed + 1),
	]);

export const fileOf = async (
	vm: Pick<VmDriver, "readVolume">,
	pool: VmPoolName,
	volume: string,
): Promise<Buffer> => {
	const parts: Buffer[] = [];
	for await (const c of (await vm.readVolume(pool, volume)).stream)
		parts.push(c as Buffer);
	return Buffer.concat(parts);
};

export interface Server {
	jobs: JobService;
	machines: MachineService;
	places: MachinePlaces;
	moves: DiskMoves;
}

export interface DiskRig extends Server {
	db: Db;
	host: MockVm;
	/** What the services call: the host itself, or what a test put in front of it. */
	uuid: string;
	disks: Record<
		"disk1" | "disk2",
		{ state: DataDiskState; name: string; files: boolean }
	>;
	calls: { op: string; args: unknown }[];
	old: { machine: string; pool: string; volume: string }[];
	now: { value: number };
	guard: { asked: { bytes: number; pool?: string }[]; full: boolean };
	/** Puts a driver and a helper in front of the host's, for the services made from now on. */
	again(front?: { vm?: VmDriver; helper?: HelperClient }): Server;
	/** The disk's file as the machine's definition names it. */
	path(name?: string, target?: string): Promise<string>;
	addMachine(name: string, pool?: VmPoolName, data?: Buffer): Promise<string>;
	dispose(): void;
}

export async function diskRig(
	opts: { running?: boolean } = {},
): Promise<DiskRig> {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "neo-disk-move-")));
	const db = openDb(":memory:");
	runMigrations(db);
	const host = createMockVm();
	for (const m of await host.list()) {
		await host.power(m.name, "forceOff").catch(() => undefined);
		await host.deleteMachine(m.name, { deleteDisks: true });
	}
	const now = { value: 1_800_000_000_000 };
	const calls: DiskRig["calls"] = [];
	const old: DiskRig["old"] = [];
	const disks: DiskRig["disks"] = {
		disk1: { state: "ready", name: "Films", files: false },
		disk2: { state: "ready", name: "Games", files: false },
	};
	const asked: DiskRig["guard"] = { asked: [], full: false };
	const guard: DiskGuard = {
		...permissiveGuard,
		async check(need) {
			asked.asked.push({
				bytes: need.bytes,
				...("pool" in need && need.pool ? { pool: need.pool } : {}),
			});
			if (asked.full) throw new NeoError("CONFLICT", "Not enough room");
			return () => {};
		},
	};
	const mock = createMockHelper({ vm: host });
	const helper = {
		available: async () => true,
		async call(op: string, args: unknown, o?: unknown) {
			calls.push({ op, args });
			if (op === "datadisk.folder") {
				disks[(args as { slot: "disk1" }).slot].files = true;
				return { ok: true };
			}
			return (mock.call as (...a: unknown[]) => Promise<unknown>)(op, args, o);
		},
	} as unknown as HelperClient;

	const make = (
		front: { vm?: VmDriver; helper?: HelperClient } = {},
	): Server => {
		const driver = front.vm ?? host;
		const help = front.helper ?? helper;
		const jobs = new JobService({
			db,
			root: join(base, "jobs"),
			clock: () => now.value,
			mode: "in-process",
			host: { vm: driver, helper: help } as unknown as HostDrivers,
		});
		const row = (slot: "disk1" | "disk2") => ({
			slot,
			name: disks[slot].name,
			state: disks[slot].state,
			removable: false,
			used: false,
			readyAt: 0,
		});
		const places = new MachinePlaces({
			driver,
			helper: help,
			disks: () => ({
				async ensureMounted(slot) {
					const at = disks[slot as "disk1"];
					if (at?.state !== "ready")
						throw new NeoError(
							"UNAVAILABLE",
							`The disk ${at?.name ?? slot} is not connected`,
						);
					return `/srv/disks/${slot}`;
				},
				seenNow: () => [row("disk1"), row("disk2")],
				list: async () => ({
					disks: (["disk1", "disk2"] as const).map((slot) => ({
						...row(slot),
						path: `/srv/disks/${slot}`,
						fsType: "ext4" as const,
						encrypted: false,
						locked: false,
						driveId: null,
						totalBytes: 1000,
						freeBytes: 600,
						lastMountedAt: null,
					})),
				}),
			}),
			work: () => diskWorkOf(jobs),
			onError: () => {},
		});
		const machines = new MachineService({
			driver,
			db,
			clock: () => now.value,
			guard,
			places,
		});
		const moves = new DiskMoves({
			db,
			clock: () => now.value,
			driver,
			helper: help,
			machines,
			jobs,
			recordOldDisks: async (machine, list) => {
				for (const d of list)
					if (!old.some((o) => o.pool === d.pool && o.volume === d.volume))
						old.push({ machine: machine.name, pool: d.pool, volume: d.volume });
			},
			onError: () => {},
			shutdownWaitMs: 300,
			shutdownPollMs: 5,
		});
		jobs.register(createDiskMoveJob(() => moves) as JobImpl<unknown>);
		return { jobs, machines, places, moves };
	};

	const addMachine: DiskRig["addMachine"] = async (
		name,
		pool = "neo-vms",
		data = content(),
	) => {
		const volume = `${name}-disk0.qcow2`;
		await host.createVolume(pool, volume, 64 * MIB, "qcow2");
		host.putVolume(pool, volume, data);
		const spec = minimalSpec(name, await host.capabilities());
		await host.define({
			...spec,
			firmware: { kind: "bios" },
			disks: spec.disks.map((d) => ({ ...d, pool, volume })),
		});
		return (await host.get(name))?.id as string;
	};
	const uuid = await addMachine(VM1);
	if (opts.running) await host.power(VM1, "start");
	const first = make();
	await first.machines.refresh();
	return {
		...first,
		db,
		host,
		uuid,
		disks,
		calls,
		old,
		now,
		guard: asked,
		again: make,
		path: async (name = VM1, target = "vda") =>
			(await host.diskFacts(name, target)).path ?? "",
		addMachine,
		dispose: () => rmSync(base, { recursive: true, force: true }),
	};
}

export const pathIn = (place: "system" | "disk1" | "disk2", volume: string) =>
	`${vmPoolDir(poolOfPlace(place))}/${volume}`;
