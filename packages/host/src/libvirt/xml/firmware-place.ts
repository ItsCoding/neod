import { posix } from "node:path";
import { type El, parseXml } from "./edit.js";
import { NVRAM_DIR, SWTPM_DIR } from "./firmware.js";

// neod's root helper reads, writes and copies the UEFI variables and the TPM state of a machine in exactly two places:
// `<NVRAM_DIR>/<name>_VARS.qcow2` and `<SWTPM_DIR>/<uuid>/tpm2/`. libvirt goes by the definition instead, which may name any file: raw
// variables (`<name>_VARS.fd`, what virt-install and virt-manager make), the file of an older name (a rename with virsh keeps it), a
// TPM folder of its own. What is elsewhere the helper neither moves nor copies aside, while `undefine --nvram --tpm` deletes it. So
// whoever moves such a machine, or has libvirt delete one with its files, asks here first.

/** State that is not where the helper looks; `text` says where it is, as a part of a sentence about the machine. */
export interface FirmwareElsewhere {
	kind: "nvram" | "tpm";
	text: string;
}

const kids = (el: El, name: string): El[] =>
	el.children.filter((c): c is El => typeof c !== "string" && c.name === name);
const textOf = (el: El): string =>
	el.children
		.filter((c) => typeof c === "string")
		.join("")
		.trim();

function nvramElsewhere(os: El, own: ReadonlySet<string>): string[] {
	const files = kids(os, "nvram");
	if (files.length === 0) {
		// a loader in a ROM and a stateless one have no variables at all
		const loaders = kids(os, "loader");
		const keeps =
			!loaders.some((l) => l.attrs.stateless === "yes") &&
			(os.attrs.firmware === "efi" ||
				loaders.some((l) => l.attrs.type === "pflash"));
		return keeps
			? ["its definition does not say which file holds its UEFI variables"]
			: [];
	}
	return files.flatMap((nvram) => {
		// `<nvram>path</nvram>`, or `<nvram type='file'><source file='path'/></nvram>`
		const path = textOf(nvram) || kids(nvram, "source")[0]?.attrs.file || "";
		if (!path)
			return [
				(nvram.attrs.type ?? "file") === "file"
					? "its definition does not say which file holds its UEFI variables"
					: "its UEFI variables are not in a file of the box",
			];
		return own.has(posix.normalize(path))
			? []
			: [`its UEFI variables are in ${path}`];
	});
}

function tpmElsewhere(tpm: El, folder: string): string[] {
	const backend = kids(tpm, "backend")[0];
	if (backend?.attrs.type !== "emulator")
		return ["its TPM is not an emulated one"];
	// (TPM 1.2 keeps its state in another folder, `tpm1.2`)
	if (backend.attrs.version !== "2.0")
		return [
			backend.attrs.version
				? `its TPM has version ${backend.attrs.version}`
				: "its definition does not say which version its TPM has",
		];
	return kids(backend, "source").flatMap((source) =>
		posix.normalize(source.attrs.path ?? "") === folder
			? []
			: [`its TPM state is in ${source.attrs.path ?? "another place"}`],
	);
}

/**
 * The UEFI variables and TPM state this definition names that the helper does not reach (empty: it reaches all of them). `names`: the
 * names the helper is asked with; the UEFI file may be the one of any of them.
 */
export function firmwareElsewhere(
	xml: string,
	names: readonly string[],
): FirmwareElsewhere[] {
	const root = parseXml(xml);
	const uuid = textOf(
		kids(root, "uuid")[0] ?? { name: "", attrs: {}, children: [] },
	);
	const own = new Set(names.map((n) => `${NVRAM_DIR}/${n}_VARS.qcow2`));
	const folder = `${SWTPM_DIR}/${uuid.toLowerCase()}/tpm2`;
	return [
		...kids(root, "os")
			.flatMap((os) => nvramElsewhere(os, own))
			.map((text) => ({ kind: "nvram" as const, text })),
		...kids(root, "devices")
			.flatMap((devices) => kids(devices, "tpm"))
			.flatMap((tpm) => tpmElsewhere(tpm, folder))
			.map((text) => ({ kind: "tpm" as const, text })),
	];
}
