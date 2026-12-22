import { Readable } from "node:stream";
import type { Machine } from "@neo/shared";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { HostExec, KeptDefinition } from "../ports.js";
import {
	assertReadable,
	holdersIn,
	holdingsOf,
	machineFiles,
	readKeptDefinitions,
} from "./holdings.js";
import { qcow2Header } from "./qcow2-fixture.js";
import { createVirsh } from "./virsh.js";

// HOLDINGS: a machine holds what every definition libvirt keeps for it names, not only its persistent definition (C-1): the live one,
// a managed save, and each snapshot (its <domain>, its <inactiveDomain>, its overlays and its memory file), with the bases of the
// qcow2 chains.

const VMS = "/var/lib/libvirt/images/neo-vms";
const ISO = "/var/lib/libvirt/images/neo-iso";

const domain = (disks: string, tag = "domain") => `<${tag} type='kvm'>
  <name>m</name>
  <devices>
${disks}
  </devices>
</${tag}>`;
const disk = (
	file: string,
	type = "qcow2",
) => `    <disk type='file' device='disk'>
      <driver name='qemu' type='${type}'/>
      <source file='${file}'/>
      <target dev='vda' bus='virtio'/>
    </disk>`;
const cdrom = (file: string) => `    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <source file='${file}'/>
      <target dev='sda' bus='sata'/>
    </disk>`;

/** A `<domainsnapshot>` as `virsh snapshot-dumpxml` prints one of a running machine with memory. */
const snapshotXml = `<domainsnapshot>
  <name>s1</name>
  <state>running</state>
  <memory snapshot='external' file='${VMS}/m.s1.mem'/>
  <disks>
    <disk name='vda' snapshot='external' type='file'>
      <driver type='qcow2'/>
      <source file='${VMS}/m-disk0.s1.qcow2'/>
    </disk>
    <disk name='sda' snapshot='no'/>
  </disks>
  ${domain(`${disk(`${VMS}/m-disk0.qcow2`)}\n${cdrom(`${ISO}/installer.iso`)}`)}
  ${domain(disk(`${VMS}/m-old.raw`, "raw"), "inactiveDomain")}
</domainsnapshot>`;

describe("machineFiles: what the kept definitions name", () => {
	test("a snapshot names the disks of its <domain> and <inactiveDomain>, its overlays and its memory file", () => {
		const files = machineFiles([
			{ kind: "persistent", xml: domain(disk(`${VMS}/m-disk0.s1.qcow2`)) },
			{ kind: "snapshot", xml: snapshotXml },
		]);
		expect(files.disks).toEqual([
			{ volume: "m-disk0.s1.qcow2", format: "qcow2" },
			{ volume: "m-disk0.qcow2", format: "qcow2" },
			{ volume: "m-old.raw", format: "raw" },
		]);
		expect(files.files).toEqual(["m.s1.mem"]);
		expect(files.isos).toEqual(["installer.iso"]);
	});

	test("a volume source of the pool counts; files outside the pools do not", () => {
		const files = machineFiles([
			{
				kind: "live",
				xml: domain(`    <disk type='volume' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source pool='neo-vms' volume='m-vol.qcow2'/>
      <target dev='vda' bus='virtio'/>
    </disk>
${disk("/srv/elsewhere.qcow2")}
${cdrom("/srv/elsewhere.iso")}`),
			},
		]);
		expect(files.disks).toEqual([{ volume: "m-vol.qcow2", format: "qcow2" }]);
		expect(files.isos).toEqual([]);
	});
});

type Reply = { code?: number; stdout?: string; stderr?: string };

function virshOf(table: Record<string, Reply>) {
	const calls: string[] = [];
	const exec: HostExec = async (_file, args) => {
		const line = args.slice(2).join(" ");
		calls.push(line);
		const hit = table[line];
		if (!hit)
			return { code: 1, stdout: "", stderr: `error: unscripted: ${line}` };
		return {
			code: hit.code ?? 0,
			stdout: hit.stdout ?? "",
			stderr: hit.stderr ?? "",
		};
	};
	return { virsh: createVirsh(exec), calls };
}

const info = (state: string, managed: "yes" | "no") =>
	`Id: 3\nName: m\nState: ${state}\nPersistent: yes\nManaged save: ${managed}\n`;

describe("readKeptDefinitions: every definition libvirt keeps", () => {
	const base = {
		"dumpxml --domain m --inactive": { stdout: "<domain>persistent</domain>" },
		"dumpxml --domain m": { stdout: "<domain>live</domain>" },
		"managedsave-dumpxml --domain m": { stdout: "<domain>saved</domain>" },
		"snapshot-dumpxml --domain m --snapshotname s1": {
			stdout: "<domainsnapshot>s1</domainsnapshot>",
		},
		"snapshot-dumpxml --domain m --snapshotname s2": {
			code: 1,
			stderr:
				"error: Domain snapshot not found: no domain snapshot with matching name 's2'",
		},
	};

	test("a shut off machine without snapshots: the persistent definition only", async () => {
		const { virsh } = virshOf({
			...base,
			"dominfo --domain m": { stdout: info("shut off", "no") },
			"snapshot-list --domain m --name": { stdout: "\n" },
		});
		expect(await readKeptDefinitions(virsh, "m")).toEqual([
			{ kind: "persistent", xml: "<domain>persistent</domain>" },
		]);
	});

	test("a running machine adds its live definition, a managed save its saved one, and each snapshot (one deleted meanwhile is left out)", async () => {
		const { virsh } = virshOf({
			...base,
			"dominfo --domain m": { stdout: info("running", "no") },
			"snapshot-list --domain m --name": { stdout: "s1\ns2\n\n" },
		});
		expect((await readKeptDefinitions(virsh, "m")).map((d) => d.kind)).toEqual([
			"persistent",
			"live",
			"snapshot",
		]);
		const saved = virshOf({
			...base,
			"dominfo --domain m": { stdout: info("shut off", "yes") },
			"snapshot-list --domain m --name": { stdout: "\n" },
		});
		expect(await readKeptDefinitions(saved.virsh, "m")).toEqual([
			{ kind: "persistent", xml: "<domain>persistent</domain>" },
			{ kind: "managed-save", xml: "<domain>saved</domain>" },
		]);
	});

	test("an error other than a vanished snapshot is not taken as nothing", async () => {
		const { virsh } = virshOf({
			...base,
			"dominfo --domain m": { stdout: info("shut off", "no") },
			"snapshot-list --domain m --name": { stdout: "s3\n" },
			"snapshot-dumpxml --domain m --snapshotname s3": {
				code: 1,
				stderr: "error: internal error: something broke",
			},
		});
		await expect(readKeptDefinitions(virsh, "m")).rejects.toBeInstanceOf(
			NeoError,
		);
	});
});

describe("holdingsOf: what the machines of a box hold", () => {
	const heads: Record<string, Buffer> = {
		"m-disk0.s1.qcow2": qcow2Header({
			backing: "m-disk0.qcow2",
			backingFormat: "qcow2",
		}),
		// the disk of the snapshot's definition stands on a base no current definition names
		"m-disk0.qcow2": qcow2Header({
			backing: `${VMS}/m-base.qcow2`,
			backingFormat: "qcow2",
		}),
		"m-base.qcow2": qcow2Header({}),
		"n.qcow2": qcow2Header({}),
	};
	const defs: Record<string, KeptDefinition[]> = {
		m: [
			{ kind: "persistent", xml: domain(disk(`${VMS}/m-disk0.s1.qcow2`)) },
			{ kind: "snapshot", xml: snapshotXml },
		],
		n: [
			{ kind: "persistent", xml: domain(disk(`${VMS}/n.qcow2`)) },
			{ kind: "live", xml: domain(cdrom(`${ISO}/installer.iso`)) },
		],
	};
	const machine = (name: string, state: Machine["state"]) =>
		({ name, state }) as Machine;
	const vm = {
		list: async () => [machine("m", "stopped"), machine("n", "running")],
		definitions: async (name: string) => {
			const found = defs[name];
			if (!found) throw new NeoError("NOT_FOUND", "gone");
			return found;
		},
		readVolume: async (_pool: string, name: string) => {
			const head = heads[name];
			if (!head) throw new NeoError("NOT_FOUND", "no volume");
			return { bytes: head.length, stream: Readable.from([head]) };
		},
	};

	test("disks of every definition, the bases of their chains, memory files and images in drives; live ones marked", async () => {
		const h = await holdingsOf(vm as never);
		expect([...h.vms.keys()].sort()).toEqual([
			"m-base.qcow2",
			"m-disk0.qcow2",
			"m-disk0.s1.qcow2",
			"m-old.raw",
			"m.s1.mem",
			"n.qcow2",
		]);
		expect([...h.raw]).toEqual(["m-old.raw"]);
		expect(h.qcow2.has("m-base.qcow2")).toBe(true);
		expect(h.qcow2.has("m-old.raw")).toBe(false);
		expect([...h.live]).toEqual(["n.qcow2"]);
		expect(holdersIn(h, "neo-vms", "m-base.qcow2")).toEqual(["m"]);
		expect(holdersIn(h, "neo-iso", "installer.iso")).toEqual(["m", "n"]);
		expect(holdersIn(h, "neo-vms", "free.qcow2")).toEqual([]);
	});

	test("a chain that cannot be read for now makes that machine unreadable and no other; a broken one ends where it breaks (m-A, m-L)", async () => {
		// libvirt busy while the head of m-disk0.qcow2 is read: its base would be missing from the holdings
		const busy = {
			...vm,
			readVolume: async (pool: string, name: string) => {
				if (name === "m-disk0.qcow2")
					throw new NeoError("UNAVAILABLE", "libvirt is busy");
				return vm.readVolume(pool, name);
			},
		};
		const unsure = await holdingsOf(busy as never);
		expect([...unsure.unreadable.keys()]).toEqual(["m"]);
		// what is known of the machine that can be read is still known
		expect(
			holdersIn({ ...unsure, unreadable: new Map() }, "neo-vms", "n.qcow2"),
		).toEqual(["n"]);
		// a question about a volume is a question about every machine; one about the readable machine alone is not
		expect(() => holdersIn(unsure, "neo-vms", "n.qcow2")).toThrow(/machine m /);
		expect(() => assertReadable(unsure, { machine: "n" })).not.toThrow();
		expect(() => assertReadable(unsure, { machine: "m" })).toThrow(
			expect.objectContaining({ code: "UNAVAILABLE" }),
		);
		expect(() => assertReadable(unsure)).toThrow(/machine m /);
		// a base that is not there: the walk ends, what it reached is held
		const { "m-base.qcow2": _gone, ...rest } = heads;
		const broken = {
			...vm,
			readVolume: async (_pool: string, name: string) => {
				const head = rest[name];
				if (!head) throw new NeoError("NOT_FOUND", "no volume");
				return { bytes: head.length, stream: Readable.from([head]) };
			},
		};
		const h = await holdingsOf(broken as never);
		expect(holdersIn(h, "neo-vms", "m-disk0.qcow2")).toEqual(["m"]);
		expect(holdersIn(h, "neo-vms", "m-base.qcow2")).toEqual(["m"]);
	});

	test("machines are read a few at a time, and a base shared by two machines is walked once (m-E)", async () => {
		let running = 0;
		let most = 0;
		let heads = 0;
		const many = Array.from({ length: 12 }, (_, i) =>
			machine(`x${i}`, "stopped"),
		);
		const slow = {
			list: async () => many,
			definitions: async (name: string) => {
				running += 1;
				most = Math.max(most, running);
				await new Promise((r) => setTimeout(r, 5));
				running -= 1;
				// every machine sits on the same overlay
				return [
					{
						kind: "persistent" as const,
						xml: domain(disk(`${VMS}/shared.qcow2`)),
					},
					{
						kind: "live" as const,
						xml: domain(disk(`${VMS}/${name}.raw`, "raw")),
					},
				];
			},
			readVolume: async (pool: string, name: string) => {
				heads += 1;
				return vm.readVolume(pool, name === "shared.qcow2" ? "n.qcow2" : name);
			},
		};
		const h = await holdingsOf(slow as never);
		expect(most).toBeLessThanOrEqual(4);
		expect(most).toBeGreaterThan(1);
		expect(heads).toBe(1);
		expect(holdersIn(h, "neo-vms", "shared.qcow2")).toHaveLength(12);
		await holdingsOf(slow as never, { concurrency: 2 });
		expect(most).toBeLessThanOrEqual(4);
	});

	test("a machine that is gone between the list and its definitions holds nothing", async () => {
		const h = await holdingsOf({
			...vm,
			list: async () => [machine("gone", "stopped")],
		} as never);
		expect(h.vms.size).toBe(0);
	});
});
