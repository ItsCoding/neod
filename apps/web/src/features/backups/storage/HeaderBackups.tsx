import type { HeaderBackups as HeaderBackupList } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Table } from "@/components/ui/table";
import { backupsKey } from "@/features/backups/shared";
import { formatBytes, formatDateTime } from "@/features/machines/format";
import { trpcClient } from "@/lib/trpc";

export const headerBackupsKey = [...backupsKey, "header-backups"] as const;

/**
 * The encrypted copies of the disk's LUKS header on the backup share. Read-only: `sudo neo-unlock passwd` makes a new one and removes the
 * older ones. Shown only when there are any (an unencrypted install has none).
 */
export function HeaderBackups({ timeZone }: { timeZone?: string }) {
	const list = useQuery({
		queryKey: headerBackupsKey,
		queryFn: (): Promise<HeaderBackupList> =>
			trpcClient.backups.headerBackups.query(),
	});
	if (!list.data?.copies.length) return null;
	return (
		<section aria-label="Disk header backups">
			<p className="dim text-sm">
				Encrypted copies of the disk&apos;s LUKS header, in{" "}
				<span className="mono">{list.data.where}</span>. They open only with the
				recovery key.{" "}
				<span className="mono">sudo neo-unlock header-backup</span> makes a new
				one and removes the older ones; so does a change of the password (
				<span className="mono">sudo neo-unlock passwd</span>).
			</p>
			<Table
				rows={list.data.copies}
				rowKey={(c) => c.name}
				columns={[
					{
						key: "name",
						label: "File",
						render: (c) => <span className="mono">{c.name}</span>,
					},
					{
						key: "when",
						label: "When",
						render: (c) => formatDateTime(c.at, timeZone),
					},
					{ key: "size", label: "Size", render: (c) => formatBytes(c.bytes) },
				]}
			/>
		</section>
	);
}
