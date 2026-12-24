import { describe, expect, test } from "vitest";
import { firmwareElsewhere } from "./firmware-place.js";

// Where a definition puts the UEFI variables and the TPM state, against the two places neod's root helper reads and copies.

const UUID = "11111111-2222-4333-8444-555555555555";
const NV = "/var/lib/libvirt/qemu/nvram";
const LOADER =
	"<loader readonly='yes' type='pflash' format='raw'>/usr/share/OVMF/OVMF_CODE_4M.fd</loader>";
const STANDARD = `${LOADER}<nvram template='/usr/share/OVMF/OVMF_VARS_4M.qcow2' format='qcow2'>${NV}/web_VARS.qcow2</nvram>`;
const TPM =
	"<tpm model='tpm-crb'><backend type='emulator' version='2.0'/></tpm>";
const domain = (os: string, tpm = "", osAttrs = "") =>
	`<domain type='kvm'><name>web</name><uuid>${UUID}</uuid><os${osAttrs}><type arch='x86_64' machine='q35'>hvm</type>${os}</os><devices>${tpm}</devices></domain>`;
const nvram = (path: string) => `${LOADER}<nvram>${path}</nvram>`;
const tpmWith = (backend: string) => `<tpm model='tpm-crb'>${backend}</tpm>`;
const said = (xml: string, names = ["web"]) =>
	firmwareElsewhere(xml, names).map((f) => `${f.kind}: ${f.text}`);

describe("what the helper reaches", () => {
	test.each([
		["what neod makes, with a TPM", domain(STANDARD, TPM)],
		["a BIOS machine", domain("")],
		[
			"a BIOS machine with its ROM named",
			domain("<loader type='rom'>/usr/share/seabios/bios.bin</loader>"),
		],
		[
			"UEFI that keeps no variables",
			domain(
				"<loader readonly='yes' type='pflash' stateless='yes'>/usr/share/OVMF/OVMF.fd</loader>",
			),
		],
		[
			"the file as a source element",
			domain(
				`${LOADER}<nvram type='file'><source file='${NV}/web_VARS.qcow2'/></nvram>`,
			),
		],
		[
			"the TPM folder said in full",
			domain(
				STANDARD,
				tpmWith(
					`<backend type='emulator' version='2.0'><source type='dir' path='/var/lib/libvirt/swtpm/${UUID}/tpm2'/></backend>`,
				),
			),
		],
	])("%s", (_what, xml) => {
		expect(said(xml)).toEqual([]);
	});

	test("the file of any of the names that are asked with", () => {
		const xml = domain(nvram(`${NV}/old_VARS.qcow2`));
		expect(said(xml)).toHaveLength(1);
		expect(said(xml, ["old", "web"])).toEqual([]);
	});
});

describe("what it does not reach", () => {
	test.each([
		["raw variables", nvram(`${NV}/web_VARS.fd`), `in ${NV}/web_VARS.fd`],
		[
			"the file of an older name",
			nvram(`${NV}/old_VARS.qcow2`),
			`in ${NV}/old_VARS.qcow2`,
		],
		["a file anywhere", nvram("/srv/web.fd"), "in /srv/web.fd"],
		[
			"a path that only looks right",
			nvram(`${NV}/../web_VARS.qcow2`),
			"in /var/lib/libvirt/qemu/nvram/../web_VARS.qcow2",
		],
		[
			"a second file",
			`${STANDARD}<nvram>${NV}/other_VARS.fd</nvram>`,
			`in ${NV}/other_VARS.fd`,
		],
		["no file named", LOADER, "does not say which file"],
		[
			"variables on the network",
			`${LOADER}<nvram type='network'><source protocol='nbd' name='x'/></nvram>`,
			"not in a file of the box",
		],
	])("%s", (_what, os, text) => {
		expect(said(domain(os))).toEqual([
			expect.stringMatching(new RegExp(`^nvram: .*${text}`)),
		]);
	});

	test("firmware that libvirt chooses, before it wrote the file down", () => {
		expect(said(domain("", "", " firmware='efi'"))).toEqual([
			"nvram: its definition does not say which file holds its UEFI variables",
		]);
	});

	test.each([
		[
			"the TPM folder of another UUID",
			"<backend type='emulator' version='2.0'><source type='dir' path='/var/lib/libvirt/swtpm/99999999-2222-4333-8444-555555555555/tpm2'/></backend>",
			"its TPM state is in /var/lib/libvirt/swtpm/99999999-2222-4333-8444-555555555555/tpm2",
		],
		[
			"a TPM 1.2",
			"<backend type='emulator' version='1.2'/>",
			"its TPM has version 1.2",
		],
		[
			"a TPM whose version is not said",
			"<backend type='emulator'/>",
			"its definition does not say which version its TPM has",
		],
		[
			"the TPM of the box",
			"<backend type='passthrough'><device path='/dev/tpm0'/></backend>",
			"its TPM is not an emulated one",
		],
	])("%s", (_what, backend, text) => {
		expect(said(domain(STANDARD, tpmWith(backend)))).toEqual([`tpm: ${text}`]);
	});
});
