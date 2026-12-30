import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostDrivers } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AgentHelper } from "../../agent/ops.js";
import { startTestHost, type TestHost } from "../../agent/test-rig.js";
import { createImageFromDiskJob } from "./image-from-disk.js";
import { createIsoDownloadJob } from "./iso-download.js";
import { isoUploadJob } from "./iso-upload.js";
import {
	createMachineCreateJob,
	MachineCreateParams,
} from "./machine-create.js";

// The job kinds that make things in a box's library or pool: with `box` they work on that box's driver (the composite's `on(box)`).

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a77";
const ID = "b".repeat(32);

let host: TestHost;
let dir: string;
beforeEach(async () => {
	// the box's helper: a machine is deleted only after it has kept the machine's UEFI and TPM files aside
	host = await startTestHost(["box-vm-1"], undefined, {
		call: async () => ({ ok: true }),
	} as unknown as AgentHelper);
	dir = mkdtempSync(join(tmpdir(), "neo-boxjob-"));
});
afterEach(async () => {
	await host.stop();
	rmSync(dir, { recursive: true, force: true });
});

const hostOf = () => ({ vm: host.composite }) as unknown as HostDrivers;
const noop = {
	signal: new AbortController().signal,
	step: () => {},
	progress: () => {},
	log: () => {},
};

describe("jobs on box 2", () => {
	test("they say which boxes they need, and none for box 1", () => {
		const params = (box?: string) =>
			isoUploadJob.params.parse({
				uploadId: ID,
				name: "x.iso",
				file: join(dir, `${ID}.part`),
				...(box ? { box } : {}),
			});
		expect(isoUploadJob.boxes?.(params(host.box.id))).toEqual([host.box.id]);
		expect(isoUploadJob.boxes?.(params("local"))).toEqual([]);
		expect(isoUploadJob.boxes?.(params())).toEqual([]);
	});

	test("an image upload goes into box 2's library, not box 1's", async () => {
		const file = join(dir, `${ID}.part`);
		writeFileSync(file, Buffer.alloc(4096, 7));
		await isoUploadJob.run({
			...noop,
			id: "abcdef012345",
			params: isoUploadJob.params.parse({
				uploadId: ID,
				name: "up.iso",
				file,
				box: host.box.id,
			}),
			host: hostOf(),
		} as never);
		expect(
			(await host.box.vm.volumes("neo-iso")).find((v) => v.name === "up.iso"),
		).toMatchObject({ capacityBytes: 4096 });
		expect(
			(await host.local.volumes("neo-iso")).some((v) => v.name === "up.iso"),
		).toBe(false);
		expect(existsSync(file)).toBe(false);
	});

	test("an image of a disk on box 2 goes into the library that was named", async () => {
		const job = createImageFromDiskJob({
			runTool: async (_file, args) =>
				JSON.stringify({
					"virtual-size": 1024,
					format: args[args.indexOf("-f") + 1],
				}),
		});
		const disk = (await host.box.vm.get("box-vm-1"))?.disks[0];
		for (const box of [undefined, host.box.id]) {
			const params = job.params.parse({
				name: "from-two.qcow2",
				...(box ? { box } : {}),
				origin: { kind: "machine", ref: "box-vm-1" },
				machine: "box-vm-1",
				machineBox: host.box.id,
				target: disk?.target,
				pool: disk?.pool,
				volume: disk?.volume,
				sourceFormat: "qcow2",
				stagingDir: dir,
				reserveBytes: 0,
				imageBytes: 0,
			});
			expect(job.boxes?.(params)).toEqual([host.box.id]);
			await job.run({
				...noop,
				id: "abcdef012345",
				params,
				host: hostOf(),
			} as never);
			const has = async (vm: typeof host.local) =>
				(await vm.volumes("neo-iso")).some((v) => v.name === "from-two.qcow2");
			expect(await has(host.local)).toBe(true);
			expect(await has(host.box.vm)).toBe(box !== undefined);
		}
	});

	test("a machine is made on box 2 with its disk in box 2's pool", async () => {
		const job = createMachineCreateJob({
			stagingDir: dir,
			stepDelayMs: () => 0,
		});
		await job.run({
			...noop,
			id: "abcdef012345",
			params: MachineCreateParams.parse({
				name: "made-on-two",
				preset: "linux",
				source: { kind: "blank" },
				vcpus: 1,
				memoryMiB: 1024,
				diskGiB: 1,
				diskBus: "virtio",
				network: { kind: "nat" },
				startAfter: false,
				uuid: UUID,
				box: host.box.id,
			}),
			host: hostOf(),
		} as never);
		expect(await host.box.vm.get("made-on-two")).not.toBeNull();
		expect(
			(await host.box.vm.volumes("neo-vms")).some(
				(v) => v.name === "made-on-two-disk0.qcow2",
			),
		).toBe(true);
		expect(await host.local.get("made-on-two")).toBeNull();
		expect(
			(await host.local.volumes("neo-vms")).some(
				(v) => v.name === "made-on-two-disk0.qcow2",
			),
		).toBe(false);
		expect(await host.composite.boxOf("made-on-two")).toBe(host.box.id);
	});

	test("a machine is not made on box 2 under the old name of one that was renamed there", async () => {
		const vm = host.box.vm;
		const real = vm.definitions.bind(vm);
		vm.definitions = async (name) =>
			(await real(name)).map((d) => ({
				...d,
				xml: d.xml.replace("nvram/box-vm-1_VARS", "nvram/made-on-two_VARS"),
			}));
		const job = createMachineCreateJob({
			stagingDir: dir,
			stepDelayMs: () => 0,
		});
		await expect(
			job.run({
				...noop,
				id: "abcdef012345",
				params: MachineCreateParams.parse({
					name: "made-on-two",
					preset: "linux",
					source: { kind: "blank" },
					vcpus: 1,
					memoryMiB: 1024,
					diskGiB: 1,
					diskBus: "virtio",
					network: { kind: "nat" },
					startAfter: false,
					uuid: UUID,
					box: host.box.id,
				}),
				host: hostOf(),
			} as never),
		).rejects.toThrow(/belongs to a machine that is there \(box-vm-1\)/);
		expect(await vm.get("made-on-two")).toBeNull();
	});

	test("an undo whose delete lost its answer finds the machine gone and still removes the disk", async () => {
		const vm = host.box.vm;
		const real = vm.deleteMachine.bind(vm);
		// half done: the definition goes, the disk stays, the answer is lost
		vm.deleteMachine = async (name) => {
			vm.deleteMachine = real;
			await real(name, { deleteDisks: false });
			throw new NeoError("UNAVAILABLE", "the box went away");
		};
		vm.power = async () => {
			throw new NeoError("INTERNAL", "no KVM");
		};
		const log: string[] = [];
		const job = createMachineCreateJob({
			stagingDir: dir,
			stepDelayMs: () => 0,
			undoWait: { maxMs: 5_000, pollMs: 1, sleep: async () => {} },
		});
		await expect(
			job.run({
				...noop,
				log: (line: string) => log.push(line),
				id: "abcdef012345",
				params: MachineCreateParams.parse({
					name: "made-on-two",
					preset: "linux",
					source: { kind: "blank" },
					vcpus: 1,
					memoryMiB: 1024,
					diskGiB: 1,
					diskBus: "virtio",
					network: { kind: "nat" },
					startAfter: true,
					uuid: UUID,
					box: host.box.id,
				}),
				host: hostOf(),
			} as never),
		).rejects.toThrow("no KVM");
		expect(log.join(" ")).not.toMatch(/could not undo/);
		expect(await vm.get("made-on-two")).toBeNull();
		expect((await vm.volumes("neo-vms")).map((v) => v.name)).not.toContain(
			"made-on-two-disk0.qcow2",
		);
	});

	test("a clone of a machine on box 2 is made on box 2", async () => {
		const job = createMachineCreateJob({
			stagingDir: dir,
			stepDelayMs: () => 0,
		});
		await job.run({
			...noop,
			id: "abcdef012345",
			params: MachineCreateParams.parse({
				name: "clone-two",
				preset: "linux",
				source: { kind: "clone", from: "box-vm-1" },
				vcpus: 1,
				memoryMiB: 1024,
				diskGiB: 1,
				diskBus: "virtio",
				network: { kind: "nat" },
				startAfter: false,
				uuid: UUID,
				box: host.box.id,
			}),
			host: hostOf(),
		} as never);
		expect(await host.box.vm.get("clone-two")).not.toBeNull();
		expect(await host.local.get("clone-two")).toBeNull();
	});

	test("a download for box 2 puts the file into box 2's library", async () => {
		const job = createIsoDownloadJob({
			// no network in a test: the fetch is the seam
			fetch: async (_url: URL, to: string) => {
				writeFileSync(to, Buffer.alloc(2048, 3));
				return { bytes: 2048, sha256: "0".repeat(64) };
			},
		} as never);
		await job.run({
			...noop,
			id: "abcdef012345",
			params: job.params.parse({
				url: "https://203.0.113.9/dl.iso",
				name: "dl.iso",
				allowLan: false,
				dir,
				maxBytes: 1_000_000,
				box: host.box.id,
			}),
			host: hostOf(),
		} as never);
		expect(
			(await host.box.vm.volumes("neo-iso")).some((v) => v.name === "dl.iso"),
		).toBe(true);
		expect(
			(await host.local.volumes("neo-iso")).some((v) => v.name === "dl.iso"),
		).toBe(false);
	});
});
