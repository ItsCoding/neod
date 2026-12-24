import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	minimalSpec,
	runVmContract,
	type VmContractFixture,
} from "../contract/vm.contract.js";
import { createMockVm } from "./vm.js";

const MIB = 2 ** 20;

async function mockFixture(
	options: Parameters<typeof createMockVm>[0] = {},
): Promise<VmContractFixture> {
	const driver = createMockVm(options);
	return {
		driver,
		scripted: driver,
		async scratch(name, opts = {}) {
			const caps = await driver.capabilities();
			const format = opts.raw ? "raw" : "qcow2";
			const volume = `${name}-disk0.${format}`;
			await driver.createVolume("neo-vms", volume, 64 * MIB, format);
			const spec = minimalSpec(name, caps, { tpm: opts.tpm });
			await driver.define({
				...spec,
				disks: spec.disks.map((d) => ({ ...d, volume, format })),
			});
			if (opts.running) await driver.power(name, "start");
		},
		async cleanup() {
			driver.reset();
		},
	};
}

runVmContract("mock", () => mockFixture(), [
	"core",
	"storage",
	"hardware",
	"snapshots",
	"safety",
	"backup",
	"stats",
	"console",
	"guest",
	"guest-scripted",
]);

test("the seed is the click dummy", async () => {
	const driver = createMockVm();
	const machines = await driver.list();
	expect(machines.map((m) => [m.name, m.state, m.vcpus, m.memoryMiB])).toEqual([
		["dev-debian-01", "running", 4, 8192],
		["win11-desktop", "running", 6, 12288],
		["haos", "stopped", 2, 4096],
	]);
	const dev = machines[0];
	expect(dev).toMatchObject({
		ip: "192.168.1.41",
		ipSource: "agent",
		autostart: true,
		firmware: "uefi",
		diskCapacityBytes: 100 * 2 ** 30,
		diskAllocationBytes: 60 * 2 ** 30,
	});
	expect(machines[1]).toMatchObject({
		firmware: "uefi-secure",
		tpm: true,
		preset: "windows11",
	});
	expect((await driver.get("win11-desktop"))?.cdroms[0]?.image?.volume).toBe(
		"virtio-win-0.1.266.iso",
	);
	expect(
		(await driver.snapshots("dev-debian-01")).map((s) => [s.name, s.current]),
	).toEqual([
		["before-docker", false],
		["pre-upgrade", true],
	]);
	expect((await driver.snapshots("win11-desktop")).map((s) => s.name)).toEqual([
		"fresh-install",
	]);
	expect(await driver.snapshots("haos")).toEqual([]);
});

test("a machine that is defined again in place gets its address back when it starts (a revert of the safety snapshot)", async () => {
	const driver = createMockVm();
	const xml = await driver.dumpXml("dev-debian-01");
	await driver.power("dev-debian-01", "forceOff");
	await driver.defineXml(xml, "replace");
	expect((await driver.get("dev-debian-01"))?.ip).toBeNull();
	await driver.power("dev-debian-01", "start");
	expect(await driver.get("dev-debian-01")).toMatchObject({
		state: "running",
		ip: "192.168.1.41",
	});
});

test("the seed has six images and the dummy's host", async () => {
	const driver = createMockVm();
	expect(await driver.volumes("neo-iso")).toHaveLength(6);
	const caps = await driver.capabilities();
	expect(caps.hostThreads).toBe(12);
	expect(caps.hostMemoryMiB).toBe(32 * 1024);
	const pool = (await driver.pools()).find((p) => p.name === "neo-vms");
	expect(pool?.capacityBytes).toBe(931_000_000_000);
	expect(pool?.allocationBytes).toBe(412_000_000_000);
});

test("reset restores the seed", async () => {
	const driver = createMockVm();
	await driver.power("dev-debian-01", "forceOff");
	await driver.setTitle("haos", "Home");
	driver.reset();
	expect((await driver.get("dev-debian-01"))?.state).toBe("running");
	expect((await driver.get("haos"))?.title).toBeNull();
});

test("power transitions emit events and honour transitionMs", async () => {
	const driver = createMockVm({ transitionMs: 20 });
	const events: string[] = [];
	driver.watch((e) => {
		if (e.type === "domain") events.push(`${e.name}:${e.detail}`);
	});
	await driver.power("dev-debian-01", "shutdown");
	expect((await driver.get("dev-debian-01"))?.state).toBe("stopping");
	await expect(driver.power("dev-debian-01", "shutdown")).rejects.toMatchObject(
		{
			code: "CONFLICT",
		},
	);
	await new Promise((done) => setTimeout(done, 80));
	expect((await driver.get("dev-debian-01"))?.state).toBe("stopped");
	expect(events).toEqual(["dev-debian-01:Stopped Shutdown"]);
});

test("a running TPM machine can be snapshotted when tpmLiveSnapshots is on", async () => {
	const driver = createMockVm({ tpmLiveSnapshots: true });
	const made = await driver.createSnapshot("win11-desktop", {
		snapshot: "live",
		description: "",
		memory: true,
	});
	expect(made.includesMemory).toBe(true);
	expect((await driver.get("win11-desktop"))?.snapshots.live.allowed).toBe(
		true,
	);
});

test("changes of a running machine apply when it stops", async () => {
	const driver = createMockVm();
	const result = await driver.updateHardware("dev-debian-01", {
		vcpus: 8,
		keymap: "fr",
	});
	expect(result.pendingRestart).toEqual(["vcpus", "keymap"]);
	expect((await driver.get("dev-debian-01"))?.vcpus).toBe(4);
	await driver.power("dev-debian-01", "forceOff");
	const detail = await driver.get("dev-debian-01");
	expect(detail).toMatchObject({ vcpus: 8, keymap: "fr", pendingRestart: [] });
});

test("memory above the maximum is INVALID, running or stopped", async () => {
	const driver = createMockVm();
	await expect(
		driver.updateHardware("dev-debian-01", { memoryMiB: 16384 }),
	).rejects.toMatchObject({ code: "INVALID" });
	await expect(
		driver.updateHardware("haos", { memoryMiB: 8192 }),
	).rejects.toMatchObject({
		code: "INVALID",
	});
});

test("deleting a volume that a machine uses is CONFLICT", async () => {
	const driver = createMockVm();
	await expect(
		driver.deleteVolume("neo-vms", "haos-disk0.qcow2"),
	).rejects.toMatchObject({ code: "CONFLICT" });
	await expect(
		driver.deleteVolume("neo-iso", "virtio-win-0.1.266.iso"),
	).rejects.toMatchObject({ code: "CONFLICT" });
});

test("image conversion writes the output file and reports progress; a missing source is NOT_FOUND", async () => {
	const dir = mkdtempSync(join(tmpdir(), "neo-mock-convert-"));
	try {
		const driver = createMockVm();
		writeFileSync(join(dir, "in.img"), "x");
		const seen: number[] = [];
		await driver.convertImage(
			join(dir, "in.img"),
			join(dir, "out.vmdk"),
			"vmdk",
			(p) => seen.push(p),
		);
		expect(readFileSync(join(dir, "out.vmdk"), "utf8")).toContain("vmdk");
		expect(seen.at(-1)).toBe(100);
		await expect(
			driver.convertImage(join(dir, "nope"), join(dir, "o2"), "raw"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a machine that runs is deleted like on a real host, and refused with onlyOff", async () => {
	const driver = createMockVm();
	await driver.power("dev-debian-01", "start").catch(() => undefined);
	expect(await driver.get("dev-debian-01")).toMatchObject({ state: "running" });
	await expect(
		driver.deleteMachine("dev-debian-01", { deleteDisks: true, onlyOff: true }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(await driver.get("dev-debian-01")).toMatchObject({ state: "running" });
	await driver.deleteMachine("dev-debian-01", { deleteDisks: true });
	expect(await driver.get("dev-debian-01")).toBeNull();
});

test("a snapshot delete re-parents children and moves the current mark", async () => {
	const driver = createMockVm();
	await driver.deleteSnapshot("dev-debian-01", "pre-upgrade");
	const left = await driver.snapshots("dev-debian-01");
	expect(left.map((s) => [s.name, s.current])).toEqual([
		["before-docker", true],
	]);
});
