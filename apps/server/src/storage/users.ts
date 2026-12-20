import type { MountName } from "@neo/shared";
import type { InUseCheck, StorageService } from "./service.js";

/** The slice of the job service that the checks below read. */
export interface ActiveJobs {
	activeParams(kind: "disk.export"): { id: string; params: unknown }[];
}

/**
 * A share is in use while a disk export is writing into a folder on it. (More users register the same way: the NAS ISO
 * folder in 2c.8, a running or soon-due backup in 4.3a.)
 */
export function diskExportUser(
	jobs: ActiveJobs,
	storage: Pick<StorageService, "pathOf">,
): InUseCheck {
	return async (share: MountName) => {
		const at = storage.pathOf(share, "");
		const writing = jobs.activeParams("disk.export").some((job) => {
			const dir = (job.params as { nasDir?: string | null } | null)?.nasDir;
			return (
				typeof dir === "string" && (dir === at || dir.startsWith(`${at}/`))
			);
		});
		return writing ? ["a disk export is writing to it"] : [];
	};
}
