import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { auditAgentDomain, createRealVm, type VmDriver } from "@neo/host";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	container,
	run,
	skipRealHost,
} from "../../../../tests/integration-real/helpers.js";
import {
	dockerExec,
	dockerSpawn,
	ensureVmHost,
	realFixture,
	removeContractLeftovers,
	rootVirsh,
} from "../../../../tests/integration-real/vm-host.js";
import { createVmHandlers } from "./vm-ops.js";

// The guard of the agent on real libvirt 11 (dev target): a qcow2 whose header names a file outside the pool is refused wherever a disk
// is defined; a snapshot overlay made by libvirt itself keeps working; and what libvirt itself writes for a normal UEFI + TPM machine
// passes the agent's audit.

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const POOL = "/var/lib/libvirt/images/neo-vms";
const SECRET = "/var/tmp/ct-n1-secret";
const EVIL_FILE = "/var/tmp/ct-n1-evil.qcow2";
const ctx = {} as never;

async function waitState(
	driver: VmDriver,
	name: string,
	state: "running" | "stopped",
): Promise<void> {
	const deadline = Date.now() + 60_000;
	while ((await driver.get(name))?.state !== state) {
		if (Date.now() > deadline) throw new Error(`${name} is not ${state}`);
		await sleep(200);
	}
}

/** The bytes of a file inside the dev target. */
const bytesOf = (path: string): Buffer =>
	execFileSync("docker", ["exec", container, "cat", path], {
		maxBuffer: 64 * 2 ** 20,
	});

/** A volume of the pool with the bytes box 1 would send (what `vm.volume.write` hands to the driver). */
async function writeAsBox1(
	driver: VmDriver,
	name: string,
	data: Buffer,
): Promise<void> {
	await driver.createVolume("neo-vms", name, 8 * 2 ** 20, "qcow2");
	await driver.writeVolume("neo-vms", name, data.length, Readable.from([data]));
}

describe.skipIf(skipRealHost)("the agent's disk guard on real libvirt", () => {
	beforeAll(() => {
		ensureVmHost();
		removeContractLeftovers();
	}, 900_000);
	afterAll(() => {
		removeContractLeftovers();
		run(["rm", "-f", SECRET, EVIL_FILE]);
	});

	test("an image whose header names a file outside the pool: libvirt would follow it, the agent refuses it everywhere", async () => {
		const fixture = await realFixture();
		const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
		const handlers = createVmHandlers(driver);
		const n = "ct-n1-1";
		await fixture.scratch(n);
		try {
			// an image made by qemu-img itself, whose header names a file of this box that is not in the pool
			expect(run(["sh", "-c", `echo secret-of-box-2 > ${SECRET}`]).status).toBe(
				0,
			);
			const made = run(
				[
					"qemu-img",
					"create",
					"-f",
					"qcow2",
					"-b",
					SECRET,
					"-F",
					"raw",
					EVIL_FILE,
					"8M",
				],
				"neo",
			);
			expect(made.status, made.err).toBe(0);
			await writeAsBox1(driver, "ct-n1-evil.qcow2", bytesOf(EVIL_FILE));

			const xml = await driver.dumpXml(n);
			const evilXml = xml.replace(
				`${POOL}/${n}-disk0.qcow2`,
				`${POOL}/ct-n1-evil.qcow2`,
			);
			expect(evilXml).not.toBe(xml);
			// the allow-list audit alone lets it through: that was the hole
			expect(auditAgentDomain(evilXml)).toEqual([]);

			// 1. the audited XML: both modes, the definition of the machine stays as it was
			for (const mode of ["create", "replace"] as const)
				await expect(
					handlers["vm.definexml"]({ xml: evilXml, mode }, ctx),
				).rejects.toMatchObject({ code: "INVALID" });
			// 2. a safety revert
			await expect(
				handlers["vm.safety.revert"](
					{ name: n, id: "0123456789ab", savedXml: evilXml },
					ctx,
				),
			).rejects.toMatchObject({ code: "INVALID" });
			// 3. vm.define from a spec naming the volume
			const spec = {
				...(await specOf(fixture, "ct-n1-2")),
			};
			spec.disks = spec.disks.map((d) => ({
				...d,
				volume: "ct-n1-evil.qcow2",
			}));
			await expect(handlers["vm.define"]({ spec }, ctx)).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(await driver.get("ct-n1-2")).toBeNull();
			// 4. copies of the volume follow what it names
			await expect(
				handlers["vm.volume.clone"](
					{ pool: "neo-vms", from: "ct-n1-evil.qcow2", to: "ct-n1-copy.qcow2" },
					ctx,
				),
			).rejects.toMatchObject({ code: "INVALID" });
			// 5. the machine's own definition did not change
			expect(await driver.dumpXml(n)).toContain(`${n}-disk0.qcow2`);
			expect(await driver.dumpXml(n)).not.toContain("ct-n1-evil");

			// The hole itself, shown on the unguarded driver: libvirt starts a machine with this disk and follows the header
			// (the secret file ends up in the backing chain of the running machine, relabelled for the QEMU process).
			await driver.defineXml(evilXml, "replace");
			rootVirsh(["start", "--paused", n]);
			const running = rootVirsh(["dumpxml", n]).out;
			expect(running).toContain(SECRET);
		} finally {
			rootVirsh(["destroy", n]);
			removeContractLeftovers();
		}
	}, 300_000);

	test("a snapshot overlay made by libvirt (backing file in the pool) passes the guard and the revert still works", async () => {
		const fixture = await realFixture();
		const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
		const handlers = createVmHandlers(driver);
		const n = "ct-n1-snap";
		await fixture.scratch(n, { running: true });
		try {
			const made = await driver.safetySnapshot(n, "0123456789ab");
			expect(made.overlays).toHaveLength(1);
			const overlay = (made.overlays[0] ?? "").split("/").at(-1) ?? "";
			// libvirt's overlay names its base in the pool: a header the guard must accept
			const info = run(
				["qemu-img", "info", "--output=json", "-U", `${POOL}/${overlay}`],
				"root",
			);
			expect(JSON.parse(info.out)["backing-filename"]).toContain(POOL);
			const { assertVolumeSelfContained } = await import("@neo/host");
			await assertVolumeSelfContained(driver, "neo-vms", overlay);
			// a copy of the overlay is allowed too, and the saved XML of the base machine passes the revert
			await driver.power(n, "forceOff");
			await waitState(driver, n, "stopped");
			await handlers["vm.safety.revert"](
				{ name: n, id: "0123456789ab", savedXml: made.savedXml },
				ctx,
			);
			expect(await driver.dumpXml(n)).toContain(`${n}-disk0.qcow2`);
		} finally {
			removeContractLeftovers();
		}
	}, 300_000);

	test("what libvirt 11 writes for a normal UEFI + TPM machine passes the agent's audit and is defined again by the agent, running and stopped", async () => {
		const fixture = await realFixture();
		const driver = createRealVm({ exec: dockerExec, spawn: dockerSpawn });
		const handlers = createVmHandlers(driver);
		const n = "ct-n1-uefi";
		await fixture.scratch(n, { running: true, tpm: true });
		try {
			const live = await driver.dumpXml(n);
			expect(live).toContain("<tpm ");
			expect(live).toContain("<nvram");
			expect(auditAgentDomain(live), "running").toEqual([]);
			await handlers["vm.definexml"]({ xml: live, mode: "replace" }, ctx);
			await driver.power(n, "forceOff");
			await waitState(driver, n, "stopped");
			const stopped = await driver.dumpXml(n);
			expect(auditAgentDomain(stopped), "stopped").toEqual([]);
			const answer = await handlers["vm.definexml"](
				{ xml: stopped, mode: "replace" },
				ctx,
			);
			expect(answer).toMatchObject({ name: n });
			expect(await driver.get(n)).toMatchObject({ tpm: true });
		} finally {
			removeContractLeftovers();
		}
	}, 300_000);
});

/** The spec a scratch machine would be made from, under another name (nothing is defined). */
async function specOf(
	fixture: Awaited<ReturnType<typeof realFixture>>,
	name: string,
) {
	const { minimalSpec } = await import(
		"../../../../packages/host/src/contract/vm.contract.js"
	);
	return minimalSpec(name, await fixture.driver.capabilities(), {});
}
