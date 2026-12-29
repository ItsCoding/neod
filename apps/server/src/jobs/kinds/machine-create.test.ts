import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createMockVm, type HostDrivers, type VmDriver } from "@neo/host";
import { type JobStep, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { qcow2, vhd, vhdx, vmdk } from "../../../test/made-images.js";
import { formatFromName } from "../../images/heads.js";
import {
	assertSelfContained,
	createMachineCreateJob,
	defaultRunTool,
	FileTooLarge,
	limitedCommand,
	type MachineCreateDeps,
	MachineCreateParams,
	type RunTool,
} from "./machine-create.js";

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a77";
const GIB = 2 ** 30;
let staging: string;

beforeEach(() => {
	staging = mkdtempSync(join(tmpdir(), "neo-mc-staging-"));
});
afterEach(() => {
	rmSync(staging, { recursive: true, force: true });
});

type Params = Record<string, unknown>;

/** The content of an image of that name: a head that names nothing else, as the job looks at it before any tool does. */
const imageNamed = (name: string): Buffer =>
	({
		qcow2: qcow2(),
		vmdk: vmdk(),
		vhdx: vhdx(),
		vhd: vhd(),
		raw: Buffer.alloc(512),
	})[formatFromName(name) ?? "raw"];
/** The library image the job copied out last: what the fake `xz` unpacks. */
let copiedOut = "";
/** The mock holds no data of the images a test makes: the library gives each one the content its name says. */
const withImages = (vm: VmDriver): VmDriver => ({
	...vm,
	downloadVolume: async (pool, name, file) => {
		if (pool !== "neo-iso") return vm.downloadVolume(pool, name, file);
		await vm.downloadVolume(pool, name, file);
		copiedOut = name;
		if (statSync(file).size === 0) writeFileSync(file, imageNamed(name));
	},
});

function params(over: Params = {}) {
	return MachineCreateParams.parse({
		name: "new-box",
		preset: "linux",
		source: {
			kind: "iso",
			image: { pool: "neo-iso", volume: "debian-13.1.0-amd64-netinst.iso" },
		},
		vcpus: 2,
		memoryMiB: 2048,
		diskGiB: 20,
		diskBus: "virtio",
		network: { kind: "nat" },
		startAfter: true,
		uuid: UUID,
		...over,
	});
}

function harness(
	vm: VmDriver,
	runTool?: RunTool,
	extra: Partial<MachineCreateDeps> = {},
	// what the undo asks the helper to keep aside before it deletes a machine
	keep: (args: {
		name: string;
		uuid: string;
	}) => Promise<unknown> = async () => ({ ok: true }),
) {
	const helper = {
		call: (_op: string, args: { name: string; uuid: string }) => keep(args),
	};
	const job = createMachineCreateJob({
		runTool,
		stagingDir: staging,
		stepDelayMs: () => 0,
		undoWait: { maxMs: 60_000, pollMs: 1_000, sleep: async () => {} },
		...extra,
	});
	const steps: JobStep["state"][] = [];
	const log: string[] = [];
	const progress: string[] = [];
	const controller = new AbortController();
	const run = (
		p: ReturnType<typeof params>,
		onProgress?: (m: string) => void,
	) =>
		job.run({
			id: "abcdef012345",
			params: p,
			host: { vm: withImages(vm), helper } as unknown as HostDrivers,
			signal: controller.signal,
			progress: (_percent: number | null, message: string) => {
				progress.push(message);
				onProgress?.(message);
			},
			step: (i: number, state: JobStep["state"]) => {
				steps[i] = state;
			},
			log: (line: string) => log.push(line),
		});
	return { job, run, steps, log, progress, cancel: () => controller.abort() };
}

const volumeNames = async (
	vm: VmDriver,
	pool: "neo-vms" | "neo-iso" = "neo-vms",
) => (await vm.volumes(pool)).map((v) => v.name);

describe("machine.create job", () => {
	test("the job's shape: kind, three steps (two without startAfter), target, offline", () => {
		const { job } = harness(createMockVm());
		expect(job.kind).toBe("machine.create");
		expect(job.steps(params())).toEqual([
			"Create the disk",
			"Define the machine",
			"Start the machine",
		]);
		expect(job.steps(params({ startAfter: false }))).toHaveLength(2);
		expect(job.target(params())).toBe("new-box");
		expect(job.offline).toBe(true);
	});

	test("an iso source creates the disk, defines and starts, with three steps done", async () => {
		const vm = createMockVm();
		const h = harness(vm);
		const result = await h.run(params());
		expect(result).toEqual({ name: "new-box", uuid: UUID });
		expect(h.steps).toEqual(["done", "done", "done"]);
		expect(await volumeNames(vm)).toContain("new-box-disk0.qcow2");
		const machine = await vm.get("new-box");
		expect(machine).toMatchObject({
			state: "running",
			id: UUID,
			vcpus: 2,
			memoryMiB: 2048,
			diskCapacityBytes: 20 * GIB,
		});
		expect(machine?.cdroms[0]?.image?.volume).toBe(
			"debian-13.1.0-amd64-netinst.iso",
		);
		expect(machine?.bootOrder).toEqual(["cdrom", "disk"]);
	});

	test("without startAfter the machine is defined and stays stopped", async () => {
		const vm = createMockVm();
		const h = harness(vm);
		await h.run(params({ startAfter: false }));
		expect(h.steps).toEqual(["done", "done"]);
		expect((await vm.get("new-box"))?.state).toBe("stopped");
	});

	test("windows11 with the virtio drivers in the library gets them as a second CD", async () => {
		const vm = createMockVm();
		const h = harness(vm);
		await h.run(
			params({
				preset: "windows11",
				diskBus: "sata",
				source: {
					kind: "iso",
					image: { pool: "neo-iso", volume: "Win11_24H2_English_x64.iso" },
				},
				startAfter: false,
			}),
		);
		const machine = await vm.get("new-box");
		expect(machine?.cdroms.map((c) => c.image?.volume)).toEqual([
			"Win11_24H2_English_x64.iso",
			"virtio-win-0.1.266.iso",
		]);
		expect(machine).toMatchObject({ tpm: true, firmware: "uefi-secure" });
	});

	test("a failing define deletes the created volume and fails with the define message", async () => {
		const mock = createMockVm();
		const vm: VmDriver = {
			...mock,
			define: async () => {
				throw new Error("libvirt refused the definition");
			},
		};
		const h = harness(vm);
		await expect(h.run(params())).rejects.toThrow(
			"libvirt refused the definition",
		);
		expect(await volumeNames(mock)).not.toContain("new-box-disk0.qcow2");
		expect(h.steps).toEqual(["done", "failed"]);
		expect(await mock.get("new-box")).toBeNull();
	});

	test("a failing start deletes the machine and its disk", async () => {
		const mock = createMockVm();
		const vm: VmDriver = {
			...mock,
			power: async () => {
				throw new Error("no KVM");
			},
		};
		const h = harness(vm);
		await expect(h.run(params())).rejects.toThrow("no KVM");
		expect(h.steps).toEqual(["done", "done", "failed"]);
		expect(await mock.get("new-box")).toBeNull();
		expect(await volumeNames(mock)).not.toContain("new-box-disk0.qcow2");
	});

	// The delete takes the machine's UEFI and TPM files, and an older machine of this name may have left one: copied aside first.
	test.each([
		["keeps the UEFI and TPM files aside before it deletes the machine", false],
		["leaves the machine when the files cannot be kept aside", true],
	])("the undo of a machine that did not start %s", async (_what, full) => {
		const vm = createMockVm();
		vm.power = async () => {
			throw new NeoError("INTERNAL", "the start failed");
		};
		const asked: { name: string; uuid: string; there: boolean }[] = [];
		const h = harness(vm, undefined, {}, async ({ name, uuid }) => {
			asked.push({ name, uuid, there: (await vm.get(name)) !== null });
			if (full) throw new NeoError("CONFLICT", "no room");
			return { ok: true, kept: `/var/lib/libvirt/neo-firmware/${uuid}` };
		});
		await expect(h.run(params())).rejects.toThrow("the start failed");
		expect(asked).toEqual([
			expect.objectContaining({ name: "new-box", uuid: UUID, there: true }),
		]);
		if (full) {
			expect(await vm.get("new-box")).not.toBeNull();
			expect(await volumeNames(vm)).toContain("new-box-disk0.qcow2");
			expect(h.log.join("\n")).toContain("could not undo everything");
		} else {
			expect(await vm.get("new-box")).toBeNull();
			expect(h.log.join("\n")).toContain("were not deleted");
		}
	});

	test("a disk that cannot be made fails the first step and leaves nothing", async () => {
		const mock = createMockVm({ poolBytes: 10 * GIB });
		const h = harness(mock);
		await expect(h.run(params({ diskGiB: 4000 }))).rejects.toThrow();
		expect(h.steps[0]).toBe("failed");
		expect(await mock.get("new-box")).toBeNull();
	});

	test("cancel during the first step undoes it; cancel after define deletes the machine", async () => {
		const mock = createMockVm();
		const first = harness(mock);
		await expect(first.run(params(), () => first.cancel())).rejects.toThrow();
		expect(await volumeNames(mock)).not.toContain("new-box-disk0.qcow2");
		expect(await mock.get("new-box")).toBeNull();

		const other = createMockVm();
		let cancel = () => {};
		const vm: VmDriver = {
			...other,
			define: async (spec) => {
				await other.define(spec);
				cancel();
			},
		};
		const second = harness(vm);
		cancel = second.cancel;
		await expect(second.run(params())).rejects.toThrow();
		expect(second.steps[1]).toBe("done");
		expect(await other.get("new-box")).toBeNull();
		expect(await volumeNames(other)).not.toContain("new-box-disk0.qcow2");
	});

	test("a clone copies every source disk, keeps the firmware and starts with a new identity", async () => {
		const vm = createMockVm();
		await vm.power("haos", "forceOff").catch(() => {});
		await vm.addDisk("haos", 2 * GIB, "virtio");
		const source = await vm.get("haos");
		expect(source?.disks.length).toBe(2);
		const h = harness(vm);
		await h.run(
			params({
				name: "haos-copy",
				source: { kind: "clone", from: "haos" },
				startAfter: false,
			}),
		);
		const copy = await vm.get("haos-copy");
		expect(copy?.disks.map((d) => d.volume)).toEqual([
			"haos-copy-disk0.qcow2",
			"haos-copy-disk1.qcow2",
		]);
		expect(copy?.disks.map((d) => d.capacityBytes)).toEqual(
			source?.disks.map((d) => d.capacityBytes),
		);
		expect(copy?.firmware).toBe(source?.firmware);
		expect(copy?.id).toBe(UUID);
		expect(copy?.cdroms).toEqual([]);
		// the source has no UEFI variables file on this machine: said, not silently skipped
		if (source?.firmware !== "bios")
			expect(h.log.join("\n")).toContain("boot entries were not copied");
		expect((await vm.get("haos"))?.disks).toHaveLength(2);
	});

	// C-1 on box 1: libvirt's copy goes by what the file looks like, and a guest writes the content of its raw disk
	test("a clone keeps each source disk's format: a raw disk is copied as raw (as bytes when its content looks like another format) and the copy is declared raw", async () => {
		const vm = createMockVm();
		const { minimalSpec } = await import(
			"../../../../../packages/host/src/contract/vm.contract.js"
		);
		const spec = minimalSpec("raw-src", await vm.capabilities());
		await vm.createVolume("neo-vms", "raw-src-disk0.raw", GIB, "raw");
		await vm.define({
			...spec,
			disks: spec.disks.map((d) => ({
				...d,
				volume: "raw-src-disk0.raw",
				format: "raw" as const,
			})),
		});
		// what the guest wrote at the start of its disk: a QED header
		const head = Buffer.concat([
			Buffer.from("QED\0", "latin1"),
			Buffer.alloc(60),
		]);
		await vm.writeVolume(
			"neo-vms",
			"raw-src-disk0.raw",
			head.length,
			Readable.from([head]),
		);
		const clones: unknown[][] = [];
		const spy: VmDriver = {
			...vm,
			cloneVolume: async (pool, from, to, format) => {
				clones.push([pool, from, to, format]);
				await vm.cloneVolume(pool, from, to, format);
			},
		};
		const h = harness(spy);
		await h.run(
			params({
				name: "raw-copy",
				source: { kind: "clone", from: "raw-src" },
				startAfter: false,
			}),
		);
		expect(clones).toEqual([
			["neo-vms", "raw-src-disk0.raw", "raw-copy-disk0.raw", "raw"],
		]);
		const copy = await vm.get("raw-copy");
		expect(copy?.disks.map((d) => [d.volume, d.format])).toEqual([
			["raw-copy-disk0.raw", "raw"],
		]);
		expect(
			(await vm.volumes("neo-vms")).find((v) => v.name === "raw-copy-disk0.raw")
				?.format,
		).toBe("raw");
	});

	test("a running clone source is refused", async () => {
		const vm = createMockVm();
		const h = harness(vm);
		await expect(
			h.run(params({ source: { kind: "clone", from: "dev-debian-01" } })),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Shut down dev-debian-01 before cloning",
		});
		expect(await volumeNames(vm)).not.toContain("new-box-disk0.qcow2");
	});

	test("a clone undone after a failed define removes every copied disk", async () => {
		const mock = createMockVm();
		await mock.addDisk("haos", 2 * GIB, "virtio");
		const vm: VmDriver = {
			...mock,
			define: async () => {
				throw new Error("nope");
			},
		};
		const h = harness(vm);
		await expect(
			h.run(
				params({ name: "haos-copy", source: { kind: "clone", from: "haos" } }),
			),
		).rejects.toThrow("nope");
		expect(await volumeNames(mock)).not.toContain("haos-copy-disk0.qcow2");
		expect(await volumeNames(mock)).not.toContain("haos-copy-disk1.qcow2");
	});

	/** What `qemu-img info --output=json -f <format>` printed for images made on the dev target (trimmed). */
	const INFO = {
		qcow2: {
			"virtual-size": 6 * GIB,
			filename: "image",
			format: "qcow2",
			children: [{ name: "file", info: { format: "file" } }],
			"format-specific": { type: "qcow2", data: { compat: "1.1" } },
		},
		backed: {
			"backing-filename-format": "raw",
			"virtual-size": GIB,
			filename: "image",
			format: "qcow2",
			children: [{ name: "file", info: { format: "file" } }],
			"format-specific": { type: "qcow2", data: { compat: "1.1" } },
			"full-backing-filename": "/var/lib/neo/secret.key",
			"backing-filename": "/var/lib/neo/secret.key",
		},
		dataFile: {
			"virtual-size": GIB,
			filename: "image",
			format: "qcow2",
			children: [{ name: "file", info: { format: "file" } }],
			"format-specific": {
				type: "qcow2",
				data: {
					compat: "1.1",
					"data-file": "/var/lib/neo/secret.key",
					"data-file-raw": true,
				},
			},
		},
		flatVmdk: {
			children: [
				{ name: "extents.0", info: { filename: "flat-flat.vmdk" } },
				{ name: "file", info: { filename: "flat.vmdk" } },
			],
			"virtual-size": GIB,
			filename: "image",
			format: "vmdk",
			"format-specific": {
				type: "vmdk",
				data: {
					"create-type": "monolithicFlat",
					extents: [
						{
							"virtual-size": GIB,
							filename: "/var/lib/neo/secret.key",
							format: "FLAT",
						},
					],
				},
			},
		},
		sparseVmdk: (file: string) => ({
			children: [{ name: "file", info: { filename: file } }],
			"virtual-size": GIB,
			filename: file,
			format: "vmdk",
			"format-specific": {
				type: "vmdk",
				data: {
					"create-type": "monolithicSparse",
					extents: [
						{
							"virtual-size": GIB,
							filename: file,
							"cluster-size": 65536,
							format: "",
						},
					],
				},
			},
		}),
	};

	/** A fake `qemu-img` and `xz`: `info` answers with `info(file)`, `convert` and `resize` leave a small file. */
	function fakeTools(info: (file: string) => unknown) {
		const seen: string[][] = [];
		const runTool: RunTool = async (file, args, opts) => {
			seen.push([file, ...args]);
			if (file === "xz" && opts.stdoutFile)
				writeFileSync(opts.stdoutFile, imageNamed(copiedOut));
			if (file === "qemu-img" && args[0] === "info")
				return JSON.stringify(info(args.at(-1) as string));
			if (file === "qemu-img" && args[0] === "convert")
				writeFileSync(args.at(-1) as string, "converted");
			return "";
		};
		return { runTool, seen };
	}

	const importParams = (volume: string, over: Params = {}) =>
		params({
			source: { kind: "import", image: { pool: "neo-iso", volume } },
			diskGiB: 6,
			startAfter: false,
			...over,
		});

	test("every import goes through the staging copy, never through convertVolume or vol-create-from", async () => {
		const mock = createMockVm();
		await mock.createVolume("neo-iso", "appliance.qcow2", 4 * GIB, "qcow2");
		let converted = 0;
		const vm: VmDriver = {
			...mock,
			convertVolume: async () => {
				converted++;
				throw new Error(
					"libvirtd must never convert an image of unknown origin",
				);
			},
		};
		const tools = fakeTools(() => INFO.qcow2);
		const h = harness(vm, tools.runTool);
		await h.run(importParams("appliance.qcow2"));
		expect(converted).toBe(0);
		expect(tools.seen.map((c) => c.slice(0, 2).join(" "))).toEqual([
			"qemu-img info",
			"qemu-img convert",
		]);
		expect((await mock.get("new-box"))?.bootOrder).toEqual(["disk"]);
	});

	test("the info is read with the format named, then convert names it too; the disk is made bigger in the staged file, not after", async () => {
		const mock = createMockVm();
		await mock.createVolume("neo-iso", "haos.qcow2.xz", 1024, "raw");
		const tools = fakeTools(() => ({ ...INFO.qcow2, "virtual-size": 2 * GIB }));
		const calls: string[] = [];
		const vm: VmDriver = {
			...mock,
			createVolume: async (pool, name, bytes, format) => {
				calls.push(`create ${pool} ${name} ${bytes} ${format}`);
				return mock.createVolume(pool, name, bytes, format);
			},
			uploadVolume: async (pool, name, file) => {
				calls.push(`upload ${pool} ${name}`);
				expect(existsSync(file)).toBe(true);
				return mock.uploadVolume(pool, name, file);
			},
			resizeVolume: async () => {
				throw new Error("the volume must not be resized after the upload");
			},
		};
		const h = harness(vm, tools.runTool);
		await h.run(importParams("haos.qcow2.xz"));
		const dir = join(staging, "abcdef012345");
		expect(existsSync(dir)).toBe(false);
		expect(readdirSync(staging)).toEqual([]);
		expect(tools.seen[0]).toEqual(["xz", "-dc", "--", join(dir, "src")]);
		const infoCall = tools.seen.find((c) => c[1] === "info") as string[];
		expect(infoCall.slice(1, 6)).toEqual([
			"info",
			"--output=json",
			"-f",
			"qcow2",
			"--",
		]);
		const convert = tools.seen.find((c) => c[1] === "convert") as string[];
		expect(convert.slice(1, 6)).toEqual([
			"convert",
			"-f",
			"qcow2",
			"-O",
			"qcow2",
		]);
		expect(convert[6]).toBe("--");
		const resize = tools.seen.find((c) => c[1] === "resize") as string[];
		expect(resize.slice(1, 5)).toEqual(["resize", "-f", "qcow2", "--"]);
		expect(resize.at(-1)).toBe(String(6 * GIB));
		// a raw volume of exactly the size of the converted file ("converted" is 9 bytes), then the upload
		expect(calls).toEqual([
			"create neo-vms new-box-disk0.qcow2 9 raw",
			"upload neo-vms new-box-disk0.qcow2",
		]);
	});

	test("qemu-img on the image gets a time and memory limit; convert a longer one", async () => {
		const mock = createMockVm();
		await mock.createVolume("neo-iso", "lim.qcow2.xz", 1024, "raw");
		const optsSeen: [string, Parameters<RunTool>[2]][] = [];
		const inner = fakeTools(() => ({ ...INFO.qcow2, "virtual-size": 2 * GIB }));
		const runTool: RunTool = (file, args, opts) => {
			optsSeen.push([`${file} ${args[0]}`, opts]);
			return inner.runTool(file, args, opts);
		};
		await harness(mock, runTool).run(importParams("lim.qcow2.xz"));
		const by = (key: string) => optsSeen.find(([k]) => k === key)?.[1];
		expect(by("qemu-img info")?.timeoutMs).toBeLessThanOrEqual(60_000);
		expect(by("qemu-img info")?.maxMemoryBytes).toBeLessThanOrEqual(GIB);
		expect(by("qemu-img info")?.maxCpuSeconds).toBeGreaterThan(0);
		expect(by("qemu-img convert")?.timeoutMs).toBeGreaterThan(60_000);
		expect(by("qemu-img convert")?.maxMemoryBytes).toBeGreaterThan(0);
		expect(by("qemu-img resize")?.maxMemoryBytes).toBeGreaterThan(0);
		expect(by("xz -dc")?.timeoutMs).toBeGreaterThan(0);
	});

	test("an image that unpacks to more than was kept free is stopped, and the owner reads why", async () => {
		const mock = createMockVm();
		await mock.createVolume("neo-iso", "bomb.qcow2", 1024, "raw");
		let limit: number | undefined;
		const inner = fakeTools(() => ({
			...INFO.qcow2,
			"virtual-size": 4096 * GIB,
		}));
		const runTool: RunTool = async (file, args, opts) => {
			if (args[0] === "convert") {
				limit = opts.maxFileBytes;
				throw new FileTooLarge("too large");
			}
			return inner.runTool(file, args, opts);
		};
		await expect(
			harness(mock, runTool).run(importParams("bomb.qcow2")),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(
				/bomb\.qcow2 holds more than .* kept free/,
			),
		});
		expect(limit).toBeLessThan(2 * GIB);
		expect(readdirSync(staging)).toEqual([]);
	});

	test.each([
		["more than the schema limit", 4097 * GIB],
		["a petabyte", 1024 ** 5],
	])(
		"an image that claims %s is refused before it is converted",
		async (_what, claimed) => {
			const mock = createMockVm();
			await mock.createVolume("neo-iso", "huge.qcow2", 1024, "raw");
			const tools = fakeTools(() => ({
				...INFO.qcow2,
				"virtual-size": claimed,
			}));
			await expect(
				harness(mock, tools.runTool).run(importParams("huge.qcow2")),
			).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringContaining("larger than 4096 GiB"),
			});
			expect(tools.seen.some((c) => c[1] === "convert")).toBe(false);
			expect(readdirSync(staging)).toEqual([]);
			expect(await volumeNames(mock)).not.toContain("new-box-disk0.qcow2");
		},
	);

	test("an image of exactly 4096 GiB is allowed", async () => {
		const mock = createMockVm();
		await mock.createVolume("neo-iso", "max.qcow2", 1024, "raw");
		const tools = fakeTools(() => ({
			...INFO.qcow2,
			"virtual-size": 4096 * GIB,
		}));
		await harness(mock, tools.runTool).run(
			importParams("max.qcow2", { diskGiB: 4096 }),
		);
		expect(tools.seen.some((c) => c[1] === "convert")).toBe(true);
	});

	test("an image that is already as big as the disk is asked for is not resized", async () => {
		const mock = createMockVm();
		await mock.createVolume("neo-iso", "big.qcow2", 1024, "raw");
		const tools = fakeTools(() => ({ ...INFO.qcow2, "virtual-size": 6 * GIB }));
		await harness(mock, tools.runTool).run(importParams("big.qcow2"));
		expect(tools.seen.some((c) => c[1] === "resize")).toBe(false);
	});

	test.each([
		[
			"a qcow2 with a backing file",
			"backed.qcow2",
			INFO.backed,
			/backing file/,
		],
		[
			"a qcow2 with an external data file",
			"data.qcow2",
			INFO.dataFile,
			/another file/,
		],
		[
			"a VMDK with a flat extent",
			"flat.vmdk",
			INFO.flatVmdk,
			/other files|refers to other files/,
		],
	])(
		"%s is refused before anything is converted, uploaded or left behind",
		async (_what, volume, info, why) => {
			const mock = createMockVm();
			await mock.createVolume("neo-iso", volume, 1024, "raw");
			const tools = fakeTools(() => info);
			let created = 0;
			const vm: VmDriver = {
				...mock,
				createVolume: async (...args) => {
					created++;
					return mock.createVolume(...args);
				},
			};
			const h = harness(vm, tools.runTool);
			await expect(h.run(importParams(volume))).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringMatching(why),
			});
			expect(tools.seen.some((c) => c[1] === "convert")).toBe(false);
			expect(created).toBe(0);
			expect(readdirSync(staging)).toEqual([]);
			expect(await volumeNames(mock)).not.toContain("new-box-disk0.qcow2");
			expect(await mock.get("new-box")).toBeNull();
		},
	);

	test.each([
		[
			"a VMDK that is split into extents",
			{
				...INFO.sparseVmdk("/x/image"),
				"format-specific": {
					type: "vmdk",
					data: {
						"create-type": "twoGbMaxExtentSparse",
						extents: [{ filename: "/x/image", format: "" }],
					},
				},
			},
		],
		[
			"a VMDK whose one extent is another file",
			{
				...INFO.sparseVmdk("/x/image"),
				"format-specific": {
					type: "vmdk",
					data: {
						"create-type": "monolithicSparse",
						extents: [{ filename: "/etc/shadow", format: "" }],
					},
				},
			},
		],
		[
			"an image with any child node besides the file",
			{ ...INFO.qcow2, children: [{ name: "data-file" }, { name: "file" }] },
		],
		["an encrypted image", { ...INFO.qcow2, encrypted: true }],
		[
			"an image of another format than the name says",
			{ ...INFO.qcow2, format: "raw" },
		],
		["something that is not a description", "not an object"],
		[
			"a backing file with an empty name",
			{ ...INFO.qcow2, "backing-filename": "" },
		],
	])("%s is refused (assertSelfContained)", (_what, info) => {
		expect(() => assertSelfContained(info, "qcow2", "/x/image")).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		if (
			typeof info === "object" &&
			(info as { format?: string }).format === "vmdk"
		)
			expect(() => assertSelfContained(info, "vmdk", "/x/image")).toThrow(
				expect.objectContaining({ code: "INVALID" }),
			);
	});

	test.each([
		["a plain qcow2", "qcow2", INFO.qcow2],
		[
			"a raw image",
			"raw",
			{ ...INFO.qcow2, format: "raw", "format-specific": undefined },
		],
		["a monolithicSparse VMDK", "vmdk", INFO.sparseVmdk("/x/image")],
		[
			"a streamOptimized VMDK",
			"vmdk",
			{
				...INFO.sparseVmdk("/x/image"),
				"format-specific": {
					type: "vmdk",
					data: {
						"create-type": "streamOptimized",
						extents: [{ compressed: true, filename: "/x/image", format: "" }],
					},
				},
			},
		],
	])("%s passes (assertSelfContained)", (_what, format, info) => {
		expect(() => assertSelfContained(info, format, "/x/image")).not.toThrow();
	});

	test("a VMDK with a flat extent is refused by the check itself, the sparse one next to it passes", () => {
		expect(() =>
			assertSelfContained(INFO.flatVmdk, "vmdk", "/x/image"),
		).toThrow(/other files/);
		expect(() =>
			assertSelfContained(INFO.sparseVmdk("/x/image"), "vmdk", "/x/image"),
		).not.toThrow();
	});

	test("output of qemu-img that is not JSON is refused, not parsed into a crash", async () => {
		const mock = createMockVm();
		await mock.createVolume("neo-iso", "weird.qcow2", 1024, "raw");
		const runTool: RunTool = async () => "this is not json";
		await expect(
			harness(mock, runTool).run(importParams("weird.qcow2")),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(readdirSync(staging)).toEqual([]);
	});

	/** A driver whose library holds one real file: what the job downloads is `content`. */
	const holding = (mock: VmDriver, content: Buffer): VmDriver => ({
		...mock,
		downloadVolume: async (_pool, _name, file) => writeFileSync(file, content),
	});

	test.each([
		["a .img that is a qcow2 image is read as one", "noble.img", true],
		["a .img of anything else is raw", "disk.img", false],
	])("%s", async (_what, name, isQcow2) => {
		const mock = createMockVm();
		await mock.createVolume("neo-iso", name, 65_536, "raw");
		const head = isQcow2 ? qcow2() : Buffer.alloc(65_536);
		const format = isQcow2 ? "qcow2" : "raw";
		const tools = fakeTools(() => ({
			...INFO.qcow2,
			format,
			"virtual-size": 6 * GIB,
		}));
		await harness(holding(mock, head), tools.runTool).run(importParams(name));
		expect(tools.seen.map((c) => c.slice(1, 5))).toEqual([
			["info", "--output=json", "-f", format],
			["convert", "-f", format, "-O"],
		]);
	});

	test("a failing conversion removes the staging directory and the volume", async () => {
		const mock = createMockVm();
		await mock.createVolume("neo-iso", "disk.vhdx.xz", 1024, "raw");
		const runTool: RunTool = async (file, args) => {
			if (args[0] === "info")
				return JSON.stringify({ "virtual-size": GIB, format: "vhdx" });
			throw new Error(`${file} failed (1): corrupt image`);
		};
		const h = harness(mock, runTool);
		await expect(
			h.run(
				params({
					source: {
						kind: "import",
						image: { pool: "neo-iso", volume: "disk.vhdx.xz" },
					},
					startAfter: false,
				}),
			),
		).rejects.toThrow("corrupt image");
		expect(readdirSync(staging)).toEqual([]);
		expect(await volumeNames(mock)).not.toContain("new-box-disk0.qcow2");
	});

	test("a name that says nothing is not probed by a tool: neod's own look decides, and raw is what is left", async () => {
		for (const [name, content, format] of [
			["mystery.bin.xz", Buffer.alloc(512), "raw"],
			["mystery.xz", qcow2(), "qcow2"],
		] as const) {
			const mock = createMockVm();
			await mock.createVolume("neo-iso", name, 1024, "raw");
			const seen: string[][] = [];
			const runTool: RunTool = async (file, args, opts) => {
				if (file === "xz") writeFileSync(opts.stdoutFile as string, content);
				else seen.push(args);
				if (args[0] === "convert")
					writeFileSync(args.at(-1) as string, "converted");
				return JSON.stringify({ "virtual-size": GIB, format });
			};
			await harness(mock, runTool).run(importParams(name));
			expect(seen[0]?.slice(0, 4)).toEqual([
				"info",
				"--output=json",
				"-f",
				format,
			]);
			expect(seen[1]?.slice(0, 3)).toEqual(["convert", "-f", format]);
		}
	});

	test.each([
		["qcow2", "evil.qcow2", qcow2({ backing: "/etc/passwd" })],
		["qcow2 called .img", "evil.img", qcow2({ backing: "/etc/passwd" })],
		["qcow2 data file", "evil.qcow2", qcow2({ dataFile: "/etc/passwd" })],
		["vmdk", "evil.vmdk", vmdk({ extents: ['RW 16384 FLAT "/etc/passwd" 0'] })],
		["vmdk of size 0", "evil.vmdk", vmdk({ capacityBytes: 0 })],
		["vhdx", "evil.vhdx", vhdx({ parent: "/etc/passwd" })],
		["vhd", "evil.vhd", vhd({ type: 4 })],
		["raw that is a qcow2", "evil.raw", qcow2()],
	])(
		"an image that names another file never reaches qemu-img: %s",
		async (_what, name, content) => {
			for (const volume of [name, `${name}.xz`]) {
				const mock = createMockVm();
				await mock.createVolume("neo-iso", volume, 1024, "raw");
				const seen: string[] = [];
				const runTool: RunTool = async (file, _args, opts) => {
					seen.push(file);
					if (opts.stdoutFile) writeFileSync(opts.stdoutFile, content);
					return "{}";
				};
				await expect(
					harness(holding(mock, content), runTool).run(importParams(volume)),
				).rejects.toMatchObject({ code: "INVALID" });
				expect(seen).toEqual(volume === name ? [] : ["xz"]);
				expect(readdirSync(staging)).toEqual([]);
				expect(await mock.get("new-box")).toBeNull();
			}
		},
	);

	describe("volumes the job may leave behind (I-3)", () => {
		test("a volume is written down before the call that makes it: a clone that died with the job is still deleted", async () => {
			const mock = createMockVm();
			const vm: VmDriver = {
				...mock,
				// virsh is killed with the job, libvirtd finishes the clone anyway
				cloneVolume: async (pool, from, to, format) => {
					await mock.cloneVolume(pool, from, to, format);
					throw new Error("virsh was stopped (SIGTERM)");
				},
			};
			const h = harness(vm);
			await expect(
				h.run(
					params({
						name: "haos-copy",
						source: { kind: "clone", from: "haos" },
					}),
				),
			).rejects.toThrow("SIGTERM");
			expect(await volumeNames(mock)).not.toContain("haos-copy-disk0.qcow2");
		});

		test("a volume of the same name that was there before is never deleted", async () => {
			const mock = createMockVm();
			await mock.createVolume("neo-vms", "new-box-disk0.qcow2", GIB, "qcow2");
			const h = harness(mock);
			await expect(h.run(params())).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect(await volumeNames(mock)).toContain("new-box-disk0.qcow2");
		});

		test("the undo waits while libvirt is still building the volume, then deletes it", async () => {
			const mock = createMockVm();
			let refusals = 0;
			const sleeps: number[] = [];
			const vm: VmDriver = {
				...mock,
				cloneVolume: async (pool, from, to, format) => {
					await mock.cloneVolume(pool, from, to, format);
					throw new Error("virsh was stopped (SIGTERM)");
				},
				deleteVolume: async (pool, name) => {
					if (refusals++ < 2)
						throw new NeoError(
							"CONFLICT",
							`Requested operation is not valid: volume '${name}' is still being allocated.`,
						);
					return mock.deleteVolume(pool, name);
				},
			};
			const h = harness(vm, undefined, {
				undoWait: {
					maxMs: 60_000,
					pollMs: 2_000,
					sleep: async (ms) => {
						sleeps.push(ms);
					},
				},
			});
			await expect(
				h.run(
					params({
						name: "haos-copy",
						source: { kind: "clone", from: "haos" },
					}),
				),
			).rejects.toThrow("SIGTERM");
			expect(sleeps).toEqual([2_000, 2_000]);
			expect(await volumeNames(mock)).not.toContain("haos-copy-disk0.qcow2");
		});

		test("a volume libvirt never lets go of is reported, after the wait is over", async () => {
			const mock = createMockVm();
			const vm: VmDriver = {
				...mock,
				deleteVolume: async (_pool, name) => {
					throw new NeoError("CONFLICT", `volume '${name}' is still in use`);
				},
				define: async () => {
					throw new Error("refused");
				},
			};
			let clock = 0;
			const h = harness(vm, undefined, {
				undoWait: {
					maxMs: 3_000,
					pollMs: 1_000,
					sleep: async (ms) => {
						clock += ms;
					},
					now: () => clock,
				},
			});
			await expect(h.run(params())).rejects.toThrow("refused");
			expect(h.log.join("\n")).toContain("could not undo everything");
		});

		test("the wait is elapsed time: a delete that itself takes long does not stretch it", async () => {
			let clock = 0;
			let attempts = 0;
			const mock = createMockVm();
			const vm: VmDriver = {
				...mock,
				deleteVolume: async (_pool, name) => {
					attempts++;
					clock += 60_000; // a hung libvirtd: each call runs into its time limit
					throw new NeoError("CONFLICT", `volume '${name}' is still in use`);
				},
				define: async () => {
					throw new Error("refused");
				},
			};
			const h = harness(vm, undefined, {
				undoWait: {
					maxMs: 5 * 60_000,
					pollMs: 2_000,
					sleep: async (ms) => {
						clock += ms;
					},
					now: () => clock,
				},
			});
			await expect(h.run(params())).rejects.toThrow("refused");
			// five minutes at a little over a minute a round: a handful of tries, not 150
			expect(attempts).toBeLessThanOrEqual(6);
		});
	});

	describe("a clone and the NVRAM of its source (I-5)", () => {
		const cloneParams = (over: Params = {}) =>
			params({
				name: "haos-copy",
				source: { kind: "clone", from: "haos" },
				startAfter: false,
				...over,
			});

		test("the clone gets its own NVRAM right after it is defined, while its source is still held", async () => {
			const mock = createMockVm();
			const order: string[] = [];
			const vm: VmDriver = {
				...mock,
				define: async (spec) => {
					order.push(`define ${spec.name}`);
					expect(spec.firmware).toMatchObject({
						kind: "uefi",
						nvramTemplate: "/var/lib/libvirt/qemu/nvram/haos_VARS.qcow2",
					});
					return mock.define(spec);
				},
				materializeNvram: async (name) => {
					order.push(`materializeNvram ${name}`);
					return mock.materializeNvram(name);
				},
				power: async (name, action) => {
					order.push(`power ${name} ${action}`);
					return mock.power(name, action);
				},
			};
			const h = harness(vm, undefined, { fileExists: () => true });
			await h.run(cloneParams({ startAfter: true }));
			expect(order).toEqual([
				"define haos-copy",
				"materializeNvram haos-copy",
				"power haos-copy start",
			]);
		});

		test("a source without UEFI variables has nothing to copy: no NVRAM step, and it is said", async () => {
			const mock = createMockVm();
			let called = 0;
			const vm: VmDriver = {
				...mock,
				materializeNvram: async () => {
					called++;
				},
			};
			const h = harness(vm, undefined, { fileExists: () => false });
			await h.run(cloneParams());
			expect(called).toBe(0);
			expect(h.log.join("\n")).toContain("boot entries were not copied");
		});

		test("a clone whose NVRAM cannot be made is undone completely", async () => {
			const mock = createMockVm();
			const vm: VmDriver = {
				...mock,
				materializeNvram: async () => {
					throw new Error("libvirt could not start it paused");
				},
			};
			const h = harness(vm, undefined, { fileExists: () => true });
			await expect(h.run(cloneParams())).rejects.toThrow("paused");
			expect(await mock.get("haos-copy")).toBeNull();
			expect(await volumeNames(mock)).not.toContain("haos-copy-disk0.qcow2");
			expect(h.steps[1]).toBe("failed");
		});
	});

	describe("a source that starts during the copy (I-6)", () => {
		test("the copy is refused, not reported as a success, and nothing is left", async () => {
			const mock = createMockVm();
			await mock.power("haos", "forceOff").catch(() => {});
			const vm: VmDriver = {
				...mock,
				cloneVolume: async (pool, from, to, format) => {
					await mock.cloneVolume(pool, from, to, format);
					// started with virsh, or by a neo that was restarted and forgot to hold it
					await mock.power("haos", "start");
				},
			};
			const h = harness(vm);
			await expect(
				h.run(
					params({
						name: "haos-copy",
						source: { kind: "clone", from: "haos" },
					}),
				),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringContaining(
					"was started while it was being copied",
				),
			});
			expect(await mock.get("haos-copy")).toBeNull();
			expect(await volumeNames(mock)).not.toContain("haos-copy-disk0.qcow2");
		});
	});

	test("an image that does not exist is NOT_FOUND", async () => {
		const mock = createMockVm();
		const h = harness(mock);
		await expect(
			h.run(
				params({
					source: {
						kind: "import",
						image: { pool: "neo-iso", volume: "gone.qcow2" },
					},
				}),
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test.each([
		{ name: "-x" },
		{ name: "a b" },
		{ uuid: "not-a-uuid" },
		{ vcpus: 0 },
		{ diskGiB: 0 },
		{ source: { kind: "clone", from: "../etc" } },
		{ source: { kind: "iso", image: { pool: "neo-iso", volume: "../x.iso" } } },
		{ source: { kind: "import", image: { pool: "other", volume: "x.qcow2" } } },
	])("hostile parameters %j do not parse", (bad) => {
		expect(
			MachineCreateParams.safeParse({
				name: "new-box",
				preset: "linux",
				source: { kind: "blank" },
				vcpus: 2,
				memoryMiB: 2048,
				diskGiB: 20,
				diskBus: "virtio",
				network: { kind: "nat" },
				startAfter: true,
				uuid: UUID,
				...bad,
			}).success,
		).toBe(false);
	});
});

describe("limits on a program that reads an untrusted image", () => {
	test("limitedCommand puts prlimit in front, and leaves an unlimited program alone", () => {
		expect(
			limitedCommand("qemu-img", ["info", "--", "/x/y"], {
				maxMemoryBytes: GIB,
				maxCpuSeconds: 30,
			}),
		).toEqual({
			file: "prlimit",
			args: [`--as=${GIB}`, "--cpu=30", "--", "qemu-img", "info", "--", "/x/y"],
		});
		expect(limitedCommand("xz", ["-dc"], {})).toEqual({
			file: "xz",
			args: ["-dc"],
		});
	});

	test("a program that writes a larger file than it may is stopped, and the file stays below the limit", async () => {
		const file = join(staging, "large");
		await expect(
			defaultRunTool(
				"dd",
				["if=/dev/zero", `of=${file}`, "bs=64k", "count=64"],
				{ signal: new AbortController().signal, maxFileBytes: 1_000_000 },
			),
		).rejects.toBeInstanceOf(FileTooLarge);
		expect(statSync(file).size).toBeLessThanOrEqual(1_000_000);
	});

	test("a program that runs past its wall-clock limit is killed and reported", async () => {
		const started = Date.now();
		await expect(
			defaultRunTool("sleep", ["30"], {
				signal: new AbortController().signal,
				timeoutMs: 200,
			}),
		).rejects.toThrow(/did not finish within/);
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	test("a program that finishes in time is not affected by the limit", async () => {
		await expect(
			defaultRunTool("echo", ["ok"], {
				signal: new AbortController().signal,
				timeoutMs: 5_000,
			}),
		).resolves.toBe("ok\n");
	});
});

// A machine that was renamed outside neod keeps the UEFI file of its old name. A new machine of that name would start with it, write
// into it, and take it along when it is deleted.
describe("the UEFI file of a renamed machine", () => {
	/** A box on which haos was once called new-box: its definition still names that file. */
	const renamed = () => {
		const mock = createMockVm();
		const real = mock.definitions.bind(mock);
		mock.definitions = async (name) =>
			(await real(name)).map((d) => ({
				...d,
				xml: d.xml.replace("nvram/haos_VARS", "nvram/new-box_VARS"),
			}));
		return mock;
	};

	test.each([
		["a new machine", {}],
		["a clone", { source: { kind: "clone", from: "haos" } }],
	])(
		"%s under the old name is refused before anything is made",
		async (_what, over) => {
			const vm = renamed();
			await vm.power("haos", "forceOff").catch(() => {});
			expect((await vm.definitions("haos"))[0]?.xml).toContain(
				"nvram/new-box_VARS",
			);
			const before = await volumeNames(vm);
			await expect(
				harness(vm).run(params({ startAfter: false, ...over })),
			).rejects.toThrow(/belongs to a machine that is there \(haos\)/);
			expect(await vm.get("new-box")).toBeNull();
			expect(await volumeNames(vm)).toEqual(before);
		},
	);

	test("a BIOS machine uses no UEFI file and is made", async () => {
		const vm = renamed();
		await harness(vm).run(params({ preset: "other", startAfter: false }));
		expect((await vm.get("new-box"))?.firmware).toBe("bios");
	});
});
