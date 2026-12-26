import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
	createMockVm,
	type HostDrivers,
	type MockVm,
	type VmDriver,
} from "@neo/host";
import { type BoxId, type JobStep, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { VIRTIO_WIN_ISO } from "../../machines/presets.js";
import { readLeftovers } from "../leftovers.js";
import {
	copiedBytes,
	createMachineCreateJob,
	MachineCreateParams,
	type RunTool,
} from "./machine-create.js";

// A machine made on one box from an image that lies on another: the image is copied into the library of the box first and
// checked there; a disk image that is imported is read from where it lies.

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a77";
const BOX: BoxId = "box-0a0a0a0a";
const MIB = 2 ** 20;
const ISO = "debian.iso";
const BYTES = Buffer.alloc(3 * MIB, 5);
let staging: string;

beforeEach(() => {
	staging = mkdtempSync(join(tmpdir(), "neo-mc-copy-"));
});
afterEach(() => {
	rmSync(staging, { recursive: true, force: true });
});

type Params = Record<string, unknown>;

function params(over: Params = {}) {
	return MachineCreateParams.parse({
		name: "new-box",
		preset: "linux",
		source: {
			kind: "iso",
			image: { pool: "neo-iso", volume: ISO },
			from: "local",
		},
		vcpus: 2,
		memoryMiB: 2048,
		diskGiB: 20,
		diskBus: "virtio",
		network: { kind: "nat" },
		startAfter: false,
		uuid: UUID,
		box: BOX,
		boxName: "box-2",
		copies: [
			{
				image: { pool: "neo-iso", volume: ISO },
				from: "local",
				bytes: BYTES.length,
				there: false,
			},
		],
		...over,
	});
}

async function put(vm: VmDriver, name: string, data: Buffer): Promise<void> {
	await vm.createVolume("neo-iso", name, data.length, "raw");
	await vm.writeVolume("neo-iso", name, data.length, Readable.from([data]));
}
async function content(vm: VmDriver, name: string): Promise<Buffer> {
	const read = await vm.readVolume("neo-iso", name);
	const parts: Buffer[] = [];
	for await (const part of read.stream) parts.push(part as Buffer);
	return Buffer.concat(parts);
}
/** What the job could have left: the image in the library, the disk of the new machine (the mocks come with others). */
const names = async (vm: VmDriver, pool: "neo-iso" | "neo-vms" = "neo-iso") =>
	(await vm.volumes(pool))
		.map((v) => v.name)
		.filter((name) => name === ISO || name.startsWith("new-box"));

async function harness(
	over: { one?: VmDriver; two?: VmDriver; runTool?: RunTool } = {},
) {
	const one = over.one ?? createMockVm();
	const two = over.two ?? createMockVm();
	const boxes: Record<string, VmDriver> = { local: one, [BOX]: two };
	const vm = { ...one, on: (box: BoxId) => boxes[box] as VmDriver };
	const helper = { call: async () => ({ ok: true }) };
	const job = createMachineCreateJob({
		runTool: over.runTool,
		stagingDir: staging,
		stepDelayMs: () => 0,
		undoWait: { maxMs: 0, pollMs: 0, sleep: async () => {} },
	});
	const steps: JobStep["state"][] = [];
	const progress: [number | null, string][] = [];
	const run = (p: ReturnType<typeof params>) =>
		job.run({
			id: "abcdef012345",
			dir: staging,
			params: p,
			host: { vm, helper, helperOf: () => helper } as unknown as HostDrivers,
			signal: new AbortController().signal,
			progress: (percent: number | null, message: string) => {
				progress.push([percent, message]);
			},
			step: (i: number, state: JobStep["state"]) => {
				steps[i] = state;
			},
			log: () => {},
		} as never);
	return { job, run, steps, progress, one, two };
}

describe("machine.create with an image from another box", () => {
	test("the steps name the copy, and the job holds both boxes", async () => {
		const h = await harness();

		expect(h.job.steps(params())).toEqual([
			"Copy debian.iso to box-2",
			"Create the disk",
			"Define the machine",
		]);
		expect(h.job.boxes?.(params())).toEqual([BOX]);
		expect(
			h.job.boxes?.(
				params({
					box: "local",
					source: {
						kind: "iso",
						image: { pool: "neo-iso", volume: ISO },
						from: BOX,
					},
					copies: [
						{
							image: { pool: "neo-iso", volume: ISO },
							from: BOX,
							bytes: 1,
							there: false,
						},
					],
				}),
			),
		).toEqual([BOX]);
	});

	test("the image is copied into the box's library, the machine installs from there, and the copy stays", async () => {
		const h = await harness();
		await put(h.one, ISO, BYTES);

		await h.run(params());

		expect(h.steps).toEqual(["done", "done", "done"]);
		expect((await content(h.two, ISO)).equals(BYTES)).toBe(true);
		const machine = await h.two.get("new-box");
		expect(machine?.cdroms[0]?.image).toEqual({
			pool: "neo-iso",
			volume: ISO,
		});
		expect(await h.one.get("new-box")).toBeNull();
		expect(h.progress.some(([p, m]) => p !== null && /Copying/.test(m))).toBe(
			true,
		);
		expect(readLeftovers(staging)).toEqual([]);
	});

	test("an image of the NAS becomes a library image of the box", async () => {
		const h = await harness();
		const share = mkdtempSync(join(staging, "share-"));
		writeFileSync(join(share, ISO), BYTES);
		await (h.one as MockVm).setNasPools([{ pool: "neo-nas", path: share }]);
		const image = { pool: "neo-nas", volume: ISO };

		await h.run(
			params({
				source: { kind: "iso", image, from: "local" },
				copies: [{ image, from: "local", bytes: BYTES.length, there: false }],
			}),
		);

		expect((await h.two.get("new-box"))?.cdroms[0]?.image).toEqual({
			pool: "neo-iso",
			volume: ISO,
		});
	});

	test("an image that is there already is compared, not copied", async () => {
		const h = await harness();
		await put(h.one, ISO, BYTES);
		await put(h.two, ISO, BYTES);

		await h.run(
			params({
				copies: [
					{
						image: { pool: "neo-iso", volume: ISO },
						from: "local",
						bytes: BYTES.length,
						there: true,
					},
				],
			}),
		);

		expect(await h.two.get("new-box")).not.toBeNull();
		expect(h.job.steps(params({ copies: undefined }))[0]).toBe(
			"Create the disk",
		);
	});

	test("each image has its own step: the first stays checked when the second fails", async () => {
		const two = createMockVm();
		let written = 0;
		const h = await harness({
			two: {
				...two,
				writeVolume: async (...args: Parameters<MockVm["writeVolume"]>) => {
					if (written++ > 0)
						throw new NeoError("CONFLICT", "There is not enough free space");
					return two.writeVolume(...args);
				},
			} as MockVm,
		});
		const second = "second.iso";
		await put(h.one, ISO, BYTES);
		await put(h.one, second, BYTES);
		const both = params({
			copies: [ISO, second].map((volume) => ({
				image: { pool: "neo-iso", volume },
				from: "local",
				bytes: BYTES.length,
				there: false,
			})),
		});

		expect(h.job.steps(both).slice(0, 2)).toEqual([
			"Copy debian.iso to box-2",
			"Copy second.iso to box-2",
		]);
		await expect(h.run(both)).rejects.toThrow("not enough free space");

		expect(h.steps).toEqual(["done", "failed"]);
		expect(await names(h.two)).toEqual([ISO]);
	});

	test("an image that is only compared is named as a check", async () => {
		const h = await harness();
		const copy = {
			image: { pool: "neo-iso", volume: ISO },
			from: "local",
			bytes: BYTES.length,
			there: true,
		};

		expect(h.job.steps(params({ copies: [copy] }))[0]).toBe(
			"Check debian.iso on box-2",
		);
	});

	test("told that there are no drivers to attach, the job attaches none, whatever lies there", async () => {
		const h = await harness();
		await put(h.one, ISO, BYTES);
		expect((await h.two.volumes("neo-iso")).map((v) => v.name)).toContain(
			VIRTIO_WIN_ISO,
		);

		await h.run(
			params({
				preset: "windows11",
				memoryMiB: 4096,
				diskGiB: 64,
				drivers: false,
			}),
		);

		const attached = (await h.two.get("new-box"))?.cdroms.map(
			(c) => c.image?.volume,
		);
		expect(attached).not.toContain(VIRTIO_WIN_ISO);
	});

	test("how much of the images is on disk at a percentage: each is written, then read back", () => {
		const copy = (bytes: number, there = false) => ({
			image: { pool: "neo-iso" as const, volume: ISO },
			from: "local" as const,
			bytes,
			there,
		});

		expect(copiedBytes([copy(100), copy(100)], 0)).toBe(0);
		expect(copiedBytes([copy(100), copy(100)], 25)).toBe(100);
		expect(copiedBytes([copy(100), copy(100)], 50)).toBe(100);
		expect(copiedBytes([copy(100), copy(100)], 75)).toBe(200);
		// what is there already is read twice and written not at all
		expect(copiedBytes([copy(100, true), copy(100)], 50)).toBe(0);
		expect(copiedBytes([copy(100, true), copy(100)], 75)).toBe(100);
	});

	test("another image of the same name and size stops the job and is left alone", async () => {
		const h = await harness();
		const other = Buffer.alloc(BYTES.length, 6);
		await put(h.one, ISO, BYTES);
		await put(h.two, ISO, other);

		await expect(
			h.run(
				params({
					copies: [
						{
							image: { pool: "neo-iso", volume: ISO },
							from: "local",
							bytes: BYTES.length,
							there: true,
						},
					],
				}),
			),
		).rejects.toThrow(/box-2 has another image named debian.iso/);

		expect((await content(h.two, ISO)).equals(other)).toBe(true);
		expect(await h.two.get("new-box")).toBeNull();
		expect(await names(h.two, "neo-vms")).toEqual([]);
		expect(h.steps[0]).toBe("failed");
	});

	test("a copy that fails makes no machine and no disk", async () => {
		const two = createMockVm();
		const h = await harness({
			two: {
				...two,
				writeVolume: async () => {
					throw new NeoError("CONFLICT", "There is not enough free space");
				},
			} as MockVm,
		});
		await put(h.one, ISO, BYTES);

		await expect(h.run(params())).rejects.toThrow("not enough free space");

		expect(await names(two)).toEqual([]);
		expect(await names(two, "neo-vms")).toEqual([]);
		expect(await two.get("new-box")).toBeNull();
		expect(h.steps[0]).toBe("failed");
	});

	test("a failure after the checked copy keeps the copy and undoes the rest", async () => {
		const two = createMockVm();
		const h = await harness({
			two: {
				...two,
				define: async () => {
					throw new NeoError("INTERNAL", "define failed");
				},
			} as MockVm,
		});
		await put(h.one, ISO, BYTES);

		await expect(h.run(params())).rejects.toThrow("define failed");

		expect(await names(two)).toEqual([ISO]);
		expect(await names(two, "neo-vms")).toEqual([]);
		expect(h.steps).toEqual(["done", "done", "failed"]);
	});

	test("a disk image is read from the box it lies on and never copied into the other library", async () => {
		const runTool: RunTool = async (file, args) => {
			if (file === "qemu-img" && args[0] === "info")
				return JSON.stringify({
					"virtual-size": 2 ** 30,
					format: "qcow2",
					filename: args.at(-1),
				});
			if (file === "qemu-img" && args[0] === "convert")
				writeFileSync(args.at(-1) as string, "converted");
			return "";
		};
		const h = await harness({ runTool });
		await h.one.createVolume("neo-iso", "disk.qcow2", 2 ** 30, "qcow2");

		await h.run(
			params({
				source: {
					kind: "import",
					image: { pool: "neo-iso", volume: "disk.qcow2" },
					from: "local",
				},
				copies: undefined,
			}),
		);

		expect(await names(h.two)).toEqual([]);
		expect(await names(h.two, "neo-vms")).toEqual(["new-box-disk0.qcow2"]);
		expect(
			h.job.boxes?.(
				params({
					box: "local",
					source: {
						kind: "import",
						image: { pool: "neo-iso", volume: "disk.qcow2" },
						from: BOX,
					},
					copies: undefined,
				}),
			),
		).toEqual([BOX]);
	});
});
