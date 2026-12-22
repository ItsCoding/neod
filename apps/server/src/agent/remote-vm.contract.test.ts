import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import {
	minimalSpec,
	runVmContract,
	type VmContractFixture,
} from "../../../../packages/host/src/contract/vm.contract.js";
import { startTestBox } from "./test-rig.js";

// The whole VmDriver contract (the one the mock and the libvirt driver pass) against box 1's RemoteVmDriver: every call crosses the
// protocol of phase 1 (schemas, size limits, sessions) to the real agent in this process, which asks a mock host's VM driver.

const MIB = 2 ** 20;
const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function remoteFixture(): Promise<VmContractFixture> {
	const consoleDir = mkdtempSync(join(tmpdir(), "neo-rvm-"));
	dirs.push(consoleDir);
	const box = await startTestBox({ consoleDir });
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
			box.vm.reset();
			await box.stop();
		},
	};
}

runVmContract(
	"remote over the agent (mock host)",
	() => remoteFixture(),
	[
		"core",
		"storage",
		"hardware",
		"snapshots",
		"safety",
		"stats",
		"console",
		"guest",
		"guest-scripted",
	],
	// a write at an offset is the agent's own staged write: box 1 sends whole volumes, and the remote driver refuses an offset
	{ skip: ["a write at an offset"] },
);
