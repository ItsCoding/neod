import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { AgentHelper } from "../../apps/server/src/agent/ops.js";
import { startTestBox } from "../../apps/server/src/agent/test-rig.js";
import { startRestore } from "../../apps/server/src/backups/restore.js";
import { finished, makeRig } from "../../apps/server/src/backups/test-rig.js";
import {
	connectionLink,
	createCompositeVm,
} from "../../packages/host/src/box/composite-vm.js";
import { createMockVm } from "../../packages/host/src/mock/vm.js";
import type { VmDriver } from "../../packages/host/src/ports.js";
import { createRealVm } from "../../packages/host/src/real/libvirt.js";
import {
	BackupManifest,
	type RestoreInput,
} from "../../packages/shared/src/index.js";
import { skipRealHost } from "./helpers.js";
import {
	contractName,
	dockerExec,
	dockerSpawn,
	ensureVmHost,
	realFixture,
	removeContractLeftovers,
	rootVirsh,
	stopEventProcesses,
} from "./vm-host.js";

// Backup and restore of a machine on box 2 on a REAL libvirt (the dev target): box 2 is the container's libvirt behind the agent of
// the release (the code that runs on a second box, here in this process behind a pipe), box 1 is the panel's side as it runs: the
// backup engine, the backup and restore jobs, the guard and the composite driver. A running machine is copied from a scratch volume
// that libvirt makes in box 2's pool, streamed to box 1 and removed; the backup is restored as a new machine on box 2, which then
// starts. Not verified here: a second real box over ssh (box-link.test.ts covers the connection), the helper's UEFI and TPM files
// (a fake helper holds them: the machine has no TPM state to read), KVM speed.

const TARGET = { mount: "nas", folder: "neo-backups/vms" } as const;
/** How long a job of this real host may take. */
const REAL_MS = 60_000;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function waitState(
	driver: VmDriver,
	name: string,
	state: "running" | "stopped",
): Promise<void> {
	const deadline = Date.now() + 90_000;
	while ((await driver.get(name))?.state !== state) {
		if (Date.now() > deadline) throw new Error(`${name} is not ${state}`);
		await sleep(250);
	}
}

/** The helper of the box: no firmware state (the machine's NVRAM is made by libvirt at its first start). */
const helper: AgentHelper = {
	async call(op) {
		if (op === "vm.firmware.read")
			return { nvram: null, tpm: null, skipped: [] };
		if (op === "vm.firmware.write") return { ok: true };
		throw new Error(`unexpected ${op}`);
	},
};

describe.skipIf(skipRealHost)(
	"a machine on box 2, on a real libvirt: backup and restore",
	() => {
		beforeAll(() => {
			ensureVmHost();
			removeContractLeftovers();
		}, 900_000);
		afterAll(() => {
			// the box's watch of the machines: its `virsh event` runs on as neo after `box.stop`
			stopEventProcesses();
			removeContractLeftovers();
		});

		test("a running machine is backed up through a scratch volume of box 2, which is gone afterwards; the backup restores as a new machine on box 2 that starts", async () => {
			const real = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
			const fixture = await realFixture();
			const name = contractName("m2bk");
			await fixture.scratch(name, { running: true });
			const box = await startTestBox({ vm: real as never, helper });
			const local = createMockVm();
			const composite = createCompositeVm({ local });
			composite.attach(
				box.id,
				box.driver,
				connectionLink(box.connection, "box-2"),
				box.helper,
			);
			const rig = await makeRig({
				vm: composite as never,
				boxName: () => "box 2",
			});
			try {
				await rig.machines.refresh();
				const started = await rig.backups.run({ name, target: TARGET });
				const view = await finished(rig.jobs, started.jobId, REAL_MS);
				expect(view.state, view.message).toBe("succeeded");
				const row = rig.backups.get(started.backupId);
				const dir = join(rig.base, "mnt", "nas", row.path);
				const manifest = BackupManifest.parse(
					JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
				);
				expect(manifest.consistent).toBe("crash-consistent");
				// libvirt's own copy of the running disk: a qcow2 image, whole
				const disk = readFileSync(join(dir, "vda.qcow2"));
				expect(disk.subarray(0, 4).toString("hex")).toBe("514649fb");
				// nothing of the backup is left in box 2's pool
				const volumes = (await real.volumes("neo-vms")).map((v) => v.name);
				expect(volumes.filter((n) => n.startsWith("neo-backup-"))).toEqual([]);
				expect(volumes).toContain(`${name}-disk0.qcow2`);
				// the machine kept running meanwhile
				expect((await real.get(name))?.state).toBe("running");

				// restored as a new machine on box 2, from the staged copy, through the agent
				await real.power(name, "forceOff");
				await waitState(real, name, "stopped");
				const restored = `${name}-r`;
				const restore = await startRestore(rig.backups, {
					backupId: started.backupId,
					mode: "new",
					name: restored,
					box: box.id,
					startAfter: false,
					opId: crypto.randomUUID(),
				} as RestoreInput);
				const restoreView = await finished(rig.jobs, restore.jobId, REAL_MS);
				expect(restoreView.state, restoreView.message).toBe("succeeded");
				const made = await real.get(restored);
				expect(made?.disks.map((d) => d.volume)).toEqual([
					`${restored}-vda.qcow2`,
				]);
				expect(await local.get(restored)).toBeNull();
				// the restored machine starts on libvirt, and the original is as it was
				await real.power(restored, "start");
				await waitState(real, restored, "running");
				expect((await real.get(name))?.state).toBe("stopped");
				await real.power(restored, "forceOff");
				await waitState(real, restored, "stopped");
				expect(rootVirsh(["domstate", restored]).out.trim()).toBe("shut off");
			} finally {
				rig.dispose();
				await box.stop();
			}
		}, 600_000);
	},
);
