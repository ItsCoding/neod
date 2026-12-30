import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parseDomainXml } from "../parse.js";
import { editDomain, stripBackingStore } from "./edit.js";

const fixture = (name: string) =>
	readFileSync(
		new URL(`../../../test/fixtures/libvirt/${name}`, import.meta.url),
		"utf8",
	);

const OVERLAID = `<domain type='kvm'>
  <name>m</name>
  <uuid>6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61</uuid>
  <memory unit='KiB'>1048576</memory>
  <vcpu>1</vcpu>
  <os><type arch='x86_64' machine='q35'>hvm</type></os>
  <devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='/img/m.1793313026'/>
      <backingStore type='file'>
        <format type='qcow2'/>
        <source file='/img/m.a.qcow2'/>
        <backingStore type='file'>
          <format type='qcow2'/>
          <source file='/img/m.qcow2'/>
          <backingStore/>
        </backingStore>
      </backingStore>
      <target dev='vda' bus='virtio'/>
    </disk>
    <disk type='file' device='cdrom'>
      <driver name='qemu' type='raw'/>
      <source file='/img/x.iso'/>
      <backingStore/>
      <target dev='sda' bus='sata'/>
      <readonly/>
    </disk>
    <interface type='network'>
      <mac address='52:54:00:aa:bb:01'/>
      <source network='default'/>
      <target dev='vnet0'/>
      <model type='virtio'/>
    </interface>
  </devices>
</domain>`;

describe("stripBackingStore", () => {
	test("removes nested backingStore of every disk and nothing else", () => {
		const out = stripBackingStore(OVERLAID);
		expect(out).not.toContain("backingStore");
		expect(out).not.toContain("m.a.qcow2");
		const before = parseDomainXml(OVERLAID);
		const after = parseDomainXml(out);
		// the chain is what was stripped; everything else is the same
		expect(before.disks.every((d) => d.backing.length > 0)).toBe(true);
		expect(after.disks.every((d) => d.backing.length === 0)).toBe(true);
		expect({
			...after,
			disks: after.disks.map((d) => ({ ...d, backing: [] })),
		}).toEqual({
			...before,
			disks: before.disks.map((d) => ({ ...d, backing: [] })),
		});
		expect(out).toContain("<source file='/img/m.1793313026'/>");
		expect(out).toContain("<source file='/img/x.iso'/>");
		expect(out).toContain("<target dev='vnet0'/>");
		expect(out).toContain("<readonly/>");
	});

	test("a domain without backing stores is unchanged in content", () => {
		const xml = fixture("dumpxml-linux-uefi.xml");
		expect(parseDomainXml(stripBackingStore(xml))).toEqual(parseDomainXml(xml));
	});

	test("text with special characters survives the round trip", () => {
		const out = stripBackingStore(
			"<domain type='kvm'><name>a</name><uuid>u</uuid><title>&lt;b&gt; &amp; 'q' \"d\"</title><memory>1</memory><vcpu>1</vcpu></domain>",
		);
		expect(parseDomainXml(out).title).toBe(`<b> & 'q' "d"`);
	});
});

describe("editDomain", () => {
	test("boot order rewrite: first disk, first CD, first adapter, nothing else", () => {
		const xml = fixture("dumpxml-linux-uefi.xml");
		const out = editDomain(xml, (d) => d.setBootOrder(["disk", "cdrom"]));
		const parsed = parseDomainXml(out);
		expect(parsed.bootOrder).toEqual(["disk", "cdrom"]);
		expect(parsed.disks[0]?.bootOrder).toBe(1);
		expect(parsed.cdroms[0]?.bootOrder).toBe(2);
		const network = parseDomainXml(
			editDomain(xml, (d) => d.setBootOrder(["network", "disk"])),
		);
		expect(network.bootOrder).toEqual(["network", "disk"]);
		expect(network.cdroms[0]?.bootOrder).toBeNull();
	});

	test("the legacy <os><boot dev> is dropped by a boot order rewrite", () => {
		const xml = fixture("dumpxml-win11-tpm.xml");
		expect(xml).toContain("<boot dev='hd'/>");
		const out = editDomain(xml, (d) => d.setBootOrder(["cdrom", "disk"]));
		expect(out).not.toContain("<boot dev=");
		expect(parseDomainXml(out).bootOrder).toEqual(["cdrom", "disk"]);
	});

	test("keymap and video", () => {
		const xml = fixture("dumpxml-linux-uefi.xml");
		const parsed = parseDomainXml(
			editDomain(xml, (d) => {
				d.setKeymap("fr");
				d.setVideo("vga");
			}),
		);
		expect(parsed.keymap).toBe("fr");
		expect(parsed.video).toBe("vga");
	});

	test("a machine without VNC cannot take a keymap", () => {
		expect(() => editDomain(OVERLAID, (d) => d.setKeymap("fr"))).toThrowError(
			expect.objectContaining({ code: "INVALID" }),
		);
	});

	test("loader switch to secure adds smm and the Microsoft template; back removes smm", () => {
		const xml = fixture("dumpxml-win11-tpm.xml");
		const plain = editDomain(xml, (d) => d.setLoader("x86_64", false));
		expect(plain).toContain("OVMF_CODE_4M.fd");
		expect(plain).toContain("OVMF_VARS_4M.qcow2");
		expect(plain).not.toContain("secure='yes'");
		expect(plain).not.toContain("<smm");
		expect(parseDomainXml(plain).firmware).toBe("uefi");
		const secure = editDomain(plain, (d) => d.setLoader("x86_64", true));
		expect(secure).toContain("secure='yes'");
		expect(secure).toContain("OVMF_CODE_4M.ms.fd");
		expect(secure).toContain("OVMF_VARS_4M.ms.qcow2");
		expect(secure).toContain("<smm state='on'/>");
		expect(parseDomainXml(secure).firmware).toBe("uefi-secure");
		// The NVRAM file itself is left alone.
		expect(parseDomainXml(secure).nvramPath).toBe(
			parseDomainXml(xml).nvramPath,
		);
	});

	test("secure boot on aarch64 is INVALID", () => {
		expect(() =>
			editDomain(fixture("dumpxml-linux-uefi.xml"), (d) =>
				d.setLoader("aarch64", true),
			),
		).toThrowError(expect.objectContaining({ code: "INVALID" }));
	});

	test("setNic moves an adapter between NAT and a bridge and drops the live tap name", () => {
		const bridged = editDomain(OVERLAID, (d) =>
			d.setNic("52:54:00:AA:BB:01", { kind: "bridge", bridge: "br0" }),
		);
		const parsed = parseDomainXml(bridged);
		expect(parsed.nics[0]).toMatchObject({
			mac: "52:54:00:aa:bb:01",
			model: "virtio",
			source: { kind: "bridge", bridge: "br0" },
			hostDevice: null,
		});
		const back = parseDomainXml(
			editDomain(bridged, (d) =>
				d.setNic("52:54:00:aa:bb:01", { kind: "nat" }),
			),
		);
		expect(back.nics[0]?.source).toEqual({ kind: "nat" });
	});

	test("setNic of an unknown MAC is NOT_FOUND", () => {
		expect(() =>
			editDomain(OVERLAID, (d) =>
				d.setNic("52:54:00:00:00:00", { kind: "nat" }),
			),
		).toThrowError(expect.objectContaining({ code: "NOT_FOUND" }));
	});

	test("edits keep what they do not touch (devices, metadata, addresses)", () => {
		const xml = fixture("dumpxml-linux-uefi.xml");
		const out = editDomain(xml, (d) => d.setKeymap("it"));
		const before = parseDomainXml(xml);
		const after = parseDomainXml(out);
		expect(after).toEqual({ ...before, keymap: "it", keymapAttr: "it" });
		expect(out).toContain("<address type='pci'");
		expect(out).toContain("neo:machine");
		expect(out).toContain("xmlns:neo='https://neo.lab/xmlns/machine/1'");
	});

	test("XML that is not a domain is INTERNAL", () => {
		expect(() => editDomain("<network/>", () => {})).toThrowError(
			expect.objectContaining({ code: "INTERNAL" }),
		);
	});
});

describe("editDomain setResetNvram", () => {
	test("sets and clears the one-shot flag in the neod metadata", () => {
		const xml = fixture("dumpxml-linux-uefi.xml");
		const on = editDomain(xml, (d) => d.setResetNvram(true));
		expect(on).toContain("<neo:resetNvram>1</neo:resetNvram>");
		expect(parseDomainXml(on).neo?.resetNvram).toBe(true);
		// setting twice leaves one element
		expect(
			editDomain(on, (d) => d.setResetNvram(true)).match(/neo:resetNvram>1/g),
		).toHaveLength(1);
		const off = editDomain(on, (d) => d.setResetNvram(false));
		expect(off).not.toContain("resetNvram");
		expect(parseDomainXml(off).neo).toMatchObject({ resetNvram: false });
		expect(parseDomainXml(off).neo?.preset).toBe("linux");
	});

	test("a machine neod did not make is INVALID", () => {
		expect(() =>
			editDomain(fixture("dumpxml-foreign-bios.xml"), (d) =>
				d.setResetNvram(true),
			),
		).toThrow(/not made by neo/);
	});
});

describe("setDiskFiles", () => {
	const dirs = { "neo-vms": "/var/lib/libvirt/images/neo-vms" };

	test("a volume disk of the machine pool becomes a file; the CD drive and everything else stay", () => {
		const before = fixture("dumpxml-linux-uefi.xml");
		const after = editDomain(before, (doc) => doc.setDiskFiles(dirs));
		expect(after).toContain("<disk type='file' device='disk'>");
		expect(after).toContain(
			"<source file='/var/lib/libvirt/images/neo-vms/fx-linux-disk0.qcow2'/>",
		);
		expect(after).toContain("<disk type='volume' device='cdrom'>");
		const parsed = parseDomainXml(after);
		const original = parseDomainXml(before);
		expect(parsed.disks).toEqual(original.disks);
		expect(parsed.cdroms).toEqual(original.cdroms);
	});

	test("a disk that is already a file, or in another pool, is left alone", () => {
		const foreign = fixture("dumpxml-foreign-bios.xml");
		expect(editDomain(foreign, (doc) => doc.setDiskFiles(dirs))).toBe(
			editDomain(foreign, () => {}),
		);
		const other = fixture("dumpxml-linux-uefi.xml");
		expect(
			editDomain(other, (doc) => doc.setDiskFiles({ "neo-iso": "/x" })),
		).toBe(editDomain(other, () => {}));
	});
});

describe("setClipboard", () => {
	const CHANNEL = [
		"    <channel type='qemu-vdagent'>",
		"      <source>",
		"        <clipboard copypaste='yes'/>",
		"      </source>",
		"      <target type='virtio' name='com.redhat.spice.0'/>",
		"    </channel>",
	].join("\n");

	test("turning it on adds the qemu-vdagent channel with copy and paste, before the VNC display", () => {
		const before = fixture("dumpxml-linux-uefi.xml");
		expect(parseDomainXml(before).vdagent).toBe(false);
		const after = editDomain(before, (doc) => doc.setClipboard(true));
		expect(parseDomainXml(after).vdagent).toBe(true);
		expect(after).toContain(CHANNEL);
		expect(after.indexOf("qemu-vdagent")).toBeLessThan(
			after.indexOf("<graphics"),
		);
		// the guest agent channel stays
		expect(after).toContain("org.qemu.guest_agent.0");
	});

	test("turning it on twice leaves one channel", () => {
		const once = editDomain(fixture("dumpxml-linux-uefi.xml"), (doc) =>
			doc.setClipboard(true),
		);
		const twice = editDomain(once, (doc) => doc.setClipboard(true));
		expect(twice).toBe(once);
		expect(twice.match(/qemu-vdagent/g)).toHaveLength(1);
	});

	test("turning it off removes only that channel, including its libvirt-assigned address", () => {
		const base = fixture("dumpxml-linux-uefi.xml");
		const on = editDomain(base, (doc) => doc.setClipboard(true)).replace(
			"<target type='virtio' name='com.redhat.spice.0'/>",
			"<target type='virtio' name='com.redhat.spice.0'/>\n      <address type='virtio-serial' controller='0' bus='0' port='2'/>",
		);
		const off = editDomain(on, (doc) => doc.setClipboard(false));
		expect(off).not.toContain("qemu-vdagent");
		expect(off).not.toContain("com.redhat.spice.0");
		expect(off).not.toContain("port='2'");
		expect(off).toContain("org.qemu.guest_agent.0");
		expect(off).toBe(editDomain(base, () => {}));
	});

	test("turning it off on a machine without the channel changes nothing", () => {
		const base = fixture("dumpxml-linux-uefi.xml");
		expect(editDomain(base, (doc) => doc.setClipboard(false))).toBe(
			editDomain(base, () => {}),
		);
	});

	test("a machine without a graphics element gets the channel at the end of the devices", () => {
		const bare =
			"<domain type='kvm'><name>a</name><uuid>u</uuid><memory>1</memory><vcpu>1</vcpu><devices><disk type='file' device='disk'><target dev='vda' bus='virtio'/></disk></devices></domain>";
		const out = editDomain(bare, (doc) => doc.setClipboard(true));
		expect(parseDomainXml(out).vdagent).toBe(true);
		expect(out.indexOf("</disk>")).toBeLessThan(out.indexOf("qemu-vdagent"));
	});
});

describe("restore editors", () => {
	const SOURCE = `<domain type='kvm'>
  <name>old</name>
  <uuid>6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61</uuid>
  <memory unit='KiB'>1048576</memory>
  <vcpu>1</vcpu>
  <os>
    <type arch='x86_64' machine='q35'>hvm</type>
    <loader readonly='yes' type='pflash' format='raw'>/usr/share/OVMF/OVMF_CODE_4M.fd</loader>
    <nvram template='/usr/share/OVMF/OVMF_VARS_4M.qcow2' templateFormat='qcow2' format='qcow2'>/var/lib/libvirt/qemu/nvram/old_VARS.qcow2</nvram>
  </os>
  <devices>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='/img/old-vda.qcow2'/>
      <backingStore/>
      <target dev='vda' bus='virtio'/>
    </disk>
    <disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='/img/old-vdb.qcow2'/>
      <target dev='vdb' bus='virtio'/>
    </disk>
    <interface type='bridge'>
      <mac address='52:54:00:aa:bb:cc'/>
      <source bridge='br0'/>
    </interface>
    <interface type='network'>
      <mac address='52:54:00:11:22:33'/>
      <source network='default'/>
    </interface>
  </devices>
</domain>`;

	test("name, uuid, MACs, disk files, dropped disks and the NVRAM path are rewritten and the rest is kept", () => {
		let n = 0;
		const out = editDomain(SOURCE, (doc) => {
			doc.setIdentity({
				name: "restored",
				uuid: "11111111-2222-4333-8444-555555555555",
			});
			doc.renewMacs(() => `52:54:00:00:00:0${++n}`);
			doc.dropDisks(["vdb"]);
			doc.setDiskFile("vda", "/pool/restored-vda.qcow2");
			doc.setNvramPath("/var/lib/libvirt/qemu/nvram/restored_VARS.qcow2");
		});
		const parsed = parseDomainXml(out);
		expect(parsed.name).toBe("restored");
		expect(parsed.uuid).toBe("11111111-2222-4333-8444-555555555555");
		expect(parsed.nics.map((x) => x.mac)).toEqual([
			"52:54:00:00:00:01",
			"52:54:00:00:00:02",
		]);
		expect(parsed.disks.map((d) => [d.target, d.path])).toEqual([
			["vda", "/pool/restored-vda.qcow2"],
		]);
		expect(parsed.nvramPath).toBe(
			"/var/lib/libvirt/qemu/nvram/restored_VARS.qcow2",
		);
		expect(out).toContain("templateFormat='qcow2'");
		// The old chain is gone and an explicit empty one stops libvirt probing the restored image for a backing file.
		expect(out).not.toContain("<backingStore>");
		expect(out).toContain(
			"<source file='/pool/restored-vda.qcow2'/>\n      <backingStore/>",
		);
		expect(out.match(/<backingStore\/>/g)).toHaveLength(1);
		expect(out).not.toContain("old-vda");
	});

	test("a hostile name or path is escaped, never interpreted", () => {
		const out = editDomain(SOURCE, (doc) => {
			doc.setIdentity({
				name: "a</name><evil/>",
				uuid: "11111111-2222-4333-8444-555555555555",
			});
			doc.setDiskFile("vda", "/p/'><x/>.qcow2");
		});
		expect(out).not.toContain("<evil/>");
		expect(out).not.toContain("<x/>");
	});

	test("a restored disk declares the format of the restored file", () => {
		const raw = SOURCE.replace(
			"<driver name='qemu' type='qcow2'/>\n      <source file='/img/old-vdb",
			"<driver name='qemu' type='raw'/>\n      <source file='/img/old-vdb",
		);
		expect(raw).toContain("type='raw'");
		const out = editDomain(raw, (doc) =>
			doc.setDiskFile("vdb", "/pool/restored-vdb.qcow2", "qcow2"),
		);
		expect(out).not.toContain("type='raw'");
	});

	test("the NVRAM template goes back to the stock file of the firmware", () => {
		const odd = SOURCE.replace(
			"template='/usr/share/OVMF/OVMF_VARS_4M.qcow2'",
			"template='/etc/anything'",
		);
		const out = editDomain(odd, (doc) => doc.useStandardNvramTemplate());
		expect(out).toContain("template='/usr/share/OVMF/OVMF_VARS_4M.qcow2'");
		const secure = odd.replace(
			"<loader readonly='yes'",
			"<loader readonly='yes' secure='yes'",
		);
		expect(
			editDomain(secure, (doc) => doc.useStandardNvramTemplate()),
		).toContain("OVMF_VARS_4M.ms.qcow2");
	});

	test("the stock NVRAM template is qcow2, also where the one before was raw", () => {
		const raw = SOURCE.replace(
			"template='/usr/share/OVMF/OVMF_VARS_4M.qcow2'",
			"template='/usr/share/OVMF/OVMF_VARS_4M.fd'",
		).replace("templateFormat='qcow2'", "templateFormat='raw'");
		expect(raw).toContain("templateFormat='raw'");
		const out = editDomain(raw, (doc) => doc.useStandardNvramTemplate());
		expect(out).toContain("template='/usr/share/OVMF/OVMF_VARS_4M.qcow2'");
		expect(out).toContain("templateFormat='qcow2'");
	});

	test("a disk or an NVRAM that is not there is a refusal", () => {
		expect(() =>
			editDomain(SOURCE, (doc) => doc.setDiskFile("vdz", "/p/x")),
		).toThrow(/no disk vdz/);
		expect(() =>
			editDomain(SOURCE.replace(/<nvram[\s\S]*?<\/nvram>/, ""), (doc) =>
				doc.setNvramPath("/p/x"),
			),
		).toThrow(/no NVRAM/);
	});
});

describe("ejectCdroms (a machine that moves to another box)", () => {
	const XML = `<domain type='kvm'><name>m</name><uuid>6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61</uuid><memory unit='KiB'>1048576</memory><vcpu>1</vcpu><os><type arch='x86_64' machine='q35'>hvm</type></os><devices>
<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/pool/m-disk0.qcow2'/><target dev='vda' bus='virtio'/></disk>
<disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='/iso/debian.iso'/><target dev='sda' bus='sata'/><readonly/></disk>
</devices></domain>`;

	test("the CD drive stays with nothing in it, and the disk is untouched", () => {
		const out = editDomain(XML, (doc) => doc.ejectCdroms());
		const parsed = parseDomainXml(out);
		expect(parsed.cdroms).toHaveLength(1);
		expect(parsed.cdroms[0]?.path).toBeNull();
		expect(parsed.disks.map((d) => d.path)).toEqual(["/pool/m-disk0.qcow2"]);
		expect(out).not.toContain("debian.iso");
	});

	test("only the files that are asked for go, whether the drive names a file or a volume", () => {
		const two = XML.replace(
			"</devices>",
			"<disk type='volume' device='cdrom'><source pool='neo-iso' volume='seed.iso'/><target dev='sdb' bus='sata'/><readonly/></disk></devices>",
		);
		const paths = (out: string) =>
			parseDomainXml(out).cdroms.map((c) => Boolean(c.path ?? c.image));
		expect(
			paths(editDomain(two, (doc) => doc.ejectCdroms((f) => f === "seed.iso"))),
		).toEqual([true, false]);
		expect(
			paths(
				editDomain(two, (doc) => doc.ejectCdroms((f) => f === "debian.iso")),
			),
		).toEqual([false, true]);
	});
});
