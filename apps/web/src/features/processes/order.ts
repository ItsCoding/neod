import { NFS_CLIENT_PROGRAM, type ProcessUse } from "@neo/shared";
import {
	APP_KIND,
	appLabel,
	processCount,
	QUIET_BYTES,
	QUIET_CPU,
	type ShareChip,
	sharedNetwork,
} from "./texts";

/** Search, filter, order and "Group by app" of the live list. All of it in the browser: the server sends every process. */

export type OrderKey =
	"disk" | "read" | "write" | "net" | "cpu" | "mem" | "name";
export type Order = { key: OrderKey; dir: "asc" | "desc" };
export type Filter = "all" | "nas" | "rw" | "net";

export const ORDER_OPTIONS: { value: OrderKey; label: string }[] = [
	{ value: "disk", label: "Disk use (read + write)" },
	{ value: "read", label: "Read" },
	{ value: "write", label: "Write" },
	{ value: "net", label: "Network" },
	{ value: "cpu", label: "CPU" },
	{ value: "mem", label: "Memory" },
	{ value: "name", label: "Name" },
];

export const FILTER_OPTIONS: { value: Filter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "nas", label: "Using the NAS" },
	{ value: "rw", label: "Reading or writing" },
	{ value: "net", label: "Using the network" },
];

export const defaultDir = (key: OrderKey): Order["dir"] =>
	key === "name" ? "asc" : "desc";

/** What a click on a header makes of the order. */
export const nextOrder = (order: Order, key: OrderKey): Order => ({
	key,
	dir:
		order.key !== key ? defaultDir(key) : order.dir === "asc" ? "desc" : "asc",
});

export interface ListRow {
	/** Stable over the events: a process by number and start, an app by its kind and name. */
	id: string;
	type: "process" | "kernel" | "nfs" | "group";
	name: string;
	/** The line under the name. */
	sub: string;
	/** Null when neod does not know it. */
	app: string | null;
	cpuPct: number;
	rssBytes: number;
	readBps: number;
	writeBps: number;
	/** What the row's Network column is about; null shows "–". */
	net: { rxBps: number; txBps: number; tcpOnly: boolean } | null;
	/** Why a process has no network numbers of its own. */
	netNote: string | null;
	nas: ShareChip[];
	/** The process the details are about; null for a row that opens none. */
	process: ProcessUse | null;
	/** The id of the app it is folded into; none at the top. */
	parent?: string;
	/** The processes of a folded app. */
	children: ListRow[];
}

/** A process neod could not describe yet: it has no user and no command line, which is not to say it is the host's. */
export const undescribed = (p: ProcessUse) =>
	!p.kernel && p.command === "" && p.user === "";

const typeOf = (p: ProcessUse): "process" | "kernel" | "nfs" =>
	p.app.kind !== "kernel"
		? "process"
		: p.program === NFS_CLIENT_PROGRAM
			? "nfs"
			: "kernel";

const processId = (p: ProcessUse): string => {
	const type = typeOf(p);
	return type === "process" ? `${p.pid}:${p.startTime}` : type;
};

const chipsOf = (p: ProcessUse): ShareChip[] =>
	p.nas.map((use) => ({
		share: use.share,
		count: use.files.length + use.more,
		folders: use.folders,
	}));

function processRow(p: ProcessUse): ListRow {
	const type = typeOf(p);
	const shared = p.netSharedWith > 0;
	return {
		id: processId(p),
		type,
		name: p.name,
		sub:
			type === "kernel"
				? "kernel threads"
				: type === "nfs"
					? "the connection from this server to the NAS"
					: p.command,
		app: undescribed(p) ? null : appLabel(p.app),
		cpuPct: p.cpuPct,
		rssBytes: p.rssBytes,
		readBps: p.readBps,
		writeBps: p.writeBps,
		net:
			p.net && !shared
				? {
						rxBps: p.net.rxBps,
						txBps: p.net.txBps,
						tcpOnly: p.net.basis === "tcp" && !p.kernel,
					}
				: null,
		netNote: shared ? sharedNetwork(p.netSharedWith, appLabel(p.app)) : null,
		nas: chipsOf(p),
		process: type === "process" ? p : null,
		children: [],
	};
}

const groupId = (p: ProcessUse) => `g:${p.app.kind}:${p.app.name}`;

function groupRow(id: string, members: ProcessUse[]): ListRow {
	const { app } = members[0] as ProcessUse;
	const row: ListRow = {
		id,
		type: "group",
		name: app.name,
		sub: processCount(members.length),
		app: APP_KIND[app.kind],
		cpuPct: 0,
		rssBytes: 0,
		readBps: 0,
		writeBps: 0,
		net: null,
		netNote: null,
		nas: [],
		process: null,
		children: members.map((p) => ({ ...processRow(p), parent: id })),
	};
	// The processes of a container all carry its total: it counts once. Two containers of a service differ in it.
	const counted = new Set<string>();
	for (const p of members) {
		row.cpuPct += p.cpuPct;
		row.rssBytes += p.rssBytes;
		row.readBps += p.readBps;
		row.writeBps += p.writeBps;
		if (p.net) {
			const total = `${p.app.service} ${p.net.rxBps} ${p.net.txBps}`;
			if (p.net.basis !== "app" || !counted.has(total)) {
				counted.add(total);
				row.net ??= { rxBps: 0, txBps: 0, tcpOnly: false };
				row.net.rxBps += p.net.rxBps;
				row.net.txBps += p.net.txBps;
			}
		}
		for (const chip of chipsOf(p)) {
			const have = row.nas.find((c) => c.share === chip.share);
			if (have) {
				have.count += chip.count;
				have.folders &&= chip.folders;
			} else row.nas.push({ ...chip });
		}
	}
	return row;
}

/** The apps of these processes; one neod cannot name stays a row of its own. */
function appRows(processes: readonly ProcessUse[]): ListRow[] {
	const apps = new Map<string, ProcessUse[]>();
	const alone: ListRow[] = [];
	for (const p of processes) {
		if (undescribed(p)) {
			alone.push(processRow(p));
			continue;
		}
		const id = groupId(p);
		const members = apps.get(id);
		if (members) members.push(p);
		else apps.set(id, [p]);
	}
	return [...[...apps].map(([id, members]) => groupRow(id, members)), ...alone];
}

/** What shows as "–" counts as nothing, so that quiet rows do not change places over numbers nobody sees. */
const quiet = (value: number, under: number) => (value < under ? 0 : value);

function sortValue(row: ListRow, key: Exclude<OrderKey, "name">): number {
	switch (key) {
		case "disk":
			return quiet(row.readBps, QUIET_BYTES) + quiet(row.writeBps, QUIET_BYTES);
		case "read":
			return quiet(row.readBps, QUIET_BYTES);
		case "write":
			return quiet(row.writeBps, QUIET_BYTES);
		case "net":
			return row.net ? quiet(row.net.rxBps + row.net.txBps, QUIET_BYTES) : 0;
		case "cpu":
			return quiet(row.cpuPct, QUIET_CPU);
		case "mem":
			return row.rssBytes;
	}
}

function sorted(rows: ListRow[], { key, dir }: Order): ListRow[] {
	const sign = dir === "asc" ? 1 : -1;
	for (const row of rows)
		if (row.children.length > 0)
			row.children = sorted(row.children, { key, dir });
	return rows.sort(
		(a, b) =>
			sign *
				(key === "name"
					? a.name.localeCompare(b.name)
					: sortValue(a, key) - sortValue(b, key)) ||
			a.name.localeCompare(b.name) ||
			a.id.localeCompare(b.id, undefined, { numeric: true }),
	);
}

function matches(p: ProcessUse, query: string): boolean {
	if (!query) return true;
	return [
		p.name,
		p.command,
		p.user,
		appLabel(p.app),
		...p.nas.map((use) => use.share),
	]
		.join(" ")
		.toLowerCase()
		.includes(query);
}

/** An app's network is that of its processes only once they are folded into it. */
function passes(p: ProcessUse, filter: Filter, group: boolean): boolean {
	switch (filter) {
		case "all":
			return true;
		case "nas":
			return p.nas.length > 0;
		case "rw":
			return p.readBps + p.writeBps >= QUIET_BYTES;
		case "net":
			return (
				p.net !== null &&
				(group || p.netSharedWith === 0) &&
				p.net.rxBps + p.net.txBps >= QUIET_BYTES
			);
	}
}

export interface ViewOptions {
	query: string;
	filter: Filter;
	order: Order;
	group: boolean;
}

/**
 * The rows to show, in order, and `all`: every row there is by its id, filtered out or not, for a held order. A row that
 * is shown is in `all` as it is shown.
 */
export function buildRows(
	processes: readonly ProcessUse[],
	{ query, filter, order, group }: ViewOptions,
): { rows: ListRow[]; all: Map<string, ListRow> } {
	const needle = query.trim().toLowerCase();
	const hit = processes.filter(
		(p) => passes(p, filter, group) && matches(p, needle),
	);
	const rows = sorted(group ? appRows(hit) : hit.map(processRow), order);
	const all = new Map<string, ListRow>();
	const keep = (row: ListRow) => {
		all.set(row.id, row);
		for (const child of row.children) keep(child);
	};
	for (const row of group ? appRows(processes) : processes.map(processRow)) {
		keep(row);
		// an app that is no longer shown brings no processes of its own into the list
		if (row.type === "group") all.set(row.id, { ...row, children: [] });
	}
	for (const row of rows) keep(row);
	return { rows, all };
}
