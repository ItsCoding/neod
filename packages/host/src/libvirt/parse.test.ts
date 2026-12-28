import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { NEO_XMLNS, parseDomainXml, parseDomstate } from "./parse.js";

const fixture = (name: string) =>
	readFileSync(
		new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
		"utf8",
	);

describe("parseDomainXml", () => {
	test("a neod domain with UEFI and a qcow2 NVRAM", () => {
		const d = parseDomainXml(fixture("dumpxml-linux-uefi.xml"));
		expect(d).toMatchObject({
			uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61",
			name: "fx-linux",
			title: "Dev box",
			description: "for the build",
			type: "qemu",
			arch: "aarch64",
			machineType: "virt-10.0",
			cpuModel: "max",
			vcpus: 2,
			memoryKiB: 1048576,
			currentMemoryKiB: 524288,
			firmware: "uefi",
			nvramFormat: "qcow2",
			nvramPath: "/var/lib/libvirt/qemu/nvram/fx-linux_VARS.qcow2",
			tpm: false,
			keymap: "de",
			video: "virtio",
			bootOrder: ["cdrom", "disk"],
			neo: { preset: "linux", createdAt: 1793000000000, resetNvram: false },
		});
		expect(d.disks).toEqual([
			{
				target: "vda",
				bus: "virtio",
				format: "qcow2",
				readonly: false,
				pool: "neo-vms",
				volume: "fx-linux-disk0.qcow2",
				path: "/var/lib/libvirt/images/neo-vms/fx-linux-disk0.qcow2",
				bootOrder: 2,
				backing: [],
				shareable: false,
			},
		]);
		expect(d.cdroms).toEqual([
			{
				target: "sda",
				bus: "scsi",
				image: { pool: "neo-iso", volume: "fx-dummy.iso" },
				path: "/var/lib/libvirt/images/neo-iso/fx-dummy.iso",
				bootOrder: 1,
				volumeSource: true,
			},
		]);
		expect(d.nics).toEqual([
			{
				mac: "52:54:00:aa:bb:01",
				model: "virtio",
				source: { kind: "nat" },
				hostDevice: null,
				bootOrder: null,
			},
		]);
	});

	test("secure boot, TPM, two disks, an empty CD drive and a bridge", () => {
		const d = parseDomainXml(fixture("dumpxml-win11-tpm.xml"));
		expect(d).toMatchObject({
			name: "fx-win11",
			arch: "x86_64",
			firmware: "uefi-secure",
			nvramFormat: "qcow2",
			tpm: true,
			keymap: "de-ch",
			video: "vga",
			vcpus: 4,
			memoryKiB: 8388608,
			currentMemoryKiB: 8388608,
			neo: { preset: "windows11", createdAt: 1793000100000 },
			title: null,
		});
		expect(d.disks.map((x) => [x.target, x.bus])).toEqual([
			["vda", "virtio"],
			["sdb", "sata"],
		]);
		expect(d.cdroms.map((x) => [x.target, x.image])).toEqual([
			["sda", { pool: "neo-iso", volume: "fx-dummy.iso" }],
			["sdc", null],
		]);
		expect(d.nics[0]).toMatchObject({
			model: "e1000e",
			source: { kind: "bridge", bridge: "br0" },
		});
		expect(d.bootOrder).toEqual(["disk"]);
	});

	test("a foreign BIOS domain is not managed and keeps what is readable", () => {
		const d = parseDomainXml(fixture("dumpxml-foreign-bios.xml"));
		expect(d).toMatchObject({
			name: "Foreign VM_1",
			firmware: "bios",
			nvramFormat: null,
			tpm: false,
			neo: null,
			keymap: null,
			video: "cirrus",
			bootOrder: ["disk"],
			osInfoId: "http://debian.org/debian/12",
			memoryKiB: 2097152,
		});
		expect(d.disks[0]).toMatchObject({
			target: "vda",
			format: "raw",
			pool: "neo-vms",
			volume: "fx-foreign.img",
		});
		expect(d.nics[0]?.source).toEqual({
			kind: "other",
			description: "libvirt network isolated",
		});
	});

	test("memory units are converted", () => {
		const d = parseDomainXml(
			"<domain type='kvm'><name>m</name><uuid>u</uuid><memory unit='GiB'>2</memory><currentMemory unit='MiB'>512</currentMemory><vcpu>1</vcpu></domain>",
		);
		expect(d.memoryKiB).toBe(2 * 1024 * 1024);
		expect(d.currentMemoryKiB).toBe(512 * 1024);
	});

	test("the namespace constant is the one the builder writes", () => {
		expect(NEO_XMLNS).toBe("https://neo.lab/xmlns/machine/1");
	});

	test("XML that is not a domain is INTERNAL", () => {
		expect(() => parseDomainXml("<network/>")).toThrowError(/without a name/);
		expect(() => parseDomainXml("")).toThrowError();
	});

	test("text in the title and name is plain data", () => {
		const d = parseDomainXml(
			"<domain type='kvm'><name>a&lt;b&gt;&amp;c</name><uuid>u</uuid><title>$(touch x) &amp; `y`</title><memory>1</memory><vcpu>1</vcpu></domain>",
		);
		expect(d.name).toBe("a<b>&c");
		expect(d.title).toBe("$(touch x) & `y`");
	});

	test("a shareable disk and the backend of the TPM are read", () => {
		const win = parseDomainXml(fixture("dumpxml-win11-tpm.xml"));
		expect(win.tpmBackend).toBe("emulator");
		expect(win.disks.every((d) => d.shareable === false)).toBe(true);
		expect(parseDomainXml(fixture("dumpxml-linux-uefi.xml")).tpmBackend).toBe(
			null,
		);
		const xml = `<domain type='kvm'><name>a</name><uuid>u</uuid><memory>1</memory><vcpu>1</vcpu><devices>
<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/var/lib/libvirt/images/neo-vms/a.qcow2'/><target dev='vda' bus='virtio'/><shareable/></disk>
<tpm model='tpm-crb'><backend type='passthrough'><device path='/dev/tpm0'/></backend></tpm></devices></domain>`;
		const d = parseDomainXml(xml);
		expect(d.disks[0]?.shareable).toBe(true);
		expect(d.tpm).toBe(true);
		expect(d.tpmBackend).toBe("passthrough");
	});

	test("the backing chain of a disk is listed outermost first, as paths", () => {
		const d = parseDomainXml(
			`<domain type='kvm'><name>a</name><uuid>u</uuid><memory>1</memory><vcpu>1</vcpu><devices>
<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/var/lib/libvirt/images/neo-vms/a.neo-au-1.mine.qcow2'/>
<backingStore type='file'><format type='qcow2'/><source file='/var/lib/libvirt/images/neo-vms/a.neo-au-1.qcow2'/>
<backingStore type='file'><format type='qcow2'/><source file='/var/lib/libvirt/images/neo-vms/a.qcow2'/><backingStore/></backingStore></backingStore>
<target dev='vda' bus='virtio'/></disk></devices></domain>`,
		);
		expect(d.disks[0]?.backing).toEqual([
			"/var/lib/libvirt/images/neo-vms/a.neo-au-1.qcow2",
			"/var/lib/libvirt/images/neo-vms/a.qcow2",
		]);
	});

	test("the folders a machine shares with the host (`<filesystem>`), one or several, with their guest names", () => {
		const one = parseDomainXml(
			`<domain type='kvm'><name>a</name><uuid>u</uuid><memory>1</memory><vcpu>1</vcpu><devices>
<filesystem type='mount' accessmode='passthrough'><driver type='virtiofs'/><source dir='/srv/share/media'/><target dir='media'/><readonly/></filesystem></devices></domain>`,
		);
		expect(one.filesystems).toEqual([
			{ source: "/srv/share/media", target: "media", readonly: true },
		]);
		const two = parseDomainXml(
			`<domain type='kvm'><name>a</name><uuid>u</uuid><memory>1</memory><vcpu>1</vcpu><devices>
<filesystem type='mount'><source dir='/srv/a'/><target dir='a'/></filesystem>
<filesystem type='mount'><source dir='/srv/b'/><target dir='b'/></filesystem>
<filesystem type='template'><source name='x'/><target dir='c'/></filesystem></devices></domain>`,
		);
		expect(two.filesystems.map((f) => f.source)).toEqual(["/srv/a", "/srv/b"]);
		expect(two.filesystems[0]?.readonly).toBe(false);
		expect(
			parseDomainXml(
				`<domain type='kvm'><name>a</name><uuid>u</uuid><memory>1</memory><vcpu>1</vcpu><devices/></domain>`,
			).filesystems,
		).toEqual([]);
	});
});

describe("parseDomstate", () => {
	const table: [string, string, string | null][] = [
		["running (booted)", "running", null],
		["running (unpaused)", "running", null],
		["paused (user)", "paused", "user"],
		["paused (ioerror)", "paused", "ioerror"],
		["paused (migrating)", "paused", "other"],
		["in shutdown (shutting down)", "stopping", null],
		["shut off (unknown)", "stopped", null],
		["shut off (destroyed)", "stopped", null],
		["crashed (panicked)", "crashed", null],
		["pmsuspended (unknown)", "suspended", null],
		["blocked", "running", null],
		["something new", "stopped", null],
	];
	test.each(table)("%s", (text, state, reason) => {
		expect(parseDomstate(`${text}\n\n`)).toEqual({
			state,
			pausedReason: reason,
		});
	});

	test("says when a machine is off without anybody having turned it off", () => {
		expect(parseDomstate("shut off (failed)").offReason).toBe("failed");
		expect(parseDomstate("shut off (crashed)").offReason).toBe("crashed");
		for (const line of [
			"shut off (shutdown)",
			"shut off (destroyed)",
			"shut off (unknown)",
			"running (booted)",
		])
			expect(parseDomstate(line).offReason).toBeUndefined();
	});

	test("the fixture lines all parse", () => {
		for (const line of fixture("domstate.txt").trim().split("\n"))
			expect(parseDomstate(line).state).toBeDefined();
	});
});
