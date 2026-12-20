import type { ProcessRow } from "@neo/shared";

export type SortKey = "name" | "user" | "scope" | "cpu" | "mem" | "pid";
export type Sort = { key: SortKey; dir: "asc" | "desc" };

/** The words a scope is shown with. */
export const SCOPE_KIND: Record<ProcessRow["scope"]["kind"], string> = {
	container: "Container",
	vm: "Machine",
	unit: "Service",
	user: "User session",
	host: "Host",
};

export const scopeText = (row: ProcessRow): string =>
	row.scope.kind === "host"
		? SCOPE_KIND.host
		: `${SCOPE_KIND[row.scope.kind]} ${row.scope.name}`;

/** Rows whose name, command, user, scope or number contains `query` (case-insensitive; every word must match). */
export function filterRows(rows: ProcessRow[], query: string): ProcessRow[] {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return rows;
	return rows.filter((row) => {
		const hay =
			`${row.name} ${row.command} ${row.user} ${scopeText(row)} ${row.pid}`.toLowerCase();
		return words.every((w) => hay.includes(w));
	});
}

const compare = (a: ProcessRow, b: ProcessRow, key: SortKey): number => {
	switch (key) {
		case "name":
			return a.name.localeCompare(b.name);
		case "user":
			return a.user.localeCompare(b.user);
		case "scope":
			return scopeText(a).localeCompare(scopeText(b));
		case "cpu":
			return a.cpuPct - b.cpuPct;
		case "mem":
			return a.rssBytes - b.rssBytes;
		case "pid":
			return a.pid - b.pid;
	}
};

/** A sorted copy; ties go to the lower process number so the order does not jump between updates. */
export function sortRows(rows: ProcessRow[], sort: Sort): ProcessRow[] {
	const sign = sort.dir === "asc" ? 1 : -1;
	return [...rows].sort(
		(a, b) => sign * compare(a, b, sort.key) || a.pid - b.pid,
	);
}

export const formatCpu = (pct: number): string =>
	pct >= 100 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
