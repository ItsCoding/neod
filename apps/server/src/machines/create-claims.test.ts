import { randomUUID } from "node:crypto";
import { createMockVm } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import type { JobService } from "../jobs/service.js";
import { holdUntilEnded, restoreCreateClaims } from "./create-claims.js";
import { type DiskGuard, permissiveGuard, type Release } from "./guard.js";
import { MachineService } from "./service.js";

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a99";
const flush = () => new Promise((done) => setTimeout(done, 0));

let services: MachineService[] = [];
afterEach(async () => {
	for (const service of services) await service.stop();
	services = [];
});

function rig(guard: DiskGuard = permissiveGuard) {
	const db = openDb(":memory:");
	runMigrations(db);
	const service = new MachineService({
		driver: createMockVm(),
		db,
		clock: Date.now,
		guard,
		pollMs: 3_600_000,
	});
	services.push(service);
	const listeners: Array<(view: { state: string }) => void> = [];
	let ended: () => void = () => {};
	const endedPromise = new Promise<void>((resolve) => {
		ended = resolve;
	});
	let active: Array<{ id: string; params: unknown }> = [];
	let exporting: Array<{ id: string; params: unknown }> = [];
	let imaging: Array<{ id: string; params: unknown }> = [];
	const jobs = {
		activeParams: (kind: string) =>
			kind === "disk.export"
				? exporting
				: kind === "image.from-disk"
					? imaging
					: active,
		watch: (_id: string, listener: (view: { state: string }) => void) => {
			listeners.push(listener);
			listener({ state: "running" });
			return () => {};
		},
		ended: async () => endedPromise,
	} as unknown as JobService;
	return {
		service,
		jobs,
		listeners,
		end: ended,
		setActive: (rows: typeof active) => {
			active = rows;
		},
		setExporting: (rows: typeof active) => {
			exporting = rows;
		},
		setImaging: (rows: typeof active) => {
			imaging = rows;
		},
	};
}

const cloneParams = (over: Record<string, unknown> = {}) => ({
	name: "haos-copy",
	preset: "linux",
	source: { kind: "clone", from: "haos" },
	vcpus: 1,
	memoryMiB: 512,
	diskGiB: 10,
	diskBus: "virtio",
	network: { kind: "nat" },
	startAfter: false,
	uuid: UUID,
	...over,
});

describe("restoreCreateClaims (a restart of neod while a create job runs)", () => {
	test("the clone source is held and the name reserved again, until the job has really ended", async () => {
		const r = rig();
		await r.service.start();
		r.setActive([{ id: "abcdef012345", params: cloneParams() }]);
		await restoreCreateClaims(r.jobs, r.service);

		expect(r.service.isReserved("haos-copy")).toBe(true);
		expect(r.service.list().find((m) => m.name === "haos")?.busy).toMatchObject(
			{
				op: "export",
			},
		);
		await expect(
			r.service.power("haos", "start", randomUUID()),
		).rejects.toMatchObject({ code: "CONFLICT" });

		// the row turns cancelled, the unit is still undoing
		for (const l of r.listeners) l({ state: "cancelled" });
		await flush();
		expect(r.service.isReserved("haos-copy")).toBe(true);
		expect(
			r.service.list().find((m) => m.name === "haos")?.busy,
		).not.toBeNull();

		r.end();
		await flush();
		expect(r.service.isReserved("haos-copy")).toBe(false);
		expect(r.service.list().find((m) => m.name === "haos")?.busy).toBeNull();
	});

	test("an export job that survived the restart holds its machine until its unit has ended", async () => {
		const r = rig();
		await r.service.start();
		r.setExporting([
			{ id: "abcdef012350", params: { name: "haos", target: "vda" } },
			{ id: "abcdef012351", params: { target: "vda" } },
			{ id: "abcdef012352", params: null },
		]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(r.service.list().find((m) => m.name === "haos")?.busy).toMatchObject(
			{ op: "export" },
		);
		await expect(
			r.service.power("haos", "start", randomUUID()),
		).rejects.toMatchObject({ code: "CONFLICT" });
		for (const l of r.listeners) l({ state: "succeeded" });
		r.end();
		await flush();
		expect(r.service.list().find((m) => m.name === "haos")?.busy).toBeNull();
	});

	test("a job that copies an image takes the room for its disk and for the image again, until it has ended", async () => {
		const held = new Map<string, number>();
		const r = rig({
			...permissiveGuard,
			restore: async ({ purpose, bytes }) => {
				held.set(purpose, bytes);
				return Object.assign(() => void held.delete(purpose), {
					written: () => {},
				});
			},
		});
		await r.service.start();
		const image = { pool: "neo-iso", volume: "debian.iso" };
		r.setActive([
			{
				id: "abcdef012346",
				params: cloneParams({
					name: "made-on-two",
					box: "box-0a0a0a0a",
					source: { kind: "iso", image, from: "local" },
					reserveBytes: 5_000,
					copies: [
						{ image, from: "local", bytes: 1_000, there: false },
						{ image, from: "local", bytes: 70, there: true },
					],
				}),
			},
		]);
		await restoreCreateClaims(r.jobs, r.service);

		expect(Object.fromEntries(held)).toEqual({ create: 5_000, image: 1_000 });

		for (const l of r.listeners) l({ state: "succeeded" });
		r.end();
		await flush();
		expect(Object.fromEntries(held)).toEqual({});
	});

	test("a job that is not a clone only reserves its name", async () => {
		const r = rig();
		await r.service.start();
		r.setActive([
			{
				id: "abcdef012345",
				params: cloneParams({ source: { kind: "blank" } }),
			},
		]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(r.service.isReserved("haos-copy")).toBe(true);
		expect(r.service.list().every((m) => m.busy === null)).toBe(true);
	});

	test("parameters that are not a create request are ignored, not trusted", async () => {
		const r = rig();
		await r.service.start();
		r.setActive([
			{ id: "abcdef012345", params: { name: "x" } },
			{ id: "abcdef012346", params: null },
			{ id: "abcdef012347", params: cloneParams({ name: "-rf" }) },
		]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(r.service.isReserved("x")).toBe(false);
		expect(r.service.isReserved("-rf")).toBe(false);
	});

	test("a source that cannot be held does not stop the other claims", async () => {
		const r = rig();
		await r.service.start();
		r.setActive([
			{
				id: "abcdef012345",
				params: cloneParams({
					source: { kind: "clone", from: "nothing-here" },
				}),
			},
		]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(r.service.isReserved("haos-copy")).toBe(true);
	});
});

describe("holdUntilEnded", () => {
	test("releases once, also when the job ended before the watch was set up", async () => {
		const r = rig();
		let released = 0;
		const jobs = {
			watch: (_id: string, listener: (view: { state: string }) => void) => {
				listener({ state: "succeeded" });
				listener({ state: "succeeded" });
				return () => {};
			},
			ended: async () => {},
		} as unknown as JobService;
		holdUntilEnded(jobs, "abcdef012345", () => {
			released++;
		});
		await flush();
		expect(released).toBe(1);
		void r;
	});
});

describe("restoreCreateClaims takes the disk room of running jobs again (2c.0)", () => {
	function recordingGuard() {
		const restored: Array<Record<string, unknown>> = [];
		const progress: number[] = [];
		let released = 0;
		const guard: DiskGuard = {
			check: async () => () => {},
			restore: async (need) => {
				restored.push({ ...need });
				const release: Release = Object.assign(
					() => {
						released += 1;
					},
					{ progress: (bytes: number) => progress.push(bytes) },
				);
				return release;
			},
		};
		return { guard, restored, progress, released: () => released };
	}
	const exportParams = (over: Record<string, unknown> = {}) => ({
		name: "haos",
		target: "vda",
		pool: "neo-vms",
		volume: "haos-disk0.qcow2",
		sourceFormat: "qcow2",
		format: "vmdk",
		destination: "exports",
		exportsDir: "/nonexistent/neo/exports",
		stagingDir: "/nonexistent/neo/staging",
		nasDir: null,
		stamp: "20261104-1200",
		reserveBytes: 2_000_000,
		...over,
	});

	test("an export reservation is restored after a restart, and shrinks with the job's progress", async () => {
		const g = recordingGuard();
		const r = rig(g.guard);
		await r.service.start();
		r.setExporting([{ id: "abcdef012350", params: exportParams() }]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(g.restored).toEqual([
			{
				purpose: "export",
				bytes: 2_000_000,
				writtenBytes: 0,
				staging: "/nonexistent/neo/staging",
				output: "/nonexistent/neo/exports",
			},
		]);
		// the staging copy is half of it; 50 % of the conversion is another quarter
		for (const l of r.listeners)
			l({ state: "running", progress: 50 } as { state: string });
		expect(g.progress.at(-1)).toBe(1_500_000);
		// the room goes back when the unit has really ended, not when the row turns final
		for (const l of r.listeners) l({ state: "cancelled" });
		await flush();
		expect(g.released()).toBe(0);
		r.end();
		await flush();
		expect(g.released()).toBe(1);
	});

	test("a job that makes an image of a disk holds its machine and takes both rooms again", async () => {
		const g = recordingGuard();
		const r = rig(g.guard);
		await r.service.start();
		r.setImaging([
			{
				id: "abcdef012351",
				params: {
					name: "base.qcow2",
					origin: { kind: "machine", ref: "haos" },
					machine: "haos",
					target: "vda",
					pool: "neo-vms",
					volume: "haos-disk0.qcow2",
					sourceFormat: "qcow2",
					stagingDir: "/nonexistent/neo/staging",
					reserveBytes: 2_000_000,
					imageBytes: 1_000_000,
				},
			},
		]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(g.restored).toEqual([
			{
				purpose: "export",
				bytes: 2_000_000,
				writtenBytes: 0,
				staging: "/nonexistent/neo/staging",
				output: "/nonexistent/neo/staging",
			},
			{ purpose: "image", bytes: 1_000_000, writtenBytes: 0 },
		]);
		await expect(
			r.service.hold("haos", "export", "local"),
		).rejects.toMatchObject({ code: "CONFLICT" });
		for (const l of r.listeners) l({ state: "succeeded" });
		r.end();
		await flush();
		expect(g.released()).toBe(2);
		(await r.service.hold("haos", "export", "local"))();
	});

	test("an export of a running machine also takes the room of its copy in the machine pool, and keeps the whole export room whatever the progress", async () => {
		const g = recordingGuard();
		const r = rig(g.guard);
		await r.service.start();
		r.setExporting([
			{
				id: "abcdef012350",
				params: exportParams({ running: true, scratchBytes: 1_000_000 }),
			},
		]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(g.restored).toEqual([
			{
				purpose: "export",
				bytes: 2_000_000,
				writtenBytes: 0,
				staging: "/nonexistent/neo/staging",
				output: "/nonexistent/neo/exports",
			},
			{ purpose: "disk", bytes: 1_000_000, writtenBytes: 0 },
		]);
		// progress of the backup phase is not staging: nothing shrinks
		for (const l of r.listeners)
			l({ state: "running", progress: 80 } as { state: string });
		expect(g.progress.every((bytes) => bytes <= 0)).toBe(true);
		for (const l of r.listeners) l({ state: "succeeded" });
		r.end();
		await flush();
		expect(g.released()).toBe(2);
	});

	test("an export to the NAS asks the NAS folder, not the exports folder", async () => {
		const g = recordingGuard();
		const r = rig(g.guard);
		await r.service.start();
		r.setExporting([
			{
				id: "abcdef012350",
				params: exportParams({ destination: "nas", nasDir: "/mnt/nas/neo" }),
			},
		]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(g.restored[0]).toMatchObject({ output: "/mnt/nas/neo" });
	});

	test("an export job without reserveBytes (older than this) holds its machine and reserves nothing", async () => {
		const g = recordingGuard();
		const r = rig(g.guard);
		await r.service.start();
		r.setExporting([
			{
				id: "abcdef012350",
				params: exportParams({ reserveBytes: undefined }),
			},
		]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(g.restored).toEqual([]);
		expect(
			r.service.list().find((m) => m.name === "haos")?.busy,
		).not.toBeNull();
	});

	test("a create job's reservation is restored and shrinks with its progress", async () => {
		const g = recordingGuard();
		const r = rig(g.guard);
		await r.service.start();
		r.setActive([
			{
				id: "abcdef012345",
				params: cloneParams({ reserveBytes: 10_000 }),
			},
		]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(g.restored).toEqual([
			{ purpose: "create", bytes: 10_000, writtenBytes: 0 },
		]);
		for (const l of r.listeners)
			l({ state: "running", progress: 30 } as { state: string });
		expect(g.progress.at(-1)).toBe(3_000);
		for (const l of r.listeners) l({ state: "succeeded" });
		r.end();
		await flush();
		expect(g.released()).toBe(1);
	});

	test("a pool that is not available does not stop the other claims", async () => {
		const r = rig({
			check: async () => () => {},
			restore: async () => {
				throw new Error("pool is not active");
			},
		});
		await r.service.start();
		r.setActive([
			{ id: "abcdef012345", params: cloneParams({ reserveBytes: 10_000 }) },
		]);
		await restoreCreateClaims(r.jobs, r.service);
		expect(r.service.isReserved("haos-copy")).toBe(true);
	});
});
