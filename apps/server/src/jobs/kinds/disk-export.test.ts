import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import type { link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVm, type HostDrivers, type VmDriver } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeRestic, IMAGE } from "../../backups/docker/mock-restic.js";
import { offlineInaccessiblePaths } from "../offline-paths.js";
import {
	createDiskExportJob,
	exportBaseName,
	exportExtension,
} from "./disk-export.js";
import type { RunTool } from "./machine-create.js";

const JOB = "abcdefghijkl";
const STAMP = "20261030-1432";
let base: string;
let exportsDir: string;
let stagingDir: string;
let nasDir: string;
let vm: VmDriver;

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-export-")));
	exportsDir = join(base, "exports");
	stagingDir = join(base, "staging");
	nasDir = join(base, "mnt", "nas");
	mkdirSync(nasDir, { recursive: true });
	vm = createMockVm();
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

const params = (over: Record<string, unknown> = {}) => ({
	name: "haos",
	target: "vda",
	pool: "neo-vms",
	volume: "haos-disk0.qcow2",
	sourceFormat: "qcow2",
	format: "vmdk",
	destination: "exports",
	exportsDir,
	stagingDir,
	nasDir: null,
	stamp: STAMP,
	...over,
});

/** What `qemu-img info` prints for a copy that is one file; the mock's volumes are not real images. */
const selfContained: RunTool = async (_file, args) =>
	JSON.stringify({ format: args[3], "virtual-size": 1024 });

function run(
	over: Record<string, unknown> = {},
	driver: VmDriver = vm,
	rules: { roots?: string[]; forbidden?: string[] } = {
		roots: [join(base, "mnt")],
		forbidden: [],
	},
	runTool: RunTool = selfContained,
	linkFile?: typeof link,
) {
	const job = createDiskExportJob({ nas: rules, runTool, link: linkFile });
	const steps: string[] = [];
	const progress: Array<number | null> = [];
	const controller = new AbortController();
	const ctx = {
		id: JOB,
		params: job.params.parse(params(over)),
		host: { vm: driver } as unknown as HostDrivers,
		signal: controller.signal,
		step: (i: number, s: string) => steps.push(`${i}:${s}`),
		progress: (percent: number | null) => progress.push(percent),
		log: () => {},
	};
	return {
		steps,
		progress,
		controller,
		result: job.run(
			ctx as unknown as Parameters<typeof job.run>[0],
		) as Promise<{
			file: string;
			sizeBytes: number;
			destination: string;
		}>,
	};
}

describe("export names", () => {
	test("<machine>-<target>-<stamp>.<ext> from safe parts only", () => {
		expect(exportBaseName("dev-box", "vda", STAMP)).toBe(
			"dev-box-vda-20261030-1432",
		);
		expect(exportBaseName("Foreign VM_1", "sda", STAMP)).toBe(
			"foreign-vm-1-sda-20261030-1432",
		);
		expect(exportBaseName("../../etc/x", "vda", STAMP)).toBe(
			"etc-x-vda-20261030-1432",
		);
		expect(exportBaseName("-rf", "vda", STAMP)).toBe("rf-vda-20261030-1432");
		expect(exportBaseName("€€€", "vda", STAMP)).toBe(
			"machine-vda-20261030-1432",
		);
		expect(exportBaseName("a".repeat(200), "vda", STAMP).length).toBeLessThan(
			100,
		);
	});
	test.each([
		["vhdx", "vhdx"],
		["vmdk", "vmdk"],
		["raw", "img"],
		["qcow2-compressed", "qcow2"],
	] as const)("%s is written as .%s", (format, ext) => {
		expect(exportExtension(format)).toBe(ext);
	});
});

describe("disk.export job", () => {
	test("copies the disk to staging, converts it next to the destination and links the final name; staging is gone", async () => {
		const seenSrc: string[] = [];
		const driver: VmDriver = {
			...vm,
			get: vm.get.bind(vm),
			downloadVolume: async (pool, name, file) => {
				seenSrc.push(`${pool}/${name}`);
				await vm.downloadVolume(pool, name, file);
			},
			convertImage: vm.convertImage.bind(vm),
		};
		const { result, steps, progress } = run({}, driver);
		const done = await result;
		expect(done).toMatchObject({
			file: `haos-vda-${STAMP}.vmdk`,
			destination: "exports",
		});
		expect(seenSrc).toEqual(["neo-vms/haos-disk0.qcow2"]);
		expect(existsSync(join(exportsDir, done.file))).toBe(true);
		expect(readFileSync(join(exportsDir, done.file), "utf8")).toContain("vmdk");
		expect(statSync(join(exportsDir, done.file)).mode & 0o777).toBe(0o600);
		// no part file and no staging directory remain
		expect(readdirSync(exportsDir)).toEqual([done.file]);
		expect(existsSync(join(stagingDir, JOB))).toBe(false);
		expect(steps).toEqual([
			"0:running",
			"0:done",
			"1:running",
			"1:done",
			"2:running",
			"2:done",
		]);
		expect(progress.length).toBeGreaterThan(0);
	});

	test("a copy that names a backing file (an overlay of an external snapshot) is refused before anything is converted", async () => {
		let converted = false;
		const driver: VmDriver = {
			...vm,
			get: vm.get.bind(vm),
			downloadVolume: vm.downloadVolume.bind(vm),
			convertImage: async () => {
				converted = true;
			},
		};
		const overlay: RunTool = async (_file, args) =>
			JSON.stringify({
				format: args[3],
				"backing-filename": "/var/lib/libvirt/images/neo-vms/haos-disk0.qcow2",
				"full-backing-filename":
					"/var/lib/libvirt/images/neo-vms/haos-disk0.qcow2",
			});
		await expect(
			run({}, driver, undefined, overlay).result,
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Delete the external snapshots"),
		});
		expect(converted).toBe(false);
		expect(existsSync(join(stagingDir, JOB))).toBe(false);
		expect(readdirSync(exportsDir)).toEqual([]);
	});

	test("the copy is described as the format the disk has, by name, on the staging file only", async () => {
		const calls: string[][] = [];
		await run({ sourceFormat: "raw" }, vm, undefined, async (file, args) => {
			calls.push([file, ...args]);
			return selfContained(file, args, {} as never);
		}).result;
		expect(calls).toEqual([
			[
				"qemu-img",
				"info",
				"--output=json",
				"-f",
				"raw",
				"--",
				join(stagingDir, JOB, "disk.img"),
			],
		]);
	});

	test("a file system without hard links (a NAS mount) gets a copy; an existing name is still never overwritten", async () => {
		const noLinks = async () => {
			throw Object.assign(new Error("Operation not permitted"), {
				code: "EPERM",
			});
		};
		const first = await run({}, vm, undefined, selfContained, noLinks).result;
		const second = await run({}, vm, undefined, selfContained, noLinks).result;
		expect([first.file, second.file]).toEqual([
			`haos-vda-${STAMP}.vmdk`,
			`haos-vda-${STAMP}-2.vmdk`,
		]);
		// no part file remains, both files are the converted disk, only the owner can read them
		expect(readdirSync(exportsDir).sort()).toEqual(
			[first.file, second.file].sort(),
		);
		expect(readFileSync(join(exportsDir, first.file), "utf8")).toContain(
			"vmdk",
		);
		expect(statSync(join(exportsDir, second.file)).mode & 0o777).toBe(0o600);
	});

	test("any other failure to link is a failure of the export", async () => {
		const broken = async () => {
			throw Object.assign(new Error("Input/output error"), { code: "EIO" });
		};
		await expect(
			run({}, vm, undefined, selfContained, broken).result,
		).rejects.toThrow("Input/output error");
		expect(readdirSync(exportsDir)).toEqual([]);
	});

	test("an existing export is never overwritten: -2, -3", async () => {
		const first = await run().result;
		const second = await run().result;
		const third = await run().result;
		expect([first.file, second.file, third.file]).toEqual([
			`haos-vda-${STAMP}.vmdk`,
			`haos-vda-${STAMP}-2.vmdk`,
			`haos-vda-${STAMP}-3.vmdk`,
		]);
		expect(readdirSync(exportsDir).sort()).toHaveLength(3);
	});

	test("a running machine is CONFLICT and nothing is copied", async () => {
		let copied = false;
		const driver: VmDriver = {
			...vm,
			get: vm.get.bind(vm),
			downloadVolume: async () => {
				copied = true;
			},
		};
		await expect(
			run(
				{ name: "dev-debian-01", volume: "dev-debian-01-disk0.qcow2" },
				driver,
			).result,
		).rejects.toThrow("Shut down dev-debian-01 before exporting");
		expect(copied).toBe(false);
		expect(existsSync(join(stagingDir, JOB))).toBe(false);
	});

	describe("of a running machine", () => {
		const SCRATCH = `neo-backup-${JOB}-vda.qcow2`;
		const live = (over: Record<string, unknown> = {}) => ({
			name: "dev-debian-01",
			volume: "dev-debian-01-disk0.qcow2",
			running: true,
			...over,
		});
		/** The mock driver with its calls written down, in order. */
		function watched(over: Partial<VmDriver> = {}) {
			const calls: string[] = [];
			const driver: VmDriver = {
				...vm,
				get: vm.get.bind(vm),
				backupDisk: async (name, target, opts) => {
					calls.push(`backup ${name} ${target} ${opts.id} ${opts.quiesce}`);
					return vm.backupDisk(name, target, opts);
				},
				downloadVolume: async (pool, name, file) => {
					calls.push(`download ${pool}/${name}`);
					await vm.downloadVolume(pool, name, file);
				},
				deleteVolume: async (pool, name) => {
					calls.push(`delete ${pool}/${name}`);
					await vm.deleteVolume(pool, name);
				},
				convertImage: vm.convertImage.bind(vm),
				...over,
			};
			return { calls, driver };
		}
		const scratchLeft = async () =>
			(await vm.volumes("neo-vms")).filter((v) =>
				v.name.startsWith("neo-backup-"),
			);

		test("a running machine exports without being stopped: backup, copy out of the pool copy, delete it, convert", async () => {
			const { calls, driver } = watched();
			const done = await run(live(), driver).result;
			expect(calls).toEqual([
				`backup dev-debian-01 vda ${JOB} true`,
				`download neo-vms/${SCRATCH}`,
				`delete neo-vms/${SCRATCH}`,
			]);
			expect(done.file).toBe(`dev-debian-01-vda-${STAMP}.vmdk`);
			expect(existsSync(join(exportsDir, done.file))).toBe(true);
			expect((await vm.get("dev-debian-01"))?.state).toBe("running");
			expect(await scratchLeft()).toEqual([]);
			expect(existsSync(join(stagingDir, JOB))).toBe(false);
			expect(readdirSync(exportsDir)).toEqual([done.file]);
		});

		test("the copy is read as the qcow2 backupDisk wrote, whatever format the disk has", async () => {
			const calls: string[][] = [];
			await run(
				live({ sourceFormat: "raw" }),
				vm,
				undefined,
				async (file, args) => {
					calls.push([file, ...args]);
					return selfContained(file, args, {} as never);
				},
			).result;
			expect(calls[0]).toEqual([
				"qemu-img",
				"info",
				"--output=json",
				"-f",
				"qcow2",
				"--",
				join(stagingDir, JOB, "disk.img"),
			]);
		});

		test("progress follows the backup", async () => {
			const { driver } = watched({
				backupDisk: async (name, target, opts) => {
					opts.onProgress?.(40);
					opts.onProgress?.(100);
					return vm.backupDisk(name, target, opts);
				},
			});
			const { result, progress } = run(live(), driver);
			await result;
			expect(progress).toContain(40);
		});

		test("a failing backup ends the job, copies nothing and leaves nothing", async () => {
			const { calls, driver } = watched({
				backupDisk: async () => {
					throw new Error("backup refused");
				},
			});
			await expect(run(live(), driver).result).rejects.toThrow(
				"backup refused",
			);
			expect(calls.some((c) => c.startsWith("download"))).toBe(false);
			expect(existsSync(join(stagingDir, JOB))).toBe(false);
			expect(readdirSync(exportsDir)).toEqual([]);
		});

		test("the scratch volume goes when the copy out fails", async () => {
			const { driver } = watched({
				downloadVolume: async () => {
					throw new Error("virsh vol-download failed");
				},
			});
			await expect(run(live(), driver).result).rejects.toThrow("vol-download");
			expect(await scratchLeft()).toEqual([]);
			expect(existsSync(join(stagingDir, JOB))).toBe(false);
		});

		test("the scratch volume goes when the conversion fails", async () => {
			const { driver } = watched({
				convertImage: async () => {
					throw new Error("qemu-img: No space left on device");
				},
			});
			await expect(run(live(), driver).result).rejects.toThrow("No space left");
			expect(await scratchLeft()).toEqual([]);
			expect(readdirSync(exportsDir)).toEqual([]);
		});

		test("a scratch volume that cannot be removed fails the export instead of filling the pool silently", async () => {
			const { driver } = watched({
				deleteVolume: async () => {
					throw new Error("pool busy");
				},
			});
			await expect(run(live(), driver).result).rejects.toThrow("pool busy");
			expect(readdirSync(exportsDir)).toEqual([]);
		});

		test("a cancel reaches backupDisk", async () => {
			let saw: AbortSignal | undefined;
			const { driver } = watched({
				backupDisk: async (_n, _t, opts) => {
					saw = opts.signal;
					await new Promise((_, reject) =>
						opts.signal?.addEventListener("abort", () =>
							reject(new Error("The copy was cancelled")),
						),
					);
					throw new Error("unreachable");
				},
			});
			const { result, controller } = run(live(), driver);
			await new Promise((done) => setTimeout(done, 20));
			controller.abort();
			await expect(result).rejects.toThrow("cancelled");
			expect(saw?.aborted).toBe(true);
			expect(existsSync(join(stagingDir, JOB))).toBe(false);
		});

		test("a stopped machine of a running-mode job is copied by the same primitive (it was shut down meanwhile)", async () => {
			const { calls, driver } = watched();
			const done = await run(
				live({ name: "haos", volume: "haos-disk0.qcow2" }),
				driver,
			).result;
			expect(calls[0]).toBe(`backup haos vda ${JOB} true`);
			expect(done.file).toBe(`haos-vda-${STAMP}.vmdk`);
		});
	});

	test("a machine that was started while its disk was copied fails the export (no inconsistent copy)", async () => {
		const driver: VmDriver = {
			...vm,
			get: vm.get.bind(vm),
			downloadVolume: async (pool, name, file) => {
				await vm.downloadVolume(pool, name, file);
				await vm.power("haos", "start");
			},
		};
		await expect(run({}, driver).result).rejects.toThrow("was started");
		expect(existsSync(join(exportsDir, `haos-vda-${STAMP}.vmdk`))).toBe(false);
		expect(existsSync(join(stagingDir, JOB))).toBe(false);
	});

	test("staging and the part file are removed when the conversion fails", async () => {
		const driver: VmDriver = {
			...vm,
			get: vm.get.bind(vm),
			downloadVolume: vm.downloadVolume.bind(vm),
			convertImage: async (_src, dst) => {
				writeFileSync(dst, "half");
				throw new Error("qemu-img: No space left on device");
			},
		};
		await expect(run({}, driver).result).rejects.toThrow("No space left");
		expect(existsSync(join(stagingDir, JOB))).toBe(false);
		expect(readdirSync(exportsDir)).toEqual([]);
	});

	test("staging is removed when the copy fails", async () => {
		const driver: VmDriver = {
			...vm,
			get: vm.get.bind(vm),
			downloadVolume: async (_p, _n, file) => {
				writeFileSync(file, "partial");
				throw new Error("virsh vol-download failed");
			},
		};
		await expect(run({}, driver).result).rejects.toThrow("vol-download");
		expect(existsSync(join(stagingDir, JOB))).toBe(false);
	});

	test("a cancel reaches the conversion and leaves nothing behind", async () => {
		let sawSignal = false;
		let reached: () => void = () => {};
		const converting = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const driver: VmDriver = {
			...vm,
			get: vm.get.bind(vm),
			downloadVolume: vm.downloadVolume.bind(vm),
			convertImage: async (_src, dst, _f, _p, opts) => {
				writeFileSync(dst, "half");
				await new Promise((_, reject) => {
					opts?.signal?.addEventListener("abort", () => {
						sawSignal = true;
						reject(new Error("The conversion was cancelled"));
					});
					reached();
				});
			},
		};
		const { result, controller } = run({}, driver);
		// not after a time: the copy before the conversion takes as long as the disk takes
		await converting;
		controller.abort();
		await expect(result).rejects.toThrow("cancelled");
		expect(sawSignal).toBe(true);
		expect(existsSync(join(stagingDir, JOB))).toBe(false);
		expect(readdirSync(exportsDir)).toEqual([]);
	});

	test("the NAS destination is checked again when the job starts and written there", async () => {
		const done = await run({ destination: "nas", nasDir }).result;
		expect(done).toMatchObject({ destination: "nas" });
		expect(existsSync(join(nasDir, done.file))).toBe(true);
		expect(existsSync(join(exportsDir, done.file))).toBe(false);
	});

	test.each([
		[
			"a path outside the allowed roots",
			() => ({ nasDir: join(base, "outside") }),
		],
		["no NAS folder at all", () => ({ nasDir: null })],
	])(
		"the NAS destination with %s is refused before anything is copied",
		async (_what, over) => {
			mkdirSync(join(base, "outside"), { recursive: true });
			let copied = false;
			const driver: VmDriver = {
				...vm,
				get: vm.get.bind(vm),
				downloadVolume: async () => {
					copied = true;
				},
			};
			await expect(
				run({ destination: "nas", ...over() }, driver).result,
			).rejects.toThrow();
			expect(copied).toBe(false);
		},
	);

	test("a NAS folder that became a symlink is refused when the job starts", async () => {
		const real = join(base, "mnt", "real");
		mkdirSync(real);
		const { symlinkSync } = await import("node:fs");
		symlinkSync(real, join(base, "mnt", "link"));
		await expect(
			run({ destination: "nas", nasDir: join(base, "mnt", "link") }).result,
		).rejects.toThrow(/symbolic link/);
	});

	test("hostile parameters are refused when the job is read", () => {
		const job = createDiskExportJob();
		for (const bad of [
			params({ format: "iso" }),
			params({ target: "../x" }),
			params({ exportsDir: "/var/lib/neo/../../etc" }),
			params({ stamp: "x" }),
			params({ pool: "neo-iso" }),
			params({ destination: "elsewhere" }),
			params({ volume: "../disk" }),
		])
			expect(job.params.safeParse(bad).success, JSON.stringify(bad)).toBe(
				false,
			);
	});

	test("it is offline (it reads disks a guest wrote) and asks for the NAS path to be writable", () => {
		const job = createDiskExportJob();
		expect(job.offline).toBe(true);
		const p = job.params.parse(params({ destination: "nas", nasDir }));
		expect(job.readWritePaths?.(p)).toEqual([nasDir]);
		expect(job.readWritePaths?.(job.params.parse(params()))).toEqual([]);
	});
});

describe("an export into the restic repository", () => {
	const PASSWORD = "e".repeat(43);

	// What the server does after it starts the job: the password goes in a file of the job's folder (`base` here).
	const handOver = () =>
		writeFileSync(join(base, "restic.password"), PASSWORD, { mode: 0o600 });

	function runRestic(over: Record<string, unknown> = {}, sandbox = false) {
		const restic = new FakeRestic(() => 1);
		restic.repo = { password: PASSWORD, snapshots: [] };
		const repoDir = join(base, "mnt", "nas", "repo");
		mkdirSync(repoDir, { recursive: true });
		handOver();
		const job = createDiskExportJob({
			runTool: selfContained,
			// The sandbox case injects nothing: the job finds the cache folder in the environment, as it does on a host.
			...(sandbox
				? {}
				: { resticDeps: () => ({ cacheDir: join(base, "cache") }) }),
		});
		const ctx = {
			id: JOB,
			params: job.params.parse(
				params({
					destination: "nas",
					restic: { repoDir, image: IMAGE },
					...over,
				}),
			),
			host: {
				vm,
				docker: { runOnce: restic.runOnce },
			} as unknown as HostDrivers,
			dir: base,
			signal: new AbortController().signal,
			step: () => {},
			progress: () => {},
			log: () => {},
		};
		return {
			restic,
			repoDir,
			result: job.run(
				ctx as unknown as Parameters<typeof job.run>[0],
			) as Promise<{
				file: string;
				sizeBytes: number;
				destination: string;
				snapshotId?: string;
			}>,
		};
	}

	test("the converted file becomes one snapshot, and the NAS folder is not written", async () => {
		const run = runRestic();
		const out = await run.result;
		expect(out.destination).toBe("nas");
		expect(out.snapshotId).toMatch(/^[0-9a-f]{64}$/);
		const [snap] = run.restic.repo?.snapshots ?? [];
		expect(snap?.tags).toEqual(["neo", "export", "export:haos:vda"]);
		expect([...(snap?.files?.keys() ?? [])]).toEqual([`/vm/${out.file}`]);
		// nothing but the repository folder is on the share, and the staging folder is gone
		expect(readdirSync(join(base, "mnt", "nas"))).toEqual(["repo"]);
		expect(readdirSync(run.repoDir)).toEqual([]);
		expect(existsSync(join(stagingDir, JOB))).toBe(false);
		expect(JSON.stringify(run.restic.calls.map((c) => c.args))).not.toContain(
			PASSWORD,
		);
	});

	test("it works in the sandbox of an offline unit: no database, no vault key, the password only from its file", async () => {
		// The paths the real SystemdRunner hides from an offline job are mode-000 nodes, and the job's environment points at them.
		const hidden = join(base, "hidden");
		mkdirSync(hidden);
		const nodes = offlineInaccessiblePaths({
			NEO_DB: join(hidden, "neo.db"),
			NEO_SECRET_KEY: join(hidden, "secret.key"),
			NEO_UPLOADS_DIR: join(hidden, "uploads"),
		}).filter((p) => p.startsWith(hidden));
		for (const node of nodes) {
			mkdirSync(node);
			chmodSync(node, 0o000);
		}
		vi.stubEnv("NEO_DB", join(hidden, "neo.db"));
		vi.stubEnv("NEO_SECRET_KEY", join(hidden, "secret.key"));
		vi.stubEnv("NEO_RESTIC_CACHE", join(base, "cache"));
		try {
			const run = runRestic({}, true);
			const out = await run.result;
			expect(out.snapshotId).toMatch(/^[0-9a-f]{64}$/);
			// the password file is read once and deleted
			expect(existsSync(join(base, "restic.password"))).toBe(false);
			expect(run.restic.calls.every((c) => c.password === PASSWORD)).toBe(true);
		} finally {
			vi.unstubAllEnvs();
			for (const node of nodes) chmodSync(node, 0o700);
		}
	});

	test("the job needs no writable NAS folder, and a failed restic run leaves nothing behind", async () => {
		const job = createDiskExportJob();
		const p = job.params.parse(
			params({
				destination: "nas",
				nasDir,
				restic: { repoDir: join(nasDir, "repo"), image: IMAGE },
			}),
		);
		expect(job.readWritePaths?.(p)).toEqual([]);
		const run = runRestic();
		run.restic.fail.backup = "the repository is full";
		await expect(run.result).rejects.toThrow(/repository is full/);
		expect(run.restic.repo?.snapshots).toEqual([]);
		expect(existsSync(join(stagingDir, JOB))).toBe(false);
	});
});
