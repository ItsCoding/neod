import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVm } from "@neo/host";
import { afterAll } from "vitest";
import {
	minimalSpec,
	runVmContract,
	type VmContractFixture,
} from "../../../../packages/host/src/contract/vm.contract.js";
import { testLayers } from "./layers-rig.js";
import { startTestBox } from "./test-rig.js";

// The whole VmDriver contract (the one the mock and the libvirt driver pass) against box 1's RemoteVmDriver: every call crosses the
// protocol of phase 1 (schemas, size limits, sessions) to the real agent in this process, which asks a mock host's VM driver.

const MIB = 2 ** 20;
const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function remoteFixture(
	opts: { layers?: boolean } = {},
): Promise<VmContractFixture> {
	const consoleDir = mkdtempSync(join(tmpdir(), "neo-rvm-"));
	dirs.push(consoleDir);
	// with layer units, run in this process over the box's VM (`layers-rig.ts`); without, a box that offers no direct backups
	const vm = opts.layers ? createMockVm() : undefined;
	const rig = vm ? testLayers(vm) : undefined;
	const box = await startTestBox({
		consoleDir,
		...(vm && rig ? { vm, layers: rig.deps, volumeLocks: rig.locks } : {}),
	});
	const driver = box.driver;
	return {
		driver,
		scripted: box.vm,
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
			rig?.stop();
			box.vm.reset();
			await box.stop();
		},
	};
}

runVmContract("remote over the agent (mock host)", () => remoteFixture(), [
	"core",
	"storage",
	"hardware",
	"snapshots",
	"safety",
	"backup-refused",
	"stats",
	"console",
	"guest",
	"guest-scripted",
]);

// a box that keeps backup layers in units of its own reads disks in place like box 1
runVmContract(
	"remote over the agent, with layer units (mock host)",
	() => remoteFixture({ layers: true }),
	["backup"],
);
