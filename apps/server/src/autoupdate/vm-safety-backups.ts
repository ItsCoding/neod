import { randomUUID } from "node:crypto";
import type { BackupService } from "../backups/engine.js";
import { startRestore } from "../backups/restore.js";
import type { VmSafetyDeps } from "./vm-safety.js";

/** What the safety copy of a machine asks of the VM backups, on a host that has them. */
export function safetyBackups(backups: BackupService): VmSafetyDeps["backups"] {
	return {
		hasTarget: (m) => backups.store.settings(m.id).schedule?.target != null,
		// not `run`: the copy before an update stays 30 days, outside the schedule's rule
		runBeforeUpdate: (input) => backups.runBeforeUpdate(input),
		restoreOver: async (backupId, name) => {
			const started = await startRestore(backups, {
				backupId,
				mode: "overwrite",
				confirmName: name,
				firmware: "restore",
				safetySnapshot: false,
				opId: randomUUID(),
			});
			return { jobId: started.jobId };
		},
	};
}
