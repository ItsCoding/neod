import type { HelperClient } from "@neo/host";

// The UEFI and TPM files neod does not delete (second box, settle fix round 2): the helper copies what a step removes or replaces into
// its own folder on that box, and this is what the callers need of it.

/** For the log of a job or of the panel: older files were set aside, and where. `docs/second-box.md` says how to put one back. */
export const keptText = (name: string, box: string, path: string): string =>
	`Older UEFI or TPM files of ${name} were not deleted: they are kept on ${box} in ${path}`;

/**
 * Before libvirt deletes a machine with its files for neod (`undefine --nvram --tpm`), never for the owner's own "delete this
 * machine": the helper of that box copies every one of them aside. Throws when it cannot, and then nothing may be deleted. `names`:
 * every name its UEFI file can have (a machine renamed outside the panel keeps the file of its old name). Returns where they are.
 */
export async function keepFirmware(
	helper: Pick<HelperClient, "call">,
	uuid: string,
	names: readonly string[],
): Promise<string | null> {
	let kept: string | null = null;
	for (const name of new Set(names)) {
		const done = await helper.call("vm.firmware.write", {
			name,
			uuid,
			step: "keep",
		});
		kept = done.kept ?? kept;
	}
	return kept;
}
