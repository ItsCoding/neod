import {
	DISK_APP_KIND_LABEL,
	type DiskUseRow,
	type DiskUseView,
} from "@neo/shared";

// The rows of the table and of the phone's list: the server's, ordered, with the folded ones as one more row at the end.

export type OrderKey = "name" | "share" | "written" | "read";
export interface Order {
	key: OrderKey;
	dir: "asc" | "desc";
}

export const FIRST_ORDER: Order = { key: "written", dir: "desc" };

/** The order after a click on a column: the same one turns round; names start at A, numbers at the biggest. */
export const nextOrder = (order: Order, key: OrderKey): Order => ({
	key,
	dir:
		order.key === key
			? order.dir === "asc"
				? "desc"
				: "asc"
			: key === "name"
				? "asc"
				: "desc",
});

export type Listed = Omit<DiskUseRow, "kind"> & {
	kind: DiskUseRow["kind"] | "small";
	/** The second line. */
	label: string;
	/** Of the folded row: who is in it (the biggest), and how many. */
	folded?: { names: string[]; count: number };
};

export function listedRows(view: DiskUseView, order: Order): Listed[] {
	const by = (a: Listed, b: Listed) =>
		order.key === "name"
			? a.name.localeCompare(b.name)
			: order.key === "read"
				? a.readBytes - b.readBytes
				: a.writtenBytes - b.writtenBytes;
	const sign = order.dir === "asc" ? 1 : -1;
	const rows: Listed[] = view.rows
		.map((r) => ({ ...r, label: DISK_APP_KIND_LABEL[r.kind] }))
		.sort((a, b) => sign * by(a, b) || a.name.localeCompare(b.name));
	const { small } = view;
	if (small)
		rows.push({
			id: "small",
			kind: "small",
			name: `${small.count} smaller ones`,
			label: "The smallest, counted together",
			readBytes: small.readBytes,
			writtenBytes: small.writtenBytes,
			parts: [],
			folded: { names: small.names, count: small.count },
		});
	return rows;
}

/** The units of neod in plain words. */
export const PANEL_PARTS: Readonly<Record<string, string>> = {
	neo: "neod itself",
	"neo-helper": "the root helper",
	"neo-caddy": "the web gateway",
	"neo-job": "long jobs of the root helper",
	"neo-drive": "actions on drives",
	"neo-containers": "its own containers, for backups, imports and restores",
	"neo-drop-public": "public links of neo Drop",
	"neo-files-host": "the file browser",
	"neo-files-roots": "the file browser",
};
