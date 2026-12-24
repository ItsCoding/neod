import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { type ParsedDomain, parseDomainXml } from "./parse.js";
import { snapshotSupport } from "./snapshot-support.js";
import { editDomain } from "./xml/edit.js";

const fixture = (name: string) =>
	parseDomainXml(
		readFileSync(
			new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
			"utf8",
		),
	);

const linux = fixture("dumpxml-linux-uefi.xml"); // qcow2 disk, qcow2 NVRAM, no TPM
const win = fixture("dumpxml-win11-tpm.xml"); // TPM
const bios = fixture("dumpxml-foreign-bios.xml");
const off = { tpmLiveSnapshots: false };
const on = { tpmLiveSnapshots: true };

const withDisks = (d: ParsedDomain, format: string): ParsedDomain => ({
	...d,
	disks: d.disks.map((x) => (x.readonly ? x : { ...x, format })),
});

describe("snapshotSupport while auto-update's safety overlay is in place", () => {
	test("no snapshot of the owner is possible: a merge of the overlay would lose it", () => {
		const onOverlay: ParsedDomain = {
			...linux,
			disks: linux.disks.map((d) =>
				d.readonly
					? d
					: { ...d, volume: "fx-linux-disk0.neo-au-0f1e2d3c-4b5a.qcow2" },
			),
		};
		for (const state of ["running", "stopped"] as const) {
			const support = snapshotSupport(onOverlay, state, off, []);
			expect(support.strategy).toBe("none");
			expect(support.offline.allowed).toBe(false);
			expect(support.live.allowed).toBe(false);
			expect(support.live.reason).toContain("safety snapshot");
		}
	});

	test("on the working layer of a backup no snapshot is allowed, running or stopped", () => {
		const onLayer = {
			...linux,
			disks: linux.disks.map((d) =>
				d.readonly
					? d
					: { ...d, volume: "fx-linux-disk0.neo-bk-abc123def456.qcow2" },
			),
		};
		for (const state of ["running", "stopped"] as const) {
			const support = snapshotSupport(onLayer, state, off, []);
			expect(support.strategy).toBe("none");
			expect(support.live.reason).toContain("backup");
		}
	});
});

describe("snapshotSupport", () => {
	test("qcow2 disks and qcow2 NVRAM: live allowed, and it carries the memory", () => {
		expect(linux.nvramFormat).toBe("qcow2");
		expect(snapshotSupport(linux, "running", off, [])).toEqual({
			strategy: "internal",
			offline: { allowed: true, reason: null },
			live: { allowed: true, reason: null, includesMemory: true },
			warnings: [],
		});
	});

	test("raw NVRAM: live refused with the raw reason, offline allowed", () => {
		const raw = { ...linux, nvramFormat: "raw" as const };
		const support = snapshotSupport(raw, "running", off, []);
		expect(support.strategy).toBe("internal");
		expect(support.offline.allowed).toBe(true);
		expect(support.live).toEqual({
			allowed: false,
			reason:
				"This machine's UEFI variables are stored raw; live snapshots are not possible",
			includesMemory: true,
		});
	});

	test("UEFI whose NVRAM format is unknown cannot be snapshotted live either (M-13)", () => {
		const unknown = { ...linux, nvramFormat: null };
		const support = snapshotSupport(unknown, "running", off, []);
		expect(support.live.allowed).toBe(false);
		expect(support.offline.allowed).toBe(true);
	});

	test("a raw disk outside the machine pool: no snapshots at all", () => {
		const outside: ParsedDomain = {
			...linux,
			disks: linux.disks.map((x) =>
				x.readonly
					? x
					: {
							...x,
							format: "raw",
							pool: null,
							volume: null,
							path: "/mnt/x.img",
						},
			),
		};
		expect(snapshotSupport(outside, "stopped", off, [])).toMatchObject({
			strategy: "none",
			offline: { allowed: false, reason: "Snapshots need qcow2 disks" },
			live: { allowed: false, reason: "Snapshots need qcow2 disks" },
		});
	});

	test("raw disks in the machine pool: external, offline and live allowed, the owner may leave the memory out", () => {
		const raw = withDisks(linux, "raw");
		for (const state of ["stopped", "running"] as const)
			expect(snapshotSupport(raw, state, off, [])).toEqual({
				strategy: "external",
				offline: { allowed: true, reason: null },
				live: {
					allowed: true,
					reason: null,
					includesMemory: true,
					memoryOptional: true,
				},
				warnings: [
					"External snapshots do not include the UEFI variables or the TPM state.",
				],
			});
	});

	test("raw NVRAM does not matter for external snapshots", () => {
		const raw = { ...withDisks(linux, "raw"), nvramFormat: "raw" as const };
		expect(snapshotSupport(raw, "running", off, []).live.allowed).toBe(true);
	});

	test("the snapshots a machine has decide: external stays external, internal stays internal, a mix is refused", () => {
		const external = [{ kind: "external" as const }];
		const internal = [{ kind: "internal" as const }];
		expect(snapshotSupport(linux, "stopped", off, external).strategy).toBe(
			"external",
		);
		expect(
			snapshotSupport(withDisks(linux, "raw"), "stopped", off, internal)
				.strategy,
		).toBe("none");
		expect(snapshotSupport(linux, "stopped", off, internal).strategy).toBe(
			"internal",
		);
		const mixed = snapshotSupport(linux, "stopped", off, [
			...internal,
			...external,
		]);
		expect(mixed.strategy).toBe("none");
		expect(mixed.offline.reason).toContain("internal and external");
	});

	test("external with a TPM: live refused with the shut-down reason unless switched on; the BitLocker warning stays", () => {
		const raw = withDisks(win, "raw");
		const refused = snapshotSupport(raw, "running", off, []);
		expect(refused.strategy).toBe("external");
		expect(refused.live.allowed).toBe(false);
		expect(refused.live.reason).toContain("Shut down");
		expect(refused.offline.allowed).toBe(true);
		expect(refused.warnings).toContain(
			"After rolling back, Windows may ask for the BitLocker recovery key.",
		);
		expect(snapshotSupport(raw, "running", on, []).live).toMatchObject({
			allowed: true,
			memoryOptional: true,
		});
	});

	test("external with a clipboard channel: a running machine is snapshotted disk-only, the memory cannot be saved", () => {
		const domain = { ...withDisks(linux, "raw"), vdagent: true };
		const support = snapshotSupport(domain, "running", off, []);
		expect(support.live).toEqual({
			allowed: true,
			reason: null,
			includesMemory: false,
		});
		expect(support.warnings.join(" ")).toContain("clipboard channel");
	});

	test("a read-only raw disk does not matter", () => {
		const cd = { ...linux.disks[0], readonly: true, format: "raw" };
		const d = { ...linux, disks: [...linux.disks, cd] } as ParsedDomain;
		expect(snapshotSupport(d, "running", off, []).strategy).toBe("internal");
	});

	test("a TPM machine while running: refused with the shut-down reason and the BitLocker warning", () => {
		const support = snapshotSupport(
			withDisks(win, "qcow2"),
			"running",
			off,
			[],
		);
		expect(support.strategy).toBe("internal");
		expect(support.offline.allowed).toBe(true);
		expect(support.live.allowed).toBe(false);
		expect(support.live.reason).toBe(
			`Machines with a TPM are snapshotted while shut down (the TPM state in live snapshots is not verified yet). Shut down ${win.name} to take a snapshot.`,
		);
		expect(support.warnings).toEqual([
			"After rolling back, Windows may ask for the BitLocker recovery key.",
		]);
	});

	test("a TPM machine with live TPM snapshots switched on: allowed, warning stays", () => {
		const support = snapshotSupport(withDisks(win, "qcow2"), "running", on, []);
		expect(support.live).toEqual({
			allowed: true,
			reason: null,
			includesMemory: true,
		});
		expect(support.warnings).toHaveLength(1);
	});

	test("BIOS with qcow2 disks: live allowed", () => {
		expect(bios.firmware).toBe("bios");
		const support = snapshotSupport(
			withDisks(bios, "qcow2"),
			"running",
			off,
			[],
		);
		expect(support.strategy).toBe("internal");
		expect(support.live.allowed).toBe(true);
	});

	test("a clipboard channel (qemu-vdagent) refuses live snapshots with its own reason; offline stays allowed", () => {
		const channel = [
			"    <channel type='qemu-vdagent'>",
			"      <source>",
			"        <clipboard copypaste='yes'/>",
			"      </source>",
			"      <target type='virtio' name='com.redhat.spice.0'/>",
			"    </channel>",
		].join("\n");
		const xml = readFileSync(
			new URL(
				"../../test/fixtures/libvirt/dumpxml-linux-uefi.xml",
				import.meta.url,
			),
			"utf8",
		).replace("    <graphics", `${channel}\n    <graphics`);
		const domain = parseDomainXml(xml);
		expect(domain.vdagent).toBe(true);
		expect(linux.vdagent).toBe(false);
		const support = snapshotSupport(domain, "running", off, []);
		expect(support.strategy).toBe("internal");
		expect(support.offline).toEqual({ allowed: true, reason: null });
		expect(support.live.allowed).toBe(false);
		expect(support.live.reason).toContain("clipboard channel");
		expect(support.live.reason).toContain(`Shut down ${domain.name}`);
	});

	test("the answer does not depend on the current state", () => {
		expect(snapshotSupport(linux, "stopped", off, [])).toEqual(
			snapshotSupport(linux, "running", off, []),
		);
	});
});

describe("snapshotSupport and the clipboard switch (judged on the live XML)", () => {
	const xmlOf = (name: string) =>
		readFileSync(
			new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
			"utf8",
		);
	const channelOn = (xml: string) =>
		editDomain(xml, (doc) => doc.setClipboard(true));

	test("a machine whose live xml has no vdagent allows memory snapshots, even when the saved definition has it", () => {
		const saved = parseDomainXml(channelOn(xmlOf("dumpxml-linux-uefi.xml")));
		expect(saved.vdagent).toBe(true);
		// the running machine still started without the channel: its live XML decides
		const internal = snapshotSupport(linux, "running", off, []);
		expect(internal.live).toEqual({
			allowed: true,
			reason: null,
			includesMemory: true,
		});
		const external = snapshotSupport(
			withDisks(linux, "raw"),
			"running",
			off,
			[],
		);
		expect(external.live).toMatchObject({
			allowed: true,
			includesMemory: true,
			memoryOptional: true,
		});
	});

	test("a running machine that still has the channel in its live XML refuses, and the reason says how to lift it", () => {
		const live = parseDomainXml(channelOn(xmlOf("dumpxml-linux-uefi.xml")));
		const support = snapshotSupport(live, "running", off, []);
		expect(support.live.allowed).toBe(false);
		expect(support.live.reason).toContain("Share clipboard with the console");
		expect(support.live.reason).toContain("restart");
		const external = snapshotSupport(
			{ ...live, disks: withDisks(live, "raw").disks },
			"running",
			off,
			[],
		);
		expect(external.warnings.join(" ")).toContain(
			"Share clipboard with the console",
		);
	});
});
