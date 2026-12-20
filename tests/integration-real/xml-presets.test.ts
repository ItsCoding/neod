import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDomainXml } from "../../packages/host/src/libvirt/xml/build.js";
import { GOLDEN_SPECS } from "../../packages/host/src/libvirt/xml/golden-specs.js";
import type { DomainSpec } from "../../packages/host/src/ports.js";
import { createRealVm } from "../../packages/host/src/real/libvirt.js";
import { run, sh, skipRealHost } from "./helpers.js";
import {
	dockerExec,
	ensureVmHost,
	removeContractLeftovers,
	rootVirsh,
} from "./vm-host.js";

// The domain XML builder against real libvirt: every golden spec is defined (and, with a TCG-friendly rewrite,
// started) on the dev target. The guests are not booted: there is no OS on the 64 MiB scratch volumes.

const MIB = 2 ** 20;
const golden = Object.entries(GOLDEN_SPECS);
const driver = createRealVm({ exec: dockerExec });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The golden spec renamed to a throw-away machine on volumes this test makes, on NAT and TCG (no br0, no KVM here). */
function scratchSpec(spec: DomainSpec, i: number): DomainSpec {
	const name = `ct-xp${i}`;
	return {
		...spec,
		name,
		uuid: `6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5b${String(i).padStart(2, "0")}`,
		accel: "tcg",
		disks: spec.disks.map((d, k) => ({
			...d,
			volume: `${name}-disk${k}.qcow2`,
		})),
		cdroms: spec.cdroms.map((c, k) => ({
			target: c.target,
			image: c.image ? { pool: "neo-iso", volume: `${name}-cd${k}.iso` } : null,
		})),
		nics: spec.nics.map((n) => ({ ...n, source: { kind: "nat" } })),
	};
}

function makeVolumes(spec: DomainSpec) {
	for (const d of spec.disks)
		expect(
			rootVirsh([
				"vol-create-as",
				"--pool",
				"neo-vms",
				"--name",
				d.volume,
				"--capacity",
				`${64 * MIB}b`,
				"--format",
				"qcow2",
			]).status,
		).toBe(0);
	for (const c of spec.cdroms)
		if (c.image)
			expect(
				rootVirsh([
					"vol-create-as",
					"--pool",
					"neo-iso",
					"--name",
					c.image.volume,
					"--capacity",
					`${MIB}b`,
					"--format",
					"raw",
				]).status,
			).toBe(0);
}

async function until(what: string, probe: () => Promise<boolean>, ms = 60_000) {
	const deadline = Date.now() + ms;
	while (!(await probe())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(250);
	}
}

describe.skipIf(skipRealHost)("domain XML on a real host", () => {
	const made: string[] = [];

	beforeAll(() => {
		ensureVmHost();
		removeContractLeftovers();
		// The installer converts the templates of this host's architecture only; the x86_64 goldens need theirs.
		for (const [src, dst] of [
			["OVMF_VARS_4M.fd", "OVMF_VARS_4M.qcow2"],
			["OVMF_VARS_4M.ms.fd", "OVMF_VARS_4M.ms.qcow2"],
		]) {
			const target = `/usr/share/OVMF/${dst}`;
			if (run(["test", "-e", target]).status !== 0) {
				sh(`qemu-img convert -f raw -O qcow2 /usr/share/OVMF/${src} ${target}`);
				made.push(target);
			}
		}
	}, 120_000);

	afterAll(() => {
		removeContractLeftovers();
		for (const path of made) run(["rm", "-f", path]);
	});

	it.each(golden.map(([file, spec], i) => [file, spec, i] as const))(
		"%s defines, starts under TCG and stops",
		async (file, golden, i) => {
			if (file === "clone-nvram-template.xml") return; // covered by the clone test below
			const spec = scratchSpec(golden, i);
			makeVolumes(spec);
			await driver.define(spec);
			const defined = await driver.get(spec.name);
			expect(defined).toMatchObject({
				name: spec.name,
				managed: true,
				preset: spec.preset,
				firmware:
					spec.firmware.kind === "bios"
						? "bios"
						: spec.firmware.secureBoot
							? "uefi-secure"
							: "uefi",
				tpm: spec.tpm,
			});
			await driver.power(spec.name, "start");
			await until(
				`${spec.name} to run`,
				async () => (await driver.get(spec.name))?.state === "running",
			);
			await driver.power(spec.name, "forceOff");
			await until(
				`${spec.name} to stop`,
				async () => (await driver.get(spec.name))?.state === "stopped",
			);
		},
		180_000,
	);

	it("every golden file is what the builder writes today", () => {
		for (const [file, spec] of golden) {
			const path = new URL(
				`../../packages/host/src/libvirt/xml/__golden__/${file}`,
				import.meta.url,
			);
			expect(readFileSync(path, "utf8")).toBe(buildDomainXml(spec));
		}
	});

	it("Secure Boot switches on a stopped x86_64 machine, starts once with a fresh NVRAM and clears its flag", async () => {
		const spec = scratchSpec(
			GOLDEN_SPECS["linux-x86_64-kvm.xml"] as DomainSpec,
			92,
		);
		makeVolumes(spec);
		await driver.define(spec);
		const nvram = `/var/lib/libvirt/qemu/nvram/${spec.name}_VARS.qcow2`;
		const inactive = () =>
			rootVirsh(["dumpxml", "--domain", spec.name, "--inactive"]).out;
		const running = async () =>
			(await driver.get(spec.name))?.state === "running";
		const stopped = async () =>
			(await driver.get(spec.name))?.state === "stopped";

		// aarch64 cannot do it, a running machine cannot do it
		await driver.power(spec.name, "start");
		await until("the machine to run", running);
		await expect(
			driver.updateHardware(spec.name, {
				secureBoot: { enabled: true, resetNvram: true },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await driver.power(spec.name, "forceOff");
		await until("the machine to stop", stopped);
		const firstNvram = sh(`stat -c '%Y %i' ${nvram}`).trim();

		const result = await driver.updateHardware(spec.name, {
			secureBoot: { enabled: true, resetNvram: true },
		});
		expect(result.pendingRestart).toEqual([]);
		expect(await driver.get(spec.name)).toMatchObject({
			firmware: "uefi-secure",
		});
		expect(inactive()).toContain("<neo:resetNvram>1</neo:resetNvram>");
		expect(inactive()).toContain("OVMF_CODE_4M.ms.fd");
		expect(inactive()).toContain("OVMF_VARS_4M.ms.qcow2");
		expect(inactive()).toContain("<smm state='on'/>");

		await sleep(1100); // the NVRAM file's timestamp has second resolution
		await driver.power(spec.name, "start");
		await until("the machine to run with Secure Boot", running);
		expect(sh(`stat -c '%Y %i' ${nvram}`).trim()).not.toBe(firstNvram);
		expect(inactive()).not.toContain("resetNvram");
		await driver.power(spec.name, "forceOff");
		await until("the machine to stop again", stopped);

		await driver.updateHardware(spec.name, {
			secureBoot: { enabled: false, resetNvram: true },
		});
		expect(await driver.get(spec.name)).toMatchObject({ firmware: "uefi" });
		await driver.power(spec.name, "start");
		await until("the machine to run without Secure Boot", running);
		expect(inactive()).not.toContain("resetNvram");
		await driver.power(spec.name, "forceOff");
	}, 300_000);

	it("a clone with the source's NVRAM as template starts and gets a qcow2 NVRAM of its own", async () => {
		const source = scratchSpec(
			GOLDEN_SPECS["linux-aarch64-tcg.xml"] as DomainSpec,
			90,
		);
		makeVolumes(source);
		await driver.define(source);
		await driver.power(source.name, "start");
		await until(
			"the source to run",
			async () => (await driver.get(source.name))?.state === "running",
		);
		await driver.power(source.name, "forceOff");
		const sourceNvram = `/var/lib/libvirt/qemu/nvram/${source.name}_VARS.qcow2`;
		expect(run(["test", "-e", sourceNvram]).status).toBe(0);

		const clone: DomainSpec = scratchSpec(
			{
				...source,
				uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5b91",
				firmware: {
					kind: "uefi",
					secureBoot: false,
					nvramTemplate: sourceNvram,
				},
				nics: [
					{ ...source.nics[0], mac: "52:54:00:12:34:91" },
				] as DomainSpec["nics"],
			},
			91,
		);
		makeVolumes(clone);
		await driver.define(clone);
		await driver.power(clone.name, "start");
		await until(
			"the clone to run",
			async () => (await driver.get(clone.name))?.state === "running",
		);
		await driver.power(clone.name, "forceOff");
		const cloneNvram = `/var/lib/libvirt/qemu/nvram/${clone.name}_VARS.qcow2`;
		const info = sh(`qemu-img info --output=json ${cloneNvram}`);
		expect(info).toContain('"format": "qcow2"');
	}, 240_000);
});
