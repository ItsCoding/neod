import type { RemoteServerDriver } from "@neo/host";
import type { Db } from "../../db/open.js";
import type { JobService } from "../../jobs/service.js";
import type { SecretStore } from "../../secrets/store.js";
import type { DockerBackupService } from "../docker/service.js";
import type { ItemsService } from "../items/service.js";
import { createServerItemDriver } from "./driver.js";
import { BackupKeys } from "./keys.js";
import { folderBytes, mirrorRoot } from "./mirror.js";
import { ScanScheduler } from "./scan.js";
import { ServersService } from "./service.js";
import { ServerStore } from "./store.js";

export interface BackupServersWiring {
	db: Db;
	secrets: SecretStore;
	clock: () => number;
	zone: () => string;
	jobs: JobService;
	/** The server's side of ssh and rsync (the host's `remote` driver); a host without one cannot back up other servers. */
	remote: RemoteServerDriver | undefined;
	/** The one repository (the Docker backups' service owns it); without it other servers cannot be backed up. */
	dockerBackups: DockerBackupService | undefined;
	restoredRoot: string;
	/** Where the mirrors are (default `NEO_MIRROR_DIR`, else `/var/lib/neo/backups/mirror`). */
	mirrorRoot?: string;
	onError?: (what: string, error: unknown) => void;
}

/** How long a look for rsync on this host is trusted (the installer may add it while neo runs). */
const RSYNC_RECHECK_MS = 5 * 60_000;
/** How long the size of the mirror (a walk of the folder) is trusted. */
const MIRROR_SIZE_MS = 5 * 60_000;

/**
 * Registers the two kinds of items of other servers on the items layer and returns the service the Add a server sheet talks to.
 * `undefined` on a host that has no remote driver or no repository: there is nothing to attach to.
 */
export function wireBackupServers(
	items: ItemsService,
	w: BackupServersWiring,
): ServersService | undefined {
	const remote = w.remote;
	if (!remote) return undefined;
	const keys = new BackupKeys(w.secrets);
	const servers = new ServerStore(w.db);
	let present: boolean | null = null;
	let checkedAt = 0;
	let probing: Promise<boolean> | undefined;
	const localRsync = (): Promise<boolean> => {
		if (present !== null && w.clock() - checkedAt < RSYNC_RECHECK_MS)
			return Promise.resolve(present);
		probing ??= remote
			.localRsync()
			.catch(() => false)
			.then((ok) => {
				present = ok;
				checkedAt = w.clock();
				return ok;
			})
			.finally(() => {
				probing = undefined;
			});
		return probing;
	};
	void localRsync();
	const service = new ServersService({
		db: w.db,
		keys,
		servers,
		items: items.store,
		remote,
		clock: w.clock,
		localRsync,
		runItem: (id) => items.runNow(id),
		busy: (itemId) =>
			items.ledger.list({ itemId, results: ["running"], limit: 1 }).length > 0,
		ranSince: (itemId, at) => {
			// runs of one item do not overlap, so the newest one says it
			const [run] = items.ledger.list({ itemId, limit: 1 });
			return (
				run !== undefined &&
				(run.startedAt >= at || (run.finishedAt ?? 0) >= at)
			);
		},
	});
	service.scans = new ScanScheduler({
		servers: () => servers.list(),
		scan: (id) => service.rescan(id),
		busy: (id) => service.busyServer(id),
		clock: w.clock,
		zone: w.zone,
		...(w.onError ? { onError: w.onError } : {}),
	});
	if (w.dockerBackups) {
		const common = {
			db: w.db,
			clock: w.clock,
			zone: w.zone,
			jobs: w.jobs,
			store: items.store,
			ledger: items.ledger,
			restic: w.dockerBackups,
			servers: service,
			groupDefaults: () => items.defaults.get("folders-servers"),
			restoredRoot: w.restoredRoot,
			mirrorRoot: w.mirrorRoot ?? mirrorRoot(),
			localRsync,
			rsyncMissing: () => present === false,
		};
		let size: { at: number; bytes: number | null } | undefined;
		items.mirrorBytes = async () => {
			if (size && w.clock() - size.at < MIRROR_SIZE_MS) return size.bytes;
			size = { at: w.clock(), bytes: await folderBytes(common.mirrorRoot) };
			return size.bytes;
		};
		items.registerKind(createServerItemDriver("server-folders", common));
		items.registerKind(createServerItemDriver("server-project", common));
		items.registerKind(createServerItemDriver("server-container", common));
	}
	return service;
}
