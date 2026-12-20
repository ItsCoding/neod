import type { TakeoutPart, TakeoutPartStatus } from "@neo/shared";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { type Column, Table } from "@/components/ui/table";
import { formatBytes } from "../shell/format";

const STATUS: Record<TakeoutPartStatus, { label: string; kind: BadgeKind }> = {
	new: { label: "New", kind: "info" },
	imported: { label: "Imported", kind: "success" },
	damaged: { label: "Damaged", kind: "error" },
	incomplete: { label: "Incomplete", kind: "warn" },
	downloading: { label: "Still downloading", kind: "outline" },
	"not-a-part": { label: "Not a part", kind: "outline" },
};

const count = (n: number) => n.toLocaleString("en-US");

/** The candidates of the Takeout folder. The names are the owner's own files: this table is only shown to the panel. */
export function PartsTable({ parts }: { parts: readonly TakeoutPart[] }) {
	const columns: Column<TakeoutPart>[] = [
		{
			key: "name",
			label: "Name",
			render: (p) => <span className="mono">{p.name}</span>,
		},
		{
			key: "size",
			label: "Size",
			align: "r",
			render: (p) => formatBytes(p.size),
		},
		{
			key: "status",
			label: "Status",
			render: (p) => (
				<Badge kind={STATUS[p.status].kind}>{STATUS[p.status].label}</Badge>
			),
		},
		{
			key: "photos",
			label: "Google Photos files",
			align: "r",
			render: (p) =>
				p.photosEntries === null
					? "—"
					: `${count(p.photosEntries)} · ${formatBytes(p.photosBytes ?? 0)}`,
		},
	];
	return (
		<Table
			columns={columns}
			rows={parts as TakeoutPart[]}
			rowKey={(p) => `${p.name}:${p.size}`}
			compact
		/>
	);
}
