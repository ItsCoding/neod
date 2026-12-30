import { filesRestoreJob } from "../../backups/browse/files-restore.js";
import { dumpRestoreJob } from "../../backups/dumps/jobs.js";
import {
	folderBackupJob,
	folderRestoreJob,
} from "../../backups/folders/jobs.js";
import {
	icloudFolderJob,
	icloudSyncJob,
	icloudTestJob,
} from "../../backups/icloud/jobs.js";
import { neoBackupJob } from "../../backups/neo-self/backup.js";
import { neoRestoreJob } from "../../backups/neo-self/restore.js";
import {
	serverBackupJob,
	serverRestoreJob,
} from "../../backups/servers/jobs.js";
import { takeoutDuplicatesJob } from "../../backups/takeout/duplicate-jobs.js";
import {
	takeoutAuditJob,
	takeoutFolderJob,
	takeoutImportJob,
	takeoutSurveyJob,
} from "../../backups/takeout/jobs.js";
import {
	takeoutApplyJob,
	takeoutCloseJob,
	takeoutPlanJob,
	takeoutUndoJob,
} from "../../backups/takeout/repair-jobs.js";
import type { JobImpl } from "../service.js";
import { appArchiveJob } from "./app-archive.js";
import { autoUpdateRunJob } from "./autoupdate-run.js";
import { backupMaintainJob } from "./backup-maintain.js";
import { catalogFolderJob } from "./catalog-folder.js";
import { changelogRunJob } from "./changelog-run.js";
import { diskExportJob } from "./disk-export.js";
import { diskScanJob } from "./disk-scan.js";
import { geoipUpdateJob } from "./geoip-update.js";
import { imageBuildJob } from "./image-build.js";
import { imageFromDiskJob } from "./image-from-disk.js";
import { imagePullJob, imageUpdateJob } from "./image-pull.js";
import { isoDownloadJob } from "./iso-download.js";
import { isoUploadJob } from "./iso-upload.js";
import { machineCreateJob } from "./machine-create.js";
import { mediaScanJob } from "./media-scan.js";
import { mediaTidyJob } from "./media-tidy.js";
import { mediaTvVersionJob } from "./media-tv-version.js";
import { prebootRefreshJob } from "./preboot-refresh.js";
import { stackActionJob } from "./stack-action.js";
import { stackApplyJob } from "./stack-apply.js";
import { stackDeleteJob } from "./stack-delete.js";
import { stackDeployJob } from "./stack-deploy.js";
import { systemMoveEraseJob } from "./system-move-erase.js";
import { testSleep } from "./test-sleep.js";
import { vmAptUpgradeJob } from "./vm-apt-upgrade.js";
import { vmBackupJob } from "./vm-backup.js";
import { vmBackupFolderJob } from "./vm-backup-folder.js";
import { vmBackupPruneJob } from "./vm-backup-prune.js";
import { vmBackupVerifyJob } from "./vm-backup-verify.js";
import { vmExportRemoveJob } from "./vm-export-remove.js";
import { vmRestoreJob } from "./vm-restore.js";
import { volumeBackupJob } from "./volume-backup.js";
import { volumeRestoreJob } from "./volume-restore.js";
import { vulnDbUpdateJob } from "./vuln-db-update.js";
import { vulnImageCheckJob } from "./vuln-image-check.js";
import { vulnScanJob } from "./vuln-scan.js";

/** Every job kind of the product; each job task appends its impl. */
export const JOB_KINDS: JobImpl<unknown>[] = [
	appArchiveJob as JobImpl<unknown>,
	autoUpdateRunJob as JobImpl<unknown>,
	backupMaintainJob as JobImpl<unknown>,
	changelogRunJob as JobImpl<unknown>,
	diskExportJob as JobImpl<unknown>,
	imageFromDiskJob as JobImpl<unknown>,
	diskScanJob as JobImpl<unknown>,
	dumpRestoreJob as JobImpl<unknown>,
	folderBackupJob as JobImpl<unknown>,
	folderRestoreJob as JobImpl<unknown>,
	filesRestoreJob as JobImpl<unknown>,
	neoBackupJob as JobImpl<unknown>,
	neoRestoreJob as JobImpl<unknown>,
	serverBackupJob as JobImpl<unknown>,
	serverRestoreJob as JobImpl<unknown>,
	geoipUpdateJob as JobImpl<unknown>,
	icloudFolderJob as JobImpl<unknown>,
	icloudSyncJob as JobImpl<unknown>,
	icloudTestJob as JobImpl<unknown>,
	takeoutAuditJob as JobImpl<unknown>,
	takeoutApplyJob as JobImpl<unknown>,
	takeoutCloseJob as JobImpl<unknown>,
	takeoutDuplicatesJob as JobImpl<unknown>,
	takeoutPlanJob as JobImpl<unknown>,
	takeoutUndoJob as JobImpl<unknown>,
	takeoutFolderJob as JobImpl<unknown>,
	takeoutImportJob as JobImpl<unknown>,
	takeoutSurveyJob as JobImpl<unknown>,
	imageBuildJob as JobImpl<unknown>,
	imagePullJob as JobImpl<unknown>,
	imageUpdateJob as JobImpl<unknown>,
	isoDownloadJob as JobImpl<unknown>,
	isoUploadJob as JobImpl<unknown>,
	machineCreateJob as JobImpl<unknown>,
	mediaScanJob as JobImpl<unknown>,
	mediaTidyJob as JobImpl<unknown>,
	mediaTvVersionJob as JobImpl<unknown>,
	prebootRefreshJob as JobImpl<unknown>,
	systemMoveEraseJob as JobImpl<unknown>,
	stackActionJob as JobImpl<unknown>,
	stackApplyJob as JobImpl<unknown>,
	stackDeleteJob as JobImpl<unknown>,
	stackDeployJob as JobImpl<unknown>,
	vmAptUpgradeJob as JobImpl<unknown>,
	vulnDbUpdateJob as JobImpl<unknown>,
	vulnImageCheckJob as JobImpl<unknown>,
	vulnScanJob as JobImpl<unknown>,
	vmBackupJob as JobImpl<unknown>,
	vmBackupFolderJob as JobImpl<unknown>,
	catalogFolderJob as JobImpl<unknown>,
	vmBackupPruneJob as JobImpl<unknown>,
	vmBackupVerifyJob as JobImpl<unknown>,
	vmExportRemoveJob as JobImpl<unknown>,
	vmRestoreJob as JobImpl<unknown>,
	volumeBackupJob as JobImpl<unknown>,
	volumeRestoreJob as JobImpl<unknown>,
];

/** `JOB_KINDS`, plus the `test.sleep` kind when `NEO_TEST_JOBS=1`. */
export function enabledJobKinds(
	env: Record<string, string | undefined> = process.env,
): JobImpl<unknown>[] {
	return env.NEO_TEST_JOBS === "1"
		? [...JOB_KINDS, testSleep as JobImpl<unknown>]
		: [...JOB_KINDS];
}
