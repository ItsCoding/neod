import type { DockerBackupService } from "../docker/service.js";

/**
 * What the items layer asks of the one restic repository (the Docker backups' service owns it): whether it is set up, where it is,
 * running restic on it from the server, and its facts. A host without Docker backups has no port.
 */
export type ResticPort = Pick<
	DockerBackupService,
	| "configured"
	| "repoReady"
	| "resticSetup"
	| "shareMount"
	| "snapshotsWithTag"
	| "forgetOfItem"
	| "verify"
	| "facts"
	| "defaultsGroup"
	| "assertCopyRoom"
>;
