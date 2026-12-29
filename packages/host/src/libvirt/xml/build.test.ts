import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { XMLParser } from "fast-xml-parser";
import { describe, expect, test } from "vitest";
import type { DomainSpec } from "../../ports.js";
import { parseDomainXml } from "../parse.js";
import { buildDomainXml } from "./build.js";
import { BASE_SPEC, GOLDEN_SPECS } from "./golden-specs.js";

const goldenUrl = (name: string) =>
	new URL(`./__golden__/${name}`, import.meta.url);

describe("buildDomainXml golden files", () => {
	test.each(Object.entries(GOLDEN_SPECS))("%s", (file, spec) => {
		const xml = buildDomainXml(spec);
		const path = goldenUrl(file);
		// Regenerate with NEO_UPDATE_GOLDEN=1 and review the diff. A golden that is missing is a failure, not a new golden.
		if (process.env.NEO_UPDATE_GOLDEN === "1") {
			mkdirSync(dirname(path.pathname), { recursive: true });
			writeFileSync(path, xml);
		}
		expect(
			existsSync(path),
			`golden file ${file} is missing (NEO_UPDATE_GOLDEN=1 writes it)`,
		).toBe(true);
		expect(xml).toBe(readFileSync(path, "utf8"));
	});

	test("every golden parses back to what the spec said", () => {
		for (const spec of Object.values(GOLDEN_SPECS)) {
			const parsed = parseDomainXml(buildDomainXml(spec));
			expect(parsed).toMatchObject({
				name: spec.name,
				uuid: spec.uuid,
				arch: spec.arch,
				vcpus: spec.vcpus,
				memoryKiB: spec.maxMemoryMiB * 1024,
				currentMemoryKiB: spec.memoryMiB * 1024,
				tpm: spec.tpm,
				keymap: spec.keymap,
				video: spec.video,
				firmware:
					spec.firmware.kind === "bios"
						? "bios"
						: spec.firmware.secureBoot
							? "uefi-secure"
							: "uefi",
				bootOrder: spec.bootOrder,
				neo: { preset: spec.preset, createdAt: spec.createdAt },
			});
			expect(parsed.disks.map((d) => d.volume)).toEqual(
				spec.disks.map((d) => d.volume),
			);
			expect(parsed.nics.map((n) => n.mac)).toEqual(
				spec.nics.map((n) => n.mac),
			);
		}
	});
});

const with_ = (over: Partial<DomainSpec>): DomainSpec => ({
	...BASE_SPEC,
	...over,
});
const invalid = (spec: DomainSpec) =>
	expect(() => buildDomainXml(spec)).toThrowError(
		expect.objectContaining({ code: "INVALID" }),
	);

describe("buildDomainXml rules", () => {
	test("never emits firmware='efi'", () => {
		for (const spec of Object.values(GOLDEN_SPECS))
			expect(buildDomainXml(spec)).not.toMatch(/firmware=['"]efi['"]/);
	});

	test("UEFI uses the explicit loader and a qcow2 NVRAM from the pre-converted template (L3)", () => {
		const xml = buildDomainXml(BASE_SPEC);
		expect(xml).toContain(
			"<loader readonly='yes' type='pflash' format='raw'>/usr/share/OVMF/OVMF_CODE_4M.fd</loader>",
		);
		expect(xml).toContain(
			"<nvram template='/usr/share/OVMF/OVMF_VARS_4M.qcow2' templateFormat='qcow2' format='qcow2'>/var/lib/libvirt/qemu/nvram/dev-box_VARS.qcow2</nvram>",
		);
	});

	test("Windows 11 gets the secure loader, smm, the Microsoft template and a tpm-crb", () => {
		const xml = buildDomainXml(
			GOLDEN_SPECS["windows11-x86_64-kvm.xml"] as DomainSpec,
		);
		expect(xml).toContain("secure='yes'");
		expect(xml).toContain("OVMF_CODE_4M.ms.fd");
		expect(xml).toContain("OVMF_VARS_4M.ms.qcow2");
		expect(xml).toContain("<smm state='on'/>");
		expect(xml).toContain("<tpm model='tpm-crb'>");
		expect(xml).toContain("hypervclock");
		expect(xml).toContain("<clock offset='localtime'>");
	});

	test("aarch64 uses tpm-tis, the AAVMF code and the virt machine", () => {
		const xml = buildDomainXml(
			with_({ arch: "aarch64", accel: "tcg", tpm: true }),
		);
		expect(xml).toContain("<tpm model='tpm-tis'>");
		expect(xml).toContain("AAVMF_CODE.no-secboot.fd");
		expect(xml).toContain("machine='virt'");
		expect(xml).toContain("<gic version='3'/>");
		expect(xml).toContain("<model>max</model>");
	});

	test("the CPU follows the accelerator and the architecture", () => {
		expect(buildDomainXml(BASE_SPEC)).toContain(
			"<cpu mode='host-passthrough' check='none' migratable='off'/>",
		);
		expect(buildDomainXml(with_({ accel: "tcg" }))).toContain(
			"<model fallback='allow'>qemu64</model>",
		);
		expect(buildDomainXml(with_({ accel: "tcg" }))).toContain(
			"<domain type='qemu'>",
		);
		expect(buildDomainXml(BASE_SPEC)).toContain("<domain type='kvm'>");
	});

	test("boot order is per device, never <os><boot dev>", () => {
		const xml = buildDomainXml(
			GOLDEN_SPECS["linux-x86_64-kvm.xml"] as DomainSpec,
		);
		expect(xml).not.toMatch(/<boot dev=/);
		const parsed = parseDomainXml(xml);
		expect(parsed.cdroms[0]?.bootOrder).toBe(1);
		expect(parsed.disks[0]?.bootOrder).toBe(2);
	});

	test("a CD drive is sata on x86_64 and scsi (with a virtio-scsi controller) on aarch64", () => {
		const cds = [{ target: "sda", image: null }];
		expect(buildDomainXml(with_({ cdroms: cds }))).toContain(
			"<target dev='sda' bus='sata'/>",
		);
		const arm = buildDomainXml(
			with_({ arch: "aarch64", accel: "tcg", cdroms: cds }),
		);
		expect(arm).toContain("<target dev='sda' bus='scsi'/>");
		expect(arm).toContain("<controller type='scsi' model='virtio-scsi'/>");
	});

	test("NAS CDs get seclabel relabel=no, library CDs do not", () => {
		const xml = buildDomainXml(
			GOLDEN_SPECS["nat-cdrom-x86_64.xml"] as DomainSpec,
		);
		expect(xml).toContain(
			"<source pool='neo-nas' volume='archlinux.iso'>\n        <seclabel model='dac' relabel='no'/>\n      </source>",
		);
		const lib = buildDomainXml(
			GOLDEN_SPECS["linux-x86_64-kvm.xml"] as DomainSpec,
		);
		expect(lib).not.toContain("seclabel");
	});

	test("an empty CD drive has no source", () => {
		const xml = buildDomainXml(
			with_({ cdroms: [{ target: "sda", image: null }] }),
		);
		expect(parseDomainXml(xml).cdroms[0]).toMatchObject({
			image: null,
			path: null,
		});
	});

	test("an NVMe disk is refused: libvirt 11 has no emulated NVMe bus", () => {
		const disk = BASE_SPEC.disks[0];
		if (!disk) throw new Error("base spec has a disk");
		invalid(with_({ disks: [{ ...disk, target: "nvme0n1", bus: "nvme" }] }));
	});

	test("the clone template replaces the stock one", () => {
		const xml = buildDomainXml(
			GOLDEN_SPECS["clone-nvram-template.xml"] as DomainSpec,
		);
		expect(xml).toContain(
			"template='/var/lib/libvirt/qemu/nvram/dev-box_VARS.qcow2'",
		);
		expect(xml).toContain("dev-box-copy_VARS.qcow2</nvram>");
	});

	test("every output has the agent channel, the balloon stats and a socket VNC without autoport or websocket", () => {
		for (const spec of Object.values(GOLDEN_SPECS)) {
			const xml = buildDomainXml(spec);
			expect(xml).toContain(
				"<channel type='unix'>\n      <target type='virtio' name='org.qemu.guest_agent.0'/>",
			);
			expect(xml).toContain(
				"<memballoon model='virtio' freePageReporting='on'>\n      <stats period='2'/>",
			);
			expect(xml).toMatch(
				/<graphics type='vnc' keymap='[a-z-]+'>\n\s+<listen type='socket'\/>/,
			);
			expect(xml).not.toMatch(/autoport|websocket/);
			expect(xml).toContain("<input type='tablet' bus='usb'/>");
		}
	});

	test("the vdagent clipboard channel only when asked", () => {
		expect(buildDomainXml(BASE_SPEC)).toContain("qemu-vdagent");
		expect(buildDomainXml(with_({ clipboard: false }))).not.toContain(
			"qemu-vdagent",
		);
	});

	test("a hostile title is escaped and survives a parse unchanged", () => {
		const title = `<script>&"']]>`;
		const xml = buildDomainXml(with_({ title }));
		expect(xml).not.toContain("<script>");
		expect(xml).toContain("&lt;script&gt;&amp;&quot;&apos;]]&gt;");
		const parsed = new XMLParser({ parseTagValue: false }).parse(xml) as {
			domain: { title: string };
		};
		expect(parsed.domain.title).toBe(title);
		expect(parseDomainXml(xml).title).toBe(title);
	});

	test("the output is the same every time", () => {
		expect(buildDomainXml(BASE_SPEC)).toBe(buildDomainXml({ ...BASE_SPEC }));
	});
});

describe("buildDomainXml refuses", () => {
	test("windows11 on aarch64", () => {
		invalid(with_({ preset: "windows11", arch: "aarch64", accel: "tcg" }));
	});

	test("BIOS on aarch64", () => {
		invalid(
			with_({ arch: "aarch64", accel: "tcg", firmware: { kind: "bios" } }),
		);
	});

	test("Secure Boot on aarch64", () => {
		invalid(
			with_({
				arch: "aarch64",
				accel: "tcg",
				firmware: { kind: "uefi", secureBoot: true },
			}),
		);
	});

	test("Windows 11 without UEFI", () => {
		invalid(with_({ preset: "windows11", firmware: { kind: "bios" } }));
	});

	test.each([
		"Foreign VM",
		"a'b",
		"$(x)",
		"`x`",
		"UPPER",
		"ünï",
		"a_b",
		"a",
		"x".repeat(41),
		"-x",
		"../x",
		"a\nb",
		"12",
		"6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61",
	])("a name that is not a machine name: %j", (name) => {
		invalid(with_({ name }));
	});

	test.each([
		["a disk volume", { volume: "-x.qcow2" }],
		["a disk volume", { volume: "../x.qcow2" }],
		["a disk volume", { volume: "a b.qcow2" }],
		["a disk volume", { volume: "a'b.qcow2" }],
		["a disk target", { target: "-x" }],
		["a disk target", { target: "vda --shrink" }],
		["a disk target", { target: "../x" }],
		["a disk target of another bus", { target: "sda" }],
	] as const)("%s %j", (_what, over) => {
		const disk = BASE_SPEC.disks[0];
		if (!disk) throw new Error("base spec has a disk");
		invalid(with_({ disks: [{ ...disk, ...over }] }));
	});

	test.each([
		{ target: "-x", image: null },
		{ target: "sda --x", image: null },
		{ target: "sda", image: { pool: "neo-iso" as const, volume: "../x.iso" } },
		{ target: "sda", image: { pool: "neo-iso" as const, volume: "-x.iso" } },
		{ target: "sda", image: { pool: "neo-iso" as const, volume: "a'b.iso" } },
	])("the CD drive %j", (cd) => {
		invalid(with_({ cdroms: [cd] }));
	});

	test("two drives with one target", () => {
		invalid(
			with_({
				cdroms: [{ target: "vda", image: null }],
			}),
		);
		const disk = BASE_SPEC.disks[0];
		if (!disk) throw new Error("base spec has a disk");
		invalid(with_({ disks: [disk, { ...disk, volume: "other.qcow2" }] }));
	});

	test.each([
		{ mac: "01:00:5e:00:00:01" },
		{ mac: "52:54:00:12:34:5G" },
		{ mac: "x'/><evil/>" },
		{ source: { kind: "bridge" as const, bridge: "br0'/><x" } },
		{ source: { kind: "bridge" as const, bridge: "-x" } },
		{ source: { kind: "bridge" as const, bridge: "a".repeat(16) } },
	])("a network adapter with %j", (over) => {
		const nic = BASE_SPEC.nics[0];
		if (!nic) throw new Error("base spec has a nic");
		invalid(with_({ nics: [{ ...nic, ...over }] }));
	});

	test("the same MAC twice, no disk, no adapter", () => {
		const nic = BASE_SPEC.nics[0];
		if (!nic) throw new Error("base spec has a nic");
		invalid(with_({ nics: [nic, { ...nic }] }));
		invalid(with_({ disks: [] }));
		invalid(with_({ nics: [] }));
	});

	test("odd numbers and a repeated boot device", () => {
		invalid(with_({ vcpus: 0 }));
		invalid(with_({ vcpus: 2.5 }));
		invalid(with_({ memoryMiB: 4096, maxMemoryMiB: 2048 }));
		invalid(with_({ bootOrder: ["disk", "disk"] }));
		invalid(with_({ uuid: "not-a-uuid" }));
		invalid(with_({ createdAt: -1 }));
	});

	test("values that land in an attribute unchecked are enums: anything else is INVALID (M-14)", () => {
		invalid(with_({ arch: "x86_64' evil='1" as never }));
		invalid(with_({ accel: "kvm'/><x" as never }));
		const [disk] = BASE_SPEC.disks;
		const [nic] = BASE_SPEC.nics;
		if (!disk || !nic)
			throw new Error("the base spec has a disk and an adapter");
		invalid(with_({ disks: [{ ...disk, bus: "sata'/><x" as never }] }));
		invalid(with_({ disks: [{ ...disk, format: "qcow2'/><x" as never }] }));
		invalid(with_({ nics: [{ ...nic, model: "virtio'/><x" as never }] }));
	});

	test("a title with a control character, an unknown keymap, a hostile NVRAM template", () => {
		invalid(with_({ title: "a\u0001b" }));
		invalid(with_({ title: "a\nb" }));
		invalid(with_({ keymap: "de'/><x" as never }));
		invalid(with_({ video: "x" as never }));
		invalid(
			with_({
				firmware: { kind: "uefi", secureBoot: false, nvramTemplate: "../x" },
			}),
		);
		invalid(
			with_({
				firmware: { kind: "uefi", secureBoot: false, nvramTemplate: "/a/../b" },
			}),
		);
	});
});
