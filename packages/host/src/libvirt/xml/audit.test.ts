import { describe, expect, test } from "vitest";
import { POOL_DIRS } from "../parse.js";
import {
	auditAgentDomain,
	auditRestoredDomain,
	type RestoreExpectation,
	rawXmlProblem,
} from "./audit.js";
import { buildDomainXml } from "./build.js";
import { editDomain } from "./edit.js";
import { NVRAM_DIR } from "./firmware.js";
import { BASE_SPEC, GOLDEN_SPECS } from "./golden-specs.js";

function expectationOf(spec: typeof BASE_SPEC): RestoreExpectation {
	return {
		name: spec.name,
		uuid: spec.uuid,
		disks: Object.fromEntries(
			spec.disks.map((d) => [d.target, `${POOL_DIRS[d.pool]}/${d.volume}`]),
		),
		nvram:
			spec.firmware.kind === "uefi"
				? `${NVRAM_DIR}/${spec.name}_VARS.qcow2`
				: null,
	};
}

const standard = (xml: string) =>
	editDomain(xml, (d) => d.useStandardNvramTemplate());

describe("a definition made of neod's own parts", () => {
	for (const [file, spec] of Object.entries(GOLDEN_SPECS))
		test(`${file} passes`, () => {
			const xml = standard(buildDomainXml(spec));
			expect(auditRestoredDomain(xml, expectationOf(spec))).toEqual([]);
		});

	test("a Windows machine with a TPM and Secure Boot passes", () => {
		const spec = {
			...BASE_SPEC,
			preset: "windows11" as const,
			tpm: true,
			firmware: { kind: "uefi" as const, secureBoot: true },
		};
		expect(
			auditRestoredDomain(standard(buildDomainXml(spec)), expectationOf(spec)),
		).toEqual([]);
	});
});

describe("the audit of a definition sent to the agent of a box", () => {
	for (const [file, spec] of Object.entries(GOLDEN_SPECS))
		test(`${file} passes`, () => {
			expect(auditAgentDomain(standard(buildDomainXml(spec)))).toEqual([]);
		});

	test("a disk that is not a volume of the neo-vms pool is reported by its drive", () => {
		const xml = buildDomainXml(BASE_SPEC).replace(
			"/var/lib/libvirt/images/neo-vms/dev-box-disk0.qcow2",
			"/srv/elsewhere/dev-box-disk0.qcow2",
		);
		expect(auditAgentDomain(xml).join(" ")).toContain("vda");
	});

	test("the bridge is one the box really has, not br0 by name and not any name", () => {
		const onBridge = (name: string) =>
			buildDomainXml({
				...BASE_SPEC,
				nics: [
					{
						mac: "52:54:00:12:34:56",
						model: "virtio",
						source: { kind: "bridge", bridge: name },
					},
				],
			});
		// default: br0 only (what a restore expects)
		expect(auditAgentDomain(onBridge("br0"))).toEqual([]);
		expect(auditAgentDomain(onBridge("lan1")).join(" ")).toContain("bridge");
		// the box has lan1 and br0
		expect(auditAgentDomain(onBridge("lan1"), ["lan1", "br0"])).toEqual([]);
		// the box does not have virbr9, whatever it is called; a name with a quote or a space is not a bridge name at all
		expect(auditAgentDomain(onBridge("virbr9"), ["lan1"]).join(" ")).toContain(
			"bridge",
		);
		expect(auditAgentDomain(onBridge("lan1"), ["br0"]).join(" ")).toContain(
			"bridge",
		);
		expect(
			auditAgentDomain(onBridge("lan1").replace("'lan1'", "'lan1 x'"), [
				"lan1 x",
			]).length,
		).toBeGreaterThan(0);
	});

	test("a hard disk read as vmdk (its descriptor names the extents) or with no format is refused; qcow2 and raw pass", () => {
		const base = buildDomainXml(BASE_SPEC);
		expect(base).toContain("type='qcow2'");
		for (const bad of ["vmdk", "vhdx", "qed"])
			expect(
				auditAgentDomain(base.replace("type='qcow2'", `type='${bad}'`)).join(
					" ",
				),
			).toContain("not a qcow2 or raw image");
		expect(
			auditAgentDomain(base.replace("type='qcow2'", "type='raw'")),
		).toEqual([]);
	});
});

const good = buildDomainXml(BASE_SPEC);
const expectation = expectationOf(BASE_SPEC);
const problemsOf = (xml: string, e: RestoreExpectation = expectation) =>
	auditRestoredDomain(xml, e);
const inDevices = (snippet: string) =>
	good.replace("  </devices>", `${snippet}\n  </devices>`);
const inDomain = (snippet: string) =>
	good.replace("</domain>", `${snippet}\n</domain>`);

describe("hostile definitions are refused", () => {
	const hostile: Record<string, string> = {
		"a host block device as a disk": inDevices(
			"<disk type='block' device='disk'><source dev='/dev/nvme0n1'/><target dev='vdz' bus='virtio'/></disk>",
		),
		"a second file disk the backup does not have": inDevices(
			"<disk type='file' device='disk'><source file='/etc/shadow'/><target dev='vdb' bus='virtio'/></disk>",
		),
		"the disk pointing at a host path": good.replace(
			"/var/lib/libvirt/images/neo-vms/dev-box-disk0.qcow2",
			"/dev/sda",
		),
		"a CD drive naming a disk of another machine": inDevices(
			"<disk type='file' device='cdrom'><source file='/var/lib/libvirt/images/neo-vms/other-disk0.qcow2'/><target dev='sdb' bus='sata'/></disk>",
		),
		"a lun disk": inDevices(
			"<disk type='block' device='lun'><source dev='/dev/sda'/><target dev='sdc' bus='scsi'/></disk>",
		),
		"a root seclabel": inDomain(
			"<seclabel type='static' model='dac'><label>+0:+0</label></seclabel>",
		),
		"a dynamic seclabel with a base label": inDomain(
			"<seclabel type='dynamic' model='dac' relabel='yes'><baselabel>+0:+0</baselabel></seclabel>",
		),
		"qemu:commandline": good
			.replace("<domain type='kvm'>", "<domain type='kvm' xmlns:qemu='x'>")
			.replace(
				"</domain>",
				"<qemu:commandline><qemu:arg value='-fsdev'/></qemu:commandline>\n</domain>",
			),
		"a namespaced element without the declaration": inDomain(
			"<qemu:commandline/>",
		),
		"a filesystem passthrough of /": inDevices(
			"<filesystem type='mount'><source dir='/'/><target dir='host'/></filesystem>",
		),
		"a hostdev": inDevices(
			"<hostdev mode='subsystem' type='pci'><source><address domain='0' bus='1' slot='0' function='0'/></source></hostdev>",
		),
		"a redirdev": inDevices("<redirdev bus='usb' type='spicevmc'/>"),
		"a smartcard": inDevices("<smartcard mode='host'/>"),
		"shared memory": inDevices(
			"<shmem name='x'><model type='ivshmem-plain'/><size unit='M'>4</size></shmem>",
		),
		"a serial device on a host file": inDevices(
			"<serial type='file'><source path='/etc/cron.d/x'/><target port='0'/></serial>",
		),
		"a channel on a host socket": inDevices(
			"<channel type='unix'><source mode='bind' path='/run/x.sock'/><target type='virtio' name='x'/></channel>",
		),
		"a tpm passthrough": inDevices(
			"<tpm model='tpm-tis'><backend type='passthrough'><device path='/dev/tpm0'/></backend></tpm>",
		),
		"VNC on all interfaces": good.replace(
			"<listen type='socket'/>",
			"<listen type='address' address='0.0.0.0'/>",
		),
		"an emulator of the guest's choosing": inDevices(
			"<emulator>/tmp/evil</emulator>",
		),
		"a network adapter on another bridge": good.replace(
			"<source bridge='br0'/>",
			"<source bridge='virbr9'/>",
		),
		"a network adapter script": good.replace(
			"<model type='virtio'/>",
			"<model type='virtio'/><script path='/tmp/x.sh'/>",
		),
		"a loader outside the firmware folders": good.replace(
			"/usr/share/OVMF/OVMF_CODE_4M.fd",
			"/tmp/evil.fd",
		),
		"an NVRAM file somewhere else": good.replace(
			`${NVRAM_DIR}/dev-box_VARS.qcow2`,
			"/etc/passwd",
		),
		"an NVRAM template that is not the stock one": good.replace(
			"/usr/share/OVMF/OVMF_VARS_4M.qcow2",
			"/var/lib/libvirt/qemu/nvram/other_VARS.qcow2",
		),
		"a kernel to boot from the host": good.replace(
			"<type arch='x86_64' machine='q35'>hvm</type>",
			"<type arch='x86_64' machine='q35'>hvm</type><kernel>/boot/vmlinuz</kernel><cmdline>init=/bin/sh</cmdline>",
		),
		"a firmware attribute on os": good.replace("<os>", "<os firmware='efi'>"),
		"an entity declaration": `<?xml version='1.0'?><!DOCTYPE domain [<!ENTITY x SYSTEM 'file:///etc/passwd'>]>${good}`,
		"memory beyond a tebibyte": good.replace(
			"<memory unit='MiB'>2048</memory>",
			"<memory unit='GiB'>5000</memory>",
		),
		"more than 64 CPUs": good.replace(
			"<vcpu placement='static'>2</vcpu>",
			"<vcpu placement='static'>512</vcpu>",
		),
		"an unknown top-level element": inDomain("<sysinfo type='smbios'/>"),
		"a second devices section": inDomain(
			"<devices><hostdev mode='subsystem' type='usb'/></devices>",
		),
		"foreign metadata": good.replace(
			"<metadata>",
			"<metadata><other:x xmlns:other='y'/>",
		),
		"another name": good.replace("<name>dev-box</name>", "<name>other</name>"),
		"another uuid": good.replace(
			"6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a70",
			"6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a99",
		),
		"a missing disk": good.replace(/<disk[\s\S]*?<\/disk>/, ""),
		"a CD drive read as qcow2": inDevices(
			"<disk type='volume' device='cdrom'><driver name='qemu' type='qcow2'/><source pool='neo-nas' volume='evil.iso'/><target dev='sdb' bus='sata'/><readonly/></disk>",
		),
		"an empty CD drive declared qcow2 (a later insert keeps the driver)":
			inDevices(
				"<disk type='file' device='cdrom'><driver name='qemu' type='qcow2'/><target dev='sdb' bus='sata'/><readonly/></disk>",
			),
		"an empty CD drive with no driver": inDevices(
			"<disk type='file' device='cdrom'><target dev='sdb' bus='sata'/><readonly/></disk>",
		),
		"a CD drive read as vmdk": inDevices(
			"<disk type='file' device='cdrom'><driver name='qemu' type='vmdk'/><source file='/var/lib/libvirt/images/neo-iso/x.iso'/><target dev='sdb' bus='sata'/><readonly/></disk>",
		),
		"a CD drive with an image and no driver type": inDevices(
			"<disk type='file' device='cdrom'><driver name='qemu'/><source file='/var/lib/libvirt/images/neo-iso/x.iso'/><target dev='sdb' bus='sata'/><readonly/></disk>",
		),
		"a CD drive with an image and no driver": inDevices(
			"<disk type='file' device='cdrom'><source file='/var/lib/libvirt/images/neo-iso/x.iso'/><target dev='sdb' bus='sata'/><readonly/></disk>",
		),
		"a backing chain in the definition": good.replace(
			"<target dev='vda'",
			"<backingStore type='file'><format type='qcow2'/><source file='/var/lib/neo/secret.key'/></backingStore><target dev='vda'",
		),
		"a second empty backing store": good.replace(
			"<target dev='vda'",
			"<backingStore/><backingStore/><target dev='vda'",
		),
		"an unknown feature": good.replace("<acpi/>", "<acpi/><evil file='x'/>"),
		"a path in a feature": good.replace("<acpi/>", "<acpi path='/etc/x'/>"),
		"a default namespace on a subtree": good.replace(
			"<features>",
			"<features xmlns='http://libvirt.org/schemas/domain/qemu/1.0'>",
		),
		"a default namespace on a leaf": good.replace(
			"<model type='virtio'/>",
			"<model type='virtio' xmlns='y'/>",
		),
		"a host path as the CPU model": good.replace(
			"<cpu mode='host-passthrough' check='none' migratable='off'/>",
			"<cpu mode='custom'><model>/etc/passwd</model></cpu>",
		),
		"a namespaced attribute in the clock": good.replace(
			"<clock offset='utc'/>",
			"<clock offset='utc' q:x='1'/>",
		),
		"an unknown element in pm": inDomain("<pm><evil/></pm>"),
		"a second source in a disk": good.replace(
			"<target dev='vda'",
			"<source file='/etc/shadow'/><target dev='vda'",
		),
		"a second target in a disk": good.replace(
			"<target dev='vda'",
			"<target dev='vda' bus='virtio'/><target dev='vdb'",
		),
		"a second source in an adapter": good.replace(
			"<source bridge='br0'/>",
			"<source bridge='br0'/><source bridge='virbr9'/>",
		),
		"a disk element with an extra source child": good.replace(
			"<source file='/var/lib/libvirt/images/neo-vms/dev-box-disk0.qcow2'/>",
			"<source file='/var/lib/libvirt/images/neo-vms/dev-box-disk0.qcow2'><seclabel model='dac' relabel='yes'><label>+0:+0</label></seclabel></source>",
		),
	};
	for (const [what, xml] of Object.entries(hostile))
		test(what, () => {
			expect(problemsOf(xml).length, what).toBeGreaterThan(0);
		});

	// The agent of a second box audits a definition it is sent with an expectation made of its own places; only the checks of
	// name, UUID and "the backup's disks are all there" have nothing to compare with.
	const needsExpectation = new Set([
		"another name",
		"another uuid",
		"a missing disk",
	]);
	for (const [what, xml] of Object.entries(hostile))
		if (!needsExpectation.has(what))
			test(`the agent's audit: ${what}`, () => {
				expect(auditAgentDomain(xml).length, what).toBeGreaterThan(0);
			});

	test("one empty backing store per disk is fine (what a restore writes)", () => {
		expect(
			problemsOf(
				good.replace("<target dev='vda'", "<backingStore/><target dev='vda'"),
			),
		).toEqual([]);
	});

	test("the raw text check sees a DOCTYPE or a processing instruction before anything parses it", () => {
		expect(rawXmlProblem(good)).toBeNull();
		expect(rawXmlProblem(`<?xml version='1.0'?>${good}`)).toBeNull();
		expect(
			rawXmlProblem(
				`<!DOCTYPE domain [<!ENTITY x SYSTEM 'file:///etc/passwd'>]>${good}`,
			),
		).toMatch(/DOCTYPE/);
		expect(rawXmlProblem(`<?xml-stylesheet href='x'?>${good}`)).toMatch(
			/DOCTYPE/,
		);
	});

	test("the message names the offending element", () => {
		expect(
			problemsOf(inDevices("<filesystem type='mount'/>")).join(" "),
		).toContain("filesystem");
	});

	test("a CD drive in the ISO library or on a NAS pool is fine, an empty one too", () => {
		const cd = (source: string) =>
			inDevices(
				`<disk type='${source.includes("pool=") ? "volume" : "file"}' device='cdrom'><driver name='qemu' type='raw'/>${source}<target dev='sdb' bus='sata'/><readonly/></disk>`,
			);
		expect(problemsOf(cd(""))).toEqual([]);
		expect(
			problemsOf(
				cd("<source file='/var/lib/libvirt/images/neo-iso/debian.iso'/>"),
			),
		).toEqual([]);
		expect(
			problemsOf(
				cd(
					"<source pool='neo-nas-0a1b2c3d' volume='win.iso'><seclabel model='dac' relabel='no'/></source>",
				),
			),
		).toEqual([]);
		expect(
			problemsOf(
				cd("<source file='/var/lib/libvirt/images/neo-iso/../../../etc/x'/>"),
			),
		).not.toEqual([]);
	});

	test("a BIOS machine with a loader is refused, and a UEFI machine without one", () => {
		const bios = { ...BASE_SPEC, firmware: { kind: "bios" as const } };
		const biosXml = buildDomainXml(bios);
		expect(problemsOf(biosXml, expectationOf(bios))).toEqual([]);
		expect(problemsOf(good, expectationOf(bios)).length).toBeGreaterThan(0);
		expect(problemsOf(biosXml, expectation).length).toBeGreaterThan(0);
	});
});
