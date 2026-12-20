import type { OverviewRow } from "@neo/shared";

/** The id of a target as the Overview and the links to it know it: `host:host`, `vm:<machine uuid>`, `image:<reference>`, `neo:neo`. */
export const rowId = (row: Pick<OverviewRow, "kind" | "ref">) =>
	`${row.kind}:${row.ref}`;

/** The address of the screen of a target (native UI 4.2). */
export const targetHref = (id: string) =>
	`/maintenance/targets/${encodeURIComponent(id)}`;
