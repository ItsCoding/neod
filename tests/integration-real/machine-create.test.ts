import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostDrivers } from "@neo/host";
import type { JobStep } from "@neo/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createMachineCreateJob,
	MachineCreateParams,
} from "../../apps/server/src/jobs/kinds/machine-create.js";
import { createRealVm } from "../../packages/host/src/real/libvirt.js";
import { run, skipRealHost } from "./helpers.js";
import {
	dockerExec,
	ensureVmHost,
	removeContractLeftovers,
	rootVirsh,
} from "./vm-host.js";

// The create job against real libvirt on the dev target: it runs HERE, in this process, with its virsh calls executed
// inside the container as `neo`. That tests the job's logic and libvirt's answers, not the product's way of running
// it: the sandbox of the unit, the staging area, xz and qemu-img, start and cancel through the API are covered by
// machine-create-service.test.ts, which runs the job in a neo-job unit under the installed neo.service. The guests are
// not booted to an OS: the disks are empty.

const driver = createRealVm({ exec: dockerExec });
const staging = mkdtempSync(join(tmpdir(), "neo-mc-real-"));
const nvramFile = (name: string) =>
	`/var/lib/libvirt/qemu/nvram/${name}_VARS.qcow2`;
const inContainer = (path: string) => run(["test", "-e", path]).status === 0;
const job = createMachineCreateJob({
	stagingDir: staging,
	stepDelayMs: () => 0,
	fileExists: inContainer,
});
const ISO = "ct-mc-dummy.iso";
let counter = 0;

function paramsFor(name: string, over: Record<string, unknown> = {}) {
	return MachineCreateParams.parse({
		name,
		preset: "linux",
		source: { kind: "iso", image: { pool: "neo-iso", volume: ISO } },
		vcpus: 1,
		memoryMiB: 256,
		diskGiB: 1,
		diskBus: "virtio",
		network: { kind: "nat" },
		startAfter: false,
		uuid: `6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f6a${String(++counter).padStart(2, "0")}`,
		...over,
	});
}

async function create(name: string, over: Record<string, unknown> = {}) {
	const steps: JobStep["state"][] = [];
	const log: string[] = [];
	const params = paramsFor(name, over);
	const result = await job.run({
		id: `ctmc${String(counter).padStart(8, "0")}`,
		params,
		host: { vm: driver } as unknown as HostDrivers,
		signal: new AbortController().signal,
		progress: () => {},
		step: (i: number, state: JobStep["state"]) => {
			steps[i] = state;
		},
		log: (line: string) => log.push(line),
	});
	return { result, steps, log, params };
}

const volumes = async () =>
	(await driver.volumes("neo-vms")).map((v) => v.name);

async function waitFor(name: string, state: string) {
	const deadline = Date.now() + 60_000;
	for (;;) {
		if ((await driver.get(name))?.state === state) return;
		if (Date.now() > deadline) throw new Error(`${name} never became ${state}`);
		await new Promise((done) => setTimeout(done, 200));
	}
}

describe.skipIf(skipRealHost)("machine.create job on libvirt", () => {
	beforeAll(() => {
		ensureVmHost();
		removeContractLeftovers();
		const made = rootVirsh([
			"vol-create-as",
			"--pool",
			"neo-iso",
			"--name",
			ISO,
			"--capacity",
			`${2 ** 20}b`,
			"--format",
			"raw",
		]);
		expect(made.status).toBe(0);
	}, 600_000);

	afterAll(() => {
		removeContractLeftovers();
		rmSync(staging, { recursive: true, force: true });
	});

	it("makes a linux machine from an ISO, starts it, and gives it a qcow2 NVRAM file", async () => {
		const { result, steps } = await create("ct-mc-linux", {
			startAfter: true,
		});
		expect(result.name).toBe("ct-mc-linux");
		expect(steps).toEqual(["done", "done", "done"]);
		await waitFor("ct-mc-linux", "running");
		const machine = await driver.get("ct-mc-linux");
		expect(machine).toMatchObject({
			firmware: "uefi",
			vcpus: 1,
			diskCapacityBytes: 2 ** 30,
		});
		expect(machine?.cdroms[0]?.image?.volume).toBe(ISO);
		expect(machine?.bootOrder).toEqual(["cdrom", "disk"]);
		expect(inContainer(nvramFile("ct-mc-linux"))).toBe(true);
		const info = JSON.parse(
			run(["qemu-img", "info", "-U", "--output=json", nvramFile("ct-mc-linux")])
				.out,
		) as { format: string };
		expect(info.format).toBe("qcow2");
		expect(await volumes()).toContain("ct-mc-linux-disk0.qcow2");

		// deleting with disks leaves nothing behind
		await driver.power("ct-mc-linux", "forceOff");
		await waitFor("ct-mc-linux", "stopped");
		await driver.deleteMachine("ct-mc-linux", { deleteDisks: true });
		expect(await volumes()).not.toContain("ct-mc-linux-disk0.qcow2");
		expect(await driver.get("ct-mc-linux")).toBeNull();
		expect(inContainer(nvramFile("ct-mc-linux"))).toBe(false);
	}, 300_000);

	it("undoes the disk when the definition fails, and leaves the machine that was there alone", async () => {
		await create("ct-mc-dup");
		// the name is taken by a domain whose disk is gone: the new disk can be made, the definition cannot
		expect(
			rootVirsh([
				"vol-delete",
				"--pool",
				"neo-vms",
				"--vol",
				"ct-mc-dup-disk0.qcow2",
			]).status,
		).toBe(0);
		await expect(create("ct-mc-dup")).rejects.toThrow();
		expect(await volumes()).not.toContain("ct-mc-dup-disk0.qcow2");
		expect((await driver.get("ct-mc-dup"))?.name).toBe("ct-mc-dup");
	}, 300_000);

	it("clones a stopped machine: both start, and the clone keeps the source's boot entries", async () => {
		await create("ct-mc-src", { startAfter: true });
		await waitFor("ct-mc-src", "running");
		await driver.power("ct-mc-src", "forceOff");
		await waitFor("ct-mc-src", "stopped");
		// a marker in the source's UEFI variables stands for a boot entry
		const written = run([
			"qemu-io",
			"-f",
			"qcow2",
			"-c",
			"write -P 0xab 1M 4096",
			nvramFile("ct-mc-src"),
		]);
		expect(written.status, written.err + written.out).toBe(0);

		const { steps, log } = await create("ct-mc-clone", {
			source: { kind: "clone", from: "ct-mc-src" },
			startAfter: true,
		});
		expect(steps).toEqual(["done", "done", "done"]);
		expect(log.join("\n")).not.toContain("boot entries were not copied");
		await waitFor("ct-mc-clone", "running");
		const copy = await driver.get("ct-mc-clone");
		const source = await driver.get("ct-mc-src");
		expect(copy?.id).not.toBe(source?.id);
		expect(copy?.disks.map((d) => d.volume)).toEqual([
			"ct-mc-clone-disk0.qcow2",
		]);
		expect(copy?.disks[0]?.capacityBytes).toBe(source?.disks[0]?.capacityBytes);
		expect(copy?.cdroms).toEqual([]);

		await driver.power("ct-mc-clone", "forceOff");
		await waitFor("ct-mc-clone", "stopped");
		const read = run([
			"qemu-io",
			"-r",
			"-f",
			"qcow2",
			"-c",
			"read -P 0xab 1M 4096",
			nvramFile("ct-mc-clone"),
		]);
		expect(read.status, read.err + read.out).toBe(0);

		// the source still starts, next to the clone
		await driver.power("ct-mc-src", "start");
		await driver.power("ct-mc-clone", "start");
		await waitFor("ct-mc-src", "running");
		await waitFor("ct-mc-clone", "running");
	}, 600_000);

	it("refuses to clone a running machine", async () => {
		await expect(
			create("ct-mc-clone2", { source: { kind: "clone", from: "ct-mc-src" } }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await volumes()).not.toContain("ct-mc-clone2-disk0.qcow2");
	}, 120_000);

	// Importing an image needs xz and qemu-img next to the job and a staging directory on the host that runs libvirt:
	// machine-create-service.test.ts imports through the API, in the real unit (C-1, I-4).
});
