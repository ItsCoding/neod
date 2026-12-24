import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { HostDrivers } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AgentHelper } from "../../agent/ops.js";
import { startTestHost, type TestHost } from "../../agent/test-rig.js";
import { machinePicture, readLeftovers, volumePicture } from "../leftovers.js";
import { isoUploadJob } from "./iso-upload.js";
import {
	createMachineCreateJob,
	MachineCreateParams,
} from "./machine-create.js";

// I-3, the job's part: the connection to box 2 breaks while a job has made things there. The undo waits for the box and removes them; when
// the box does not come back, what is left is written down in the job's folder for the server (`boxes/leftovers.test.ts`).

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a78";
const ID = "c".repeat(32);

let host: TestHost;
let dir: string;
beforeEach(async () => {
	// the box's helper: a machine is deleted only after it has kept the machine's UEFI and TPM files aside
	host = await startTestHost(["box-vm-1"], undefined, {
		call: async () => ({ ok: true }),
	} as unknown as AgentHelper);
	dir = mkdtempSync(join(tmpdir(), "neo-leftover-job-"));
});
afterEach(async () => {
	await host.stop();
	rmSync(dir, { recursive: true, force: true });
});

const hostOf = () => ({ vm: host.composite }) as unknown as HostDrivers;
const ctxOf = () => ({
	signal: new AbortController().signal,
	step: () => {},
	progress: () => {},
	log: () => {},
	id: "abcdef012345",
	dir,
	host: hostOf(),
});
const params = () =>
	MachineCreateParams.parse({
		name: "cut-off",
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
	});
const volumes = async () =>
	(await host.box.vm.volumes("neo-vms")).map((v) => v.name);
async function waitOnline(): Promise<void> {
	for (let i = 0; i < 300 && host.box.connection.state.link !== "online"; i++)
		await new Promise((done) => setTimeout(done, 10));
}

/** The box's definition call makes the machine and then the connection breaks: the answer never arrives. */
function breakAfterDefine(): void {
	const define = host.box.vm.define.bind(host.box.vm);
	host.box.vm.define = async (spec) => {
		await define(spec);
		host.box.setAway(true);
		throw new NeoError("UNAVAILABLE", "The connection ended");
	};
}

describe("a connection that breaks while a job makes a machine on box 2", () => {
	test("the undo waits for the box to come back and removes the machine and its disk", async () => {
		breakAfterDefine();
		let waits = 0;
		const job = createMachineCreateJob({
			stagingDir: dir,
			stepDelayMs: () => 0,
			undoWait: {
				maxMs: 60_000,
				pollMs: 1,
				sleep: async () => {
					waits++;
					host.box.setAway(false);
					await waitOnline();
				},
			},
		});
		await expect(
			job.run({ ...ctxOf(), params: params() } as never),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(waits).toBeGreaterThan(0);
		expect(await host.box.vm.get("cut-off")).toBeNull();
		expect(await volumes()).not.toContain("cut-off-disk0.qcow2");
		expect(readLeftovers(dir)).toEqual([]);
	});

	test("a box that does not come back leaves the machine and the disk written down for the server", async () => {
		breakAfterDefine();
		const job = createMachineCreateJob({
			stagingDir: dir,
			stepDelayMs: () => 0,
			undoWait: { maxMs: 0, pollMs: 1, sleep: async () => {} },
		});
		await expect(
			job.run({ ...ctxOf(), params: params() } as never),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(readLeftovers(dir)).toEqual([
			{
				box: host.box.id,
				kind: "volume",
				pool: "neo-vms",
				name: "cut-off-disk0.qcow2",
				// what the box said about the disk when it was made (the box's own time and sizes)
				stamp: await volumePicture(
					host.box.vm,
					"neo-vms",
					"cut-off-disk0.qcow2",
				),
			},
			{
				box: host.box.id,
				kind: "machine",
				pool: "",
				name: "cut-off",
				uuid: UUID,
				// no picture: the answer of the define never came, so the job could not look at the machine
			},
		]);
	});

	test("a name that was taken is not the job's to leave behind", async () => {
		const job = createMachineCreateJob({
			stagingDir: dir,
			stepDelayMs: () => 0,
		});
		await host.box.vm.createVolume(
			"neo-vms",
			"cut-off-disk0.qcow2",
			2 ** 20,
			"qcow2",
		);
		await expect(
			job.run({ ...ctxOf(), params: params() } as never),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(readLeftovers(dir)).toEqual([]);
		// and the volume that was there before is still there
		expect(await volumes()).toContain("cut-off-disk0.qcow2");
	});

	test("an image upload whose copy is cut short is removed from box 2's library when the box is back", async () => {
		const file = join(dir, `${ID}.part`);
		writeFileSync(file, Buffer.alloc(4096, 7));
		host.box.vm.writeVolume = async () => {
			host.box.setAway(true);
			throw new NeoError("UNAVAILABLE", "The connection ended");
		};
		const run = isoUploadJob.run({
			...ctxOf(),
			params: isoUploadJob.params.parse({
				uploadId: ID,
				name: "cut.iso",
				file,
				box: host.box.id,
			}),
		} as never);
		// the undo waits (it asks again every 2 s); the box is back soon
		setTimeout(() => host.box.setAway(false), 300);
		await expect(run).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(
			(await host.box.vm.volumes("neo-iso")).some((v) => v.name === "cut.iso"),
		).toBe(false);
		expect(readLeftovers(dir)).toEqual([]);
	}, 20_000);
});

describe("what a job writes down for the server", () => {
	test("a job that did all its work leaves nothing written down, whatever happens to its process afterwards", async () => {
		const job = createMachineCreateJob({
			stagingDir: dir,
			stepDelayMs: () => 0,
			undoWait: { maxMs: 0, pollMs: 1, sleep: async () => {} },
		});
		await job.run({ ...ctxOf(), params: params() } as never);
		expect(await host.box.vm.get("cut-off")).not.toBeNull();
		// a kill before the status was written would end the job as interrupted: there is nothing for the server to take over
		expect(readLeftovers(dir)).toEqual([]);
	});

	test("a machine that stays on the box is written down with a picture of its definition", async () => {
		const power = host.box.vm.power.bind(host.box.vm);
		host.box.vm.power = async (name, action) => {
			if (action === "start") {
				host.box.setAway(true);
				throw new NeoError("UNAVAILABLE", "The connection ended");
			}
			await power(name, action);
		};
		const job = createMachineCreateJob({
			stagingDir: dir,
			stepDelayMs: () => 0,
			undoWait: { maxMs: 0, pollMs: 1, sleep: async () => {} },
		});
		await expect(
			job.run({
				...ctxOf(),
				params: { ...params(), startAfter: true },
			} as never),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		const machine = readLeftovers(dir).find((i) => i.kind === "machine");
		expect(machine?.uuid).toBe(UUID);
		// the picture is the box's own numbers: the definition and the time stamp and sizes of each disk
		expect(machine?.stamp).toBe(await machinePicture(host.box.vm, "cut-off"));
		expect(machine?.stamp).toMatch(/^[0-9a-f]{64}$/);
		// and it changes when the disk is written
		await host.box.vm.writeVolume(
			"neo-vms",
			"cut-off-disk0.qcow2",
			8,
			Readable.from([Buffer.alloc(8, 1)]),
		);
		expect(await machinePicture(host.box.vm, "cut-off")).not.toBe(
			machine?.stamp,
		);
	});

	test("an image made on the box is written down with what the box said about it, and the picture is gone from the list when the job is done", async () => {
		const file = join(dir, `${ID}.part`);
		writeFileSync(file, Buffer.alloc(4096, 7));
		let seenAtCopy: unknown = null;
		const write = host.box.vm.writeVolume.bind(host.box.vm);
		host.box.vm.writeVolume = async (...args) => {
			// the job is copying: the list holds the empty volume with the box's picture of it
			seenAtCopy = readLeftovers(dir).find((i) => i.name === "pic.iso");
			await write(...args);
		};
		await isoUploadJob.run({
			...ctxOf(),
			params: isoUploadJob.params.parse({
				uploadId: ID,
				name: "pic.iso",
				file,
				box: host.box.id,
			}),
		} as never);
		expect(seenAtCopy).toMatchObject({
			kind: "volume",
			pool: "neo-iso",
			name: "pic.iso",
			stamp: expect.stringMatching(/^\d+:\d+$/),
		});
		expect(readLeftovers(dir)).toEqual([]);
	});

	test("an ISO upload that is done leaves nothing written down", async () => {
		const file = join(dir, `${"a".repeat(32)}.part`);
		writeFileSync(file, "iso bytes");
		await isoUploadJob.run({
			...ctxOf(),
			params: {
				name: "ok.iso",
				file,
				uploadId: "a".repeat(32),
				box: host.box.id,
			},
		} as never);
		expect(readLeftovers(dir)).toEqual([]);
	});
});
