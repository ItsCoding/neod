import type {
	BackupItemView,
	RemoteProjectView,
	ServerDisk,
	ServerRights,
	ServerTestResult,
	ServerView,
} from "@neo/shared";
import type { StatusKind } from "@/components/ui/status-dot";
import { formatBytes, formatClock } from "@/lib/format";
import { stateDot } from "../shell/model";

// The words and the small decisions of the server sheets, apart from the screens. No React here.

/** The sentence the sheets use when this host cannot run server backups at all. */
export const RSYNC_MISSING_HERE =
	"rsync is missing on this host, or it is older than 3.4.0 (neod needs that version or a newer one: it has the security fixes). neod copies a server's files with rsync, so server backups cannot run until a current rsync is installed (apt-get install rsync).";

/** What the vault being off means for the key, and the one command that turns it on. */
export const VAULT_OFF =
	"The key vault of this host is off, so neod cannot make the SSH key it logs in to servers with. Run this on the host, then open this sheet again:";
export const VAULT_COMMAND = "sudo neo secrets init";

/** What a connection test found, as lines for the owner (what the server is, and what neo may do there). */
export function rightsWords(
	rights: ServerRights | null,
	system: string | null,
): string[] {
	const out: string[] = [];
	if (system) out.push(system);
	if (!rights) return out;
	out.push(
		rights.root
			? "Logged in as root"
			: rights.sudo
				? "Passwordless sudo works"
				: "No root and no passwordless sudo",
	);
	out.push(
		rights.docker
			? rights.dockerSudo
				? "Docker answers through sudo"
				: "Docker answers"
			: "Docker does not answer for this user",
	);
	out.push(rights.rsync ? "rsync is installed" : "rsync is missing");
	return out;
}

/** What the test says the owner may not be able to do, so it is known before folders and projects are chosen. */
export function rightsWarnings(result: ServerTestResult): string[] {
	const r = result.rights;
	if (!r) return [];
	const out: string[] = [];
	if (!r.docker)
		out.push(
			"Docker does not answer for this user: compose projects and containers cannot be backed up. Folders can.",
		);
	if (!r.root && !r.sudo)
		out.push(
			"Without root or passwordless sudo only the files this user can read are copied; volumes, and stopping a project or container during its backup, are not possible.",
		);
	return out;
}

/** A project as found on the server, as the configuration that backs everything up (nothing is stopped, no command runs). The server uses the same one. */
export {
	containerConfigOf,
	containerTitle,
	projectConfigOf,
	projectTitle,
} from "@neo/shared";

/** The words of the "Back up everything found" button. */
export const backUpAllWords = (n: number): string =>
	`Back up everything found (${n})`;

/** What the details of a server say about the daily scan. */
export const scanWhen = (): string =>
	`neod looks at the server once a day, at ${formatClock("12:00")}, for compose projects and containers that are not backed up.`;

const ENGINE: Record<string, string> = {
	postgres: "Postgres",
	mysql: "MySQL",
	mariadb: "MariaDB",
};

/** "Postgres (db)" for the databases found in a project or a container. */
export const databaseWords = (
	view: Pick<RemoteProjectView, "databases">,
): string =>
	view.databases.map((d) => `${ENGINE[d.engine]} (${d.service})`).join(", ");

// ---- a server in the sidebar and on its page (B3) ----

/** How bad a dot is: the worst of a server's items (or its own connection) is the one its row shows. */
const DOT_RANK: Record<StatusKind, number> = {
	neutral: 0,
	info: 0,
	running: 1,
	stopped: 1,
	warn: 2,
	error: 3,
};

/**
 * The dot of a server row: the worst state of its items, or an error when its last connection test failed. A server without a
 * problem and without items is quiet (neutral).
 */
export function serverDot(
	server: Pick<ServerView, "lastTest">,
	items: readonly Pick<BackupItemView, "state">[],
): StatusKind {
	let worst: StatusKind = "neutral";
	for (const item of items) {
		const dot = stateDot(item.state);
		if (DOT_RANK[dot] > DOT_RANK[worst]) worst = dot;
	}
	if (server.lastTest && !server.lastTest.ok) return "error";
	return worst;
}

/** What the sidebar shows for an item of a server: its name without the "<server> › " in front (the row sits under the server). */
export function childLabel(itemName: string, serverName: string): string {
	const prefix = `${serverName} › `;
	return itemName.startsWith(prefix) && itemName.length > prefix.length
		? itemName.slice(prefix.length)
		: itemName;
}

export interface ServerTotals {
	count: number;
	/** The sum of the items' space used; null while none of them is measured. */
	bytes: number | null;
	/** Some items are not measured yet, so the sum is not all of it. */
	partial: boolean;
	/** When the newest backup of any item was made; null: none has one. */
	lastBackupAt: number | null;
}

/** The numbers of a server that come from its items. */
export function serverTotals(
	items: readonly Pick<BackupItemView, "repoBytes" | "newest">[],
): ServerTotals {
	let bytes: number | null = null;
	let unknown = 0;
	let last: number | null = null;
	for (const item of items) {
		if (item.repoBytes === null) unknown += 1;
		else bytes = (bytes ?? 0) + item.repoBytes;
		if (item.newest && (last === null || item.newest.at > last))
			last = item.newest.at;
	}
	return {
		count: items.length,
		bytes,
		partial: bytes !== null && unknown > 0,
		lastBackupAt: last,
	};
}

/** "12 GB", "12 GB or more" while some items are not measured, "—" while none is. */
export function totalWords(
	totals: Pick<ServerTotals, "bytes" | "partial">,
): string {
	if (totals.bytes === null) return "—";
	const size = formatBytes(totals.bytes);
	return totals.partial ? `${size} or more` : size;
}

/** "120 GB free of 500 GB": a file system of a server. */
export function diskWords(
	disk: Pick<ServerDisk, "freeBytes" | "totalBytes">,
): string {
	return `${formatBytes(disk.freeBytes)} free of ${formatBytes(disk.totalBytes)}`;
}

/** How full a file system is, 0 to 100 (a disk of no size counts as empty). */
export function diskPercent(
	disk: Pick<ServerDisk, "usedBytes" | "totalBytes">,
): number {
	if (disk.totalBytes <= 0) return 0;
	return Math.min(100, Math.round((disk.usedBytes / disk.totalBytes) * 100));
}

/** The hint beside the server's total space. */
export const SERVER_SPACE_HINT =
	"The space the backups of this server's items use in the backup repository. Data shared with other items is counted for each of them";
