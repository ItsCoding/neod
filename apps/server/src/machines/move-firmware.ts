import {
	auditAgentDomain,
	editDomain,
	type FirmwareElsewhere,
	firmwareElsewhere,
	NVRAM_DIR,
	parseDomainXml,
} from "@neo/host";
import { slotOfPool, vmPoolDir } from "@neo/shared";

// A machine whose UEFI variables or TPM state are not where neod's helper looks (raw variables, the file of an older name, a TPM folder
// of its own). The helper would read nothing there: the move would leave the state behind without a word, and a later delete by libvirt,
// which goes by the definition, would take the file with no copy kept. So such a machine is not moved, and the copy of one that was
// moved before this rule is taken out of libvirt with its files left where they are (`goBack` and `undoMove` in move-ops).

const DOC = 'docs/second-box.md, "A machine whose UEFI file has another name"';

export const saidElsewhere = (found: readonly FirmwareElsewhere[]): string =>
	[...new Set(found.map((f) => f.text))].join(" and ");

/** Why a machine cannot be moved because of its UEFI or TPM settings, and what the owner can do. */
export interface NotMoved {
	text: string;
	fix: string;
}

/** Null when the helper reaches all of the UEFI variables and TPM state the definition names. */
export function firmwareNotMoved(xml: string, name: string): NotMoved | null {
	const found = firmwareElsewhere(xml, [name]);
	if (found.length === 0) return null;
	const fixes = [
		...(found.some((f) => f.kind === "nvram")
			? [
					`Give the machine its UEFI variables as ${NVRAM_DIR}/${name}_VARS.qcow2 (${DOC})`,
				]
			: []),
		...(found.some((f) => f.kind === "tpm")
			? [
					"neod moves only an emulated TPM 2.0 in libvirt's own folder: remove the TPM from the machine if the guest does not need it (keep the recovery key of encrypted disks)",
				]
			: []),
	];
	return {
		text: `neod cannot move the UEFI and TPM state of this machine: ${saidElsewhere(found)}`,
		fix: `${fixes.join(". ")}, and try again`,
	};
}

/** The pool the disks of a moved machine lie in on the box it goes to, whatever place they had here. */
export const MOVED_TO = "neo-vms";

/**
 * The definition as the other box gets it: its disks in the machine storage there, nothing in the CD drives, and the stock template for the UEFI variables. The variables
 * themselves move, so the template is not used; one of this box (a cloned machine names the file of the one it came from) the other box
 * does not have, and refuses.
 */
export const definitionToSend = (xml: string): string =>
	editDomain(xml, (doc) => {
		doc.ejectCdroms();
		// another box has the machine storage of its system disk only
		for (const disk of parseDomainXml(xml).disks)
			if (disk.volume && slotOfPool(disk.pool))
				doc.setDiskFile(disk.target, `${vmPoolDir(MOVED_TO)}/${disk.volume}`);
		doc.useStandardNvramTemplate();
	});

/**
 * The box looks at every definition before it defines it (`auditAgentDomain`). What it would refuse of the loader, the UEFI variables or
 * the TPM is found here, before the machine is shut down and copied, not at the last step.
 */
export function firmwareRefused(
	xml: string,
	bridges: readonly string[],
	box: string,
): NotMoved | null {
	const problems = auditAgentDomain(definitionToSend(xml), bridges).filter(
		(problem) => /^domain\/os\b|\/tpm\b|NVRAM|loader/.test(problem),
	);
	if (problems.length === 0) return null;
	return {
		text: `${box} does not accept the UEFI or TPM settings of the machine (${problems.slice(0, 2).join("; ")})`,
		fix: `Give the machine the settings neod uses (${DOC}), and try again`,
	};
}
