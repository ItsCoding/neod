import type { FileEntry } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { errorText } from "@/features/settings/format";
import { formatBytes, formatDateTime } from "@/lib/format";
import type { FilesApi } from "./client";
import { countText, octal, typeText } from "./info";
import { formatMode } from "./paths";

const COUNT_KEPT_MS = 30_000;

/** The details of a file or folder, read only. A folder's size is counted by the server. */
export function InfoDialog({
	path,
	entry,
	api,
	folderSize = true,
	onClose,
}: {
	path: string;
	entry: FileEntry;
	api: FilesApi;
	/** False where a folder's size cannot be counted: a folder then has no Size row. */
	folderSize?: boolean;
	onClose(): void;
}) {
	// Asked at an opening, and not again while the dialog stays open.
	const once = {
		retry: false,
		gcTime: 0,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	};
	const info = useQuery({
		...once,
		queryKey: api.key("info", path),
		queryFn: () => api.info(path),
	});
	// A folder only, never a link to one: its size is where it points. A count holds one of the few places for small
	// calls for up to 10 s, so its answer is kept for a while, and one that is running is waited for, not started again.
	const count = useQuery({
		...once,
		staleTime: COUNT_KEPT_MS,
		gcTime: COUNT_KEPT_MS,
		queryKey: api.key("count", path),
		queryFn: () => api.count(path),
		enabled: entry.type === "dir" && folderSize,
	});
	const data = info.data;
	const size =
		entry.type !== "dir"
			? formatBytes(data?.size)
			: count.data
				? countText(count.data)
				: count.isError
					? "Could not be counted"
					: "Counting…";
	const rows: [string, string][] = data
		? [
				["Name", data.name],
				["Path", path],
				["Type", typeText(data)],
				...(entry.type !== "dir" || folderSize
					? [["Size", size] as [string, string]]
					: []),
				["Modified", formatDateTime(data.mtime)],
				["Permissions", `${formatMode(data.mode)} (${octal(data.mode)})`],
				["Owner", data.owner ?? String(data.uid)],
				["Group", data.group ?? String(data.gid)],
				...(data.link
					? [["Link target", data.link.target] as [string, string]]
					: []),
			]
		: [];
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Info"
			subtitle={entry.name}
			footer={<Button onClick={onClose}>Close</Button>}
		>
			{info.isError ? (
				<Banner kind="error">{errorText(info.error)}</Banner>
			) : data ? (
				<dl className="fb-info">
					{rows.map(([label, value]) => (
						<div key={label}>
							<dt>{label}</dt>
							<dd>{value}</dd>
						</div>
					))}
				</dl>
			) : (
				<Skeleton lines={7} />
			)}
		</Dialog>
	);
}
