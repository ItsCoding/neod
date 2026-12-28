import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, createMockHelperHandle, createMockVm } from "@neo/host";
import { type NasSetting, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { minimalSpec } from "../../../../packages/host/src/contract/vm.contract.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { NasService } from "../iso/nas.js";
import { createDiskExportJob } from "../jobs/kinds/disk-export.js";
import { type JobImpl, JobService } from "../jobs/service.js";
import { isEncryptedHost } from "../preboot-host/config.js";
import { appRouter } from "../routers/index.js";
import { UnlockLog } from "../statelock/log.js";
import { StorageService } from "../storage/service.js";
import { permissiveGuard } from "./guard.js";
import { type RigDisks, rigDisks, rigPlaces } from "./places-rig.js";
import { MachineService } from "./service.js";
import { exportStamp, startExport } from "./start-export.js";

const T0 = Date.UTC(2026, 9, 30, 14, 32, 59);
let base: string;
let db: Db;
let machines: MachineService;
let jobs: JobService;
let nas: NasService;
let vm: ReturnType<typeof createMockVm>;
let guardCalls: Array<{ bytes: number; purpose: string }> = [];
let reserved = 0;
let disks: RigDisks;
let features: string[] = [];
let gate: Promise<void> | null = null;

beforeEach(async () => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-startexport-")));
	mkdirSync(join(base, "mnt", "nas"), { recursive: true });
	db = openDb(":memory:");
	runMigrations(db);
	vm = createMockVm();
	disks = rigDisks();
	const host = createHost({ NEO_HOST: "mock" });
	guardCalls = [];
	reserved = 0;
	features = ["machines", "machines.export", "machines.iso-nas"];
	gate = null;
	machines = new MachineService({
		driver: vm,
		db,
		clock: () => T0,
		places: rigPlaces(vm, disks),
		guard: {
			check: async (need) => {
				guardCalls.push(need);
				reserved += 1;
				return () => {
					reserved -= 1;
				};
			},
		},
		pollMs: 3_600_000,
	});
	await machines.start();
	jobs = new JobService({
		db,
		root: join(base, "jobs"),
		clock: () => T0,
		mode: "in-process",
		host: { ...host, vm },
	});
	const job = createDiskExportJob({
		nas: { roots: [join(base, "mnt")], forbidden: [] },
		// The mock's volumes are not real images: describe the copy as one file.
		runTool: async (_file, args) =>
			JSON.stringify({ format: args[3], "virtual-size": 1024 }),
	});
	jobs.register({
		...job,
		run: async (ctx) => {
			if (gate) await gate;
			return job.run(ctx as Parameters<typeof job.run>[0]);
		},
	} as JobImpl<unknown>);
	const storage = new StorageService({
		db,
		helper: createMockHelperHandle({
			now: () => T0,
			mountRoot: join(base, "mnt"),
		}),
		clock: () => T0,
		mountRoot: join(base, "mnt"),
		statusMaxAgeMs: 0,
	});
	await storage.add({
		name: "nas",
		server: "nas.lan",
		export: "/volume1/neo",
		version: "3",
		readOnly: false,
	});
	nas = new NasService({
		db,
		driver: vm,
		clock: () => T0,
		machines: () => machines.list(),
		storage,
	});
});
/** The ISO and export folder is the share itself: `<base>/mnt/nas`. */
const NAS_AT_SHARE: NasSetting = {
	mount: "nas",
	folder: "",
	includeSubfolders: false,
};
afterEach(async () => {
	await machines.stop();
	rmSync(base, { recursive: true, force: true });
});

function ctx(): Context {
	return {
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: {
			guard: permissiveGuard,
			machines,
			jobs,
			nas,
			exports: {
				dir: join(base, "exports"),
				stagingDir: join(base, "staging"),
			},
		},
		deps: {
			db,
			clock: () => T0,
			config: { features },
			auth: { isActive: () => true },
			// the room of the NAS folder is a test's to say, not the disk of the machine it runs on
			exportFreeBytes: () => 2 ** 40,
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context;
}
const input = (over: Record<string, unknown> = {}) => ({
	name: "haos",
	target: "vda",
	format: "vmdk" as const,
	destination: "exports" as const,
	opId: "11111111-1111-4111-8111-111111111111",
	...over,
});
const caller = () => appRouter.createCaller(ctx());
const code = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(error: unknown) => {
			if (error instanceof NeoError) return error.code;
			const cause = (error as { cause?: unknown }).cause;
			return cause instanceof NeoError ? cause.code : "other";
		},
	);
const settle = async (jobId: string) => {
	for (let i = 0; i < 200; i++) {
		const view = jobs.get(jobId);
		if (view && !["queued", "running"].includes(view.state)) {
			await jobs.ended(jobId);
			await new Promise((done) => setTimeout(done, 5));
			return view;
		}
		await new Promise((done) => setTimeout(done, 10));
	}
	throw new Error("job did not finish");
};

describe("exportStamp", () => {
	test("is yyyymmdd-hhmm in UTC", () => {
		expect(exportStamp(T0)).toBe("20261030-1432");
		expect(exportStamp(Date.UTC(2027, 0, 2, 3, 4))).toBe("20270102-0304");
	});
});

describe("machines.export", () => {
	test("exports a disk that lies on a data disk, and refuses with the disk's name while that is away", async () => {
		await machines.places.ready("disk1");
		await vm.createVolume("neo-disk1", "vm-1-disk0.qcow2", 2 ** 30, "qcow2");
		const spec = minimalSpec("vm-1", await vm.capabilities());
		await vm.define({
			...spec,
			disks: spec.disks.map((d) => ({
				...d,
				pool: "neo-disk1" as const,
				volume: "vm-1-disk0.qcow2",
			})),
		});
		await machines.refresh();
		const { jobId } = await caller().machines.export(input({ name: "vm-1" }));
		const view = await settle(jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect((await caller().machines.exports.list()).map((e) => e.file)).toEqual(
			["vm-1-vda-20261030-1432.vmdk"],
		);
		disks.disk1.state = "missing";
		await expect(
			caller().machines.export(
				input({
					name: "vm-1",
					opId: "22222222-2222-4222-8222-222222222222",
				}),
			),
		).rejects.toThrow("The disk Films is not connected");
	});

	test("exports a stopped machine's disk: the job succeeds, the file is listed, the machine is free again", async () => {
		const { jobId } = await caller().machines.export(input());
		const view = await settle(jobId);
		expect(view.state, view.message).toBe("succeeded");
		const listed = await caller().machines.exports.list();
		expect(listed.map((e) => e.file)).toEqual(["haos-vda-20261030-1432.vmdk"]);
		expect(reserved).toBe(0);
		expect(machines.list().find((m) => m.name === "haos")?.busy).toBeNull();
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((r) => r.action),
		).toContain("machine.export");
	});

	test("asks the disk guard for twice what the disk uses, purpose export", async () => {
		const detail = await vm.get("haos");
		const { jobId } = await caller().machines.export(input());
		await settle(jobId);
		expect(guardCalls).toEqual([
			{
				bytes: (detail?.disks[0]?.allocationBytes ?? 0) * 2,
				purpose: "export",
				// the file systems the two files go to, not the vm pool
				staging: join(base, "staging"),
				output: join(base, "exports"),
			},
		]);
	});

	test("export checks staging and exports, not the vm pool: a NAS export asks the NAS folder", async () => {
		await nas.set(NAS_AT_SHARE);
		const { jobId } = await caller().machines.export(
			input({ destination: "nas" }),
		);
		await settle(jobId);
		expect(guardCalls.at(-1)).toMatchObject({
			purpose: "export",
			staging: join(base, "staging"),
			output: join(base, "mnt", "nas"),
		});
	});

	test("a NAS export of a host with a backup repository goes to the repository: no NAS folder needed, the output is staged", async () => {
		const repo = {
			repoDir: join(base, "mnt", "nas", "repo"),
			image: "r@sha256:a",
		};
		let open = () => {};
		gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const context = ctx();
		(context.services as { backups?: unknown }).backups = {
			exportRepo: async () => repo,
			// what the engine does: the password goes in a file of the job (this job only needs to find it)
			givePassword: async (id: string) =>
				writeFileSync(join(jobs.dirOf(id), "restic.password"), "p".repeat(43)),
		};
		// no NAS folder is set (`nas.set` was never called): the old path would refuse
		const { jobId } = await appRouter
			.createCaller(context)
			.machines.export(input({ destination: "nas" }));
		expect(guardCalls.at(-1)).toMatchObject({
			purpose: "export",
			output: join(base, "staging"),
		});
		const started = jobs.activeParams("disk.export")[0]?.params;
		expect(started).toMatchObject({ destination: "nas", restic: repo });
		expect((started as { nasDir?: unknown } | undefined)?.nasDir).toBeNull();
		open();
		await settle(jobId);
	});

	test("a repository that is not ready refuses a NAS export instead of writing a plaintext file", async () => {
		const context = ctx();
		(context.services as { backups?: unknown }).backups = {
			exportRepo: async () => {
				throw new NeoError("UNAVAILABLE", "Set up the backup repository first");
			},
		};
		await nas.set(NAS_AT_SHARE);
		expect(
			await code(
				appRouter
					.createCaller(context)
					.machines.export(input({ destination: "nas" })),
			),
		).toBe("UNAVAILABLE");
		expect(jobs.activeParams("disk.export")).toEqual([]);
	});

	test("a host with the state lock and no backup service never writes a plain export to the NAS (review 6, N-m3)", async () => {
		const context = ctx();
		(context.services as { statelock?: unknown }).statelock = {
			configured: true,
		};
		await nas.set(NAS_AT_SHARE);
		expect(
			await code(
				appRouter
					.createCaller(context)
					.machines.export(input({ destination: "nas" })),
			),
		).toBe("UNAVAILABLE");
		expect(jobs.activeParams("disk.export")).toEqual([]);
		// the export to this host's own exports folder is not a NAS export
		const { jobId } = await appRouter
			.createCaller(context)
			.machines.export(input());
		await settle(jobId);
	});

	test("a preboot-encrypted host is held to the same rule: its unlock log says encrypted, so no plain export goes to the NAS", async () => {
		const conf = join(base, "preboot.conf");
		writeFileSync(
			conf,
			JSON.stringify({
				version: 1,
				partUuid: "0f1e2d3c-4b5a-4968-8777-6655443322ff",
				mapper: "neo-root",
				layout: "fresh",
				sshPort: 2222,
				tailscale: "host",
				createdAt: 1766300000000,
			}),
		);
		const context = ctx();
		(context.services as { statelock?: unknown }).statelock = new UnlockLog({
			db: context.deps.db,
			configured: await isEncryptedHost({
				statePath: join(base, "no-state-lock"),
				prebootPath: conf,
			}),
			now: () => 0,
		});
		await nas.set(NAS_AT_SHARE);
		expect(
			await code(
				appRouter
					.createCaller(context)
					.machines.export(input({ destination: "nas" })),
			),
		).toBe("UNAVAILABLE");
		expect(jobs.activeParams("disk.export")).toEqual([]);
	});

	test("the job carries the room it reserved, so a restart can reserve it again", async () => {
		const detail = await vm.get("haos");
		const room = (detail?.disks[0]?.allocationBytes ?? 0) * 2;
		let open = () => {};
		gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const { jobId } = await caller().machines.export(input());
		expect(jobs.activeParams("disk.export")[0]?.params).toMatchObject({
			reserveBytes: room,
		});
		open();
		await settle(jobId);
	});

	test("the machine is held while the job runs: it is busy with export, power is refused", async () => {
		let open = () => {};
		gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const { jobId } = await caller().machines.export(input());
		expect(machines.list().find((m) => m.name === "haos")?.busy).toMatchObject({
			op: "export",
		});
		expect(
			await code(
				caller().machines.power({
					name: "haos",
					action: "start",
					opId: "22222222-2222-4222-8222-222222222222",
				}),
			),
		).toBe("CONFLICT");
		expect(reserved).toBe(1);
		open();
		await settle(jobId);
		expect(machines.list().find((m) => m.name === "haos")?.busy).toBeNull();
		expect(reserved).toBe(0);
	});

	test("the hold and the room are given back when the job fails", async () => {
		vm.convertImage = async () => {
			throw new Error("qemu-img failed");
		};
		const { jobId } = await caller().machines.export(input());
		expect((await settle(jobId)).state).toBe("failed");
		expect(machines.list().find((m) => m.name === "haos")?.busy).toBeNull();
		expect(reserved).toBe(0);
		expect(existsSync(join(base, "staging", jobId))).toBe(false);
	});

	test("a machine with external snapshots is refused with a clear CONFLICT before anything is held or copied", async () => {
		vm.snapshots = async () => [
			{
				name: "before-upgrade",
				description: "",
				createdAt: 1,
				state: "shutoff",
				includesMemory: false,
				kind: "external",
				parent: null,
				current: true,
				sizeBytes: null,
				memoryBytes: null,
			},
		];
		await expect(caller().machines.export(input())).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Delete the external snapshots of haos"),
		});
		expect(guardCalls).toHaveLength(0);
		expect(jobs.list({ kind: "disk.export" })).toHaveLength(0);
		expect(machines.list().find((m) => m.name === "haos")?.busy).toBeNull();
	});

	describe("a running machine", () => {
		const running = () => input({ name: "dev-debian-01" });
		const state = () =>
			machines.list().find((m) => m.name === "dev-debian-01")?.state;

		test("is exported without being stopped: the job succeeds, the file is listed, the machine still runs and nothing of the copy is left in the pool", async () => {
			const { jobId } = await caller().machines.export(running());
			const view = await settle(jobId);
			expect(view.state, view.message).toBe("succeeded");
			expect(state()).toBe("running");
			expect(
				(await caller().machines.exports.list()).map((e) => e.file),
			).toEqual(["dev-debian-01-vda-20261030-1432.vmdk"]);
			expect(
				(await vm.volumes("neo-vms")).filter((v) =>
					v.name.startsWith("neo-backup-"),
				),
			).toEqual([]);
			expect(reserved).toBe(0);
			expect(
				machines.list().find((m) => m.name === "dev-debian-01")?.busy,
			).toBeNull();
		});

		test("power is refused during the export, and the machine is busy with it", async () => {
			let open = () => {};
			gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			const { jobId } = await caller().machines.export(running());
			expect(
				machines.list().find((m) => m.name === "dev-debian-01")?.busy,
			).toMatchObject({ op: "export" });
			for (const action of ["shutdown", "forceOff", "reboot"] as const)
				expect(
					await code(
						caller().machines.power({
							name: "dev-debian-01",
							action,
							opId: "22222222-2222-4222-8222-222222222222",
						}),
					),
				).toBe("CONFLICT");
			expect(state()).toBe("running");
			open();
			await settle(jobId);
		});

		test("the guard is asked for the scratch copy in the pool and for staging plus output; the job carries both amounts", async () => {
			const detail = await vm.get("dev-debian-01");
			const used = detail?.disks[0]?.allocationBytes ?? 0;
			let open = () => {};
			gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			const { jobId } = await caller().machines.export(running());
			expect(guardCalls).toEqual([
				{ bytes: used, purpose: "disk" },
				{
					bytes: used * 2,
					purpose: "export",
					staging: join(base, "staging"),
					output: join(base, "exports"),
				},
			]);
			expect(reserved).toBe(2);
			expect(jobs.activeParams("disk.export")[0]?.params).toMatchObject({
				running: true,
				scratchBytes: used,
				reserveBytes: used * 2,
			});
			open();
			await settle(jobId);
			expect(reserved).toBe(0);
		});

		test("a stopped machine asks the pool for nothing", async () => {
			const { jobId } = await caller().machines.export(input());
			await settle(jobId);
			expect(guardCalls.map((c) => c.purpose)).toEqual(["export"]);
			expect(jobs.activeParams("disk.export")).toEqual([]);
		});

		test("no room for the scratch copy: refused, nothing held, nothing started", async () => {
			machines = new MachineService({
				driver: vm,
				db,
				clock: () => T0,
				guard: {
					check: async (need) => {
						if (need.purpose === "disk")
							throw new NeoError("CONFLICT", "Not enough free disk space");
						reserved += 1;
						return () => {
							reserved -= 1;
						};
					},
				},
				pollMs: 3_600_000,
			});
			await machines.start();
			expect(await code(caller().machines.export(running()))).toBe("CONFLICT");
			expect(reserved).toBe(0);
			expect(
				machines.list().find((m) => m.name === "dev-debian-01")?.busy,
			).toBeNull();
			expect(jobs.list({ kind: "disk.export" })).toHaveLength(0);
		});

		test("no room for staging and output: the scratch room is given back too", async () => {
			let scratch = 0;
			machines = new MachineService({
				driver: vm,
				db,
				clock: () => T0,
				guard: {
					check: async (need) => {
						if (need.purpose === "export")
							throw new NeoError("CONFLICT", "Not enough free disk space");
						scratch += 1;
						return () => {
							scratch -= 1;
						};
					},
				},
				pollMs: 3_600_000,
			});
			await machines.start();
			expect(await code(caller().machines.export(running()))).toBe("CONFLICT");
			expect(scratch).toBe(0);
			expect(
				machines.list().find((m) => m.name === "dev-debian-01")?.busy,
			).toBeNull();
		});

		test("a machine with external snapshots is still refused", async () => {
			vm.snapshots = async () => [
				{
					name: "before-upgrade",
					description: "",
					createdAt: 1,
					state: "shutoff",
					includesMemory: false,
					kind: "external",
					parent: null,
					current: true,
					sizeBytes: null,
					memoryBytes: null,
				},
			];
			expect(await code(caller().machines.export(running()))).toBe("CONFLICT");
			expect(guardCalls).toHaveLength(0);
		});

		test("a failing export gives everything back and leaves no scratch volume", async () => {
			vm.convertImage = async () => {
				throw new Error("qemu-img failed");
			};
			const { jobId } = await caller().machines.export(running());
			expect((await settle(jobId)).state).toBe("failed");
			expect(reserved).toBe(0);
			expect(state()).toBe("running");
			expect(
				(await vm.volumes("neo-vms")).filter((v) =>
					v.name.startsWith("neo-backup-"),
				),
			).toEqual([]);
		});
	});

	test("an unknown machine and an unknown disk are NOT_FOUND", async () => {
		expect(await code(caller().machines.export(input({ name: "nope" })))).toBe(
			"NOT_FOUND",
		);
		expect(await code(caller().machines.export(input({ target: "vdz" })))).toBe(
			"NOT_FOUND",
		);
	});

	test("a refused guard stops the export and releases the hold", async () => {
		machines = new MachineService({
			driver: vm,
			db,
			clock: () => T0,
			guard: {
				check: async () => {
					throw new NeoError("CONFLICT", "Not enough free disk space");
				},
			},
			pollMs: 3_600_000,
		});
		await machines.start();
		expect(await code(caller().machines.export(input()))).toBe("CONFLICT");
		expect(machines.list().find((m) => m.name === "haos")?.busy).toBeNull();
		expect(jobs.list({ kind: "disk.export" })).toHaveLength(0);
	});

	test("needs its feature", async () => {
		features = ["machines"];
		expect(await code(caller().machines.export(input()))).toBe("UNAVAILABLE");
		expect(await code(caller().machines.exports.list())).toBe("UNAVAILABLE");
	});

	test("the NAS destination needs a NAS folder, and its feature", async () => {
		expect(
			await code(caller().machines.export(input({ destination: "nas" }))),
		).toBe("INVALID");
		features = ["machines", "machines.export"];
		expect(
			await code(caller().machines.export(input({ destination: "nas" }))),
		).toBe("UNAVAILABLE");
	});

	test("the NAS destination writes into the NAS folder; the space is checked with statfs first", async () => {
		const folder = join(base, "mnt", "nas");
		await nas.set(NAS_AT_SHARE);
		const detail = await vm.get("haos");
		await expect(
			startExport(
				ctx(),
				machines,
				input({ destination: "nas" }),
				() => (detail?.disks[0]?.allocationBytes ?? 1) - 1,
			),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("NAS"),
		});
		expect(machines.list().find((m) => m.name === "haos")?.busy).toBeNull();
		const { jobId } = await caller().machines.export(
			input({ destination: "nas" }),
		);
		const view = await settle(jobId);
		expect(view.state, view.message).toBe("succeeded");
		expect(readdirSync(folder)).toEqual(["haos-vda-20261030-1432.vmdk"]);
		// not listed as a downloadable export: only the exports directory is
		expect(await caller().machines.exports.list()).toEqual([]);
	});

	test("exports.delete removes a file; a hostile name is refused", async () => {
		const { jobId } = await caller().machines.export(input());
		await settle(jobId);
		await expect(
			caller().machines.exports.delete({ file: "../../etc/passwd" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await caller().machines.exports.delete({
			file: "haos-vda-20261030-1432.vmdk",
		});
		expect(await caller().machines.exports.list()).toEqual([]);
	});

	test("a second export of the same disk is named -2 and does not replace the first", async () => {
		await settle((await caller().machines.export(input())).jobId);
		await settle((await caller().machines.export(input())).jobId);
		expect(
			(await caller().machines.exports.list()).map((e) => e.file).sort(),
		).toEqual(["haos-vda-20261030-1432-2.vmdk", "haos-vda-20261030-1432.vmdk"]);
	});
});
