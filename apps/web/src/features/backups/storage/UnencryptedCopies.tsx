import type { UnencryptedCopy } from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Table } from "@/components/ui/table";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { backupsKey } from "@/features/backups/shared";
import { formatBytes, formatDateTime } from "@/features/machines/format";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";

export const unencryptedKey = [...backupsKey, "unencrypted"] as const;

/**
 * Old VM backup folders and export images that are still plaintext files on the NAS. Shown only while there are any: new
 * backups and exports are snapshots of the encrypted repository. Deleting one asks first, and says what neo cannot reach.
 */
export function UnencryptedCopies({ timeZone }: { timeZone?: string }) {
	const client = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [asking, setAsking] = useState<UnencryptedCopy | null>(null);
	const [error, setError] = useState<string>();
	const list = useQuery({
		queryKey: unencryptedKey,
		queryFn: (): Promise<UnencryptedCopy[]> =>
			trpcClient.backups.unencrypted.list.query(),
	});
	const remove = useMutation({
		mutationFn: (copy: UnencryptedCopy) =>
			retryAfterConfirm(() =>
				trpcClient.backups.unencrypted.delete.mutate({
					kind: copy.kind,
					id: copy.id,
					confirm: true,
				}),
			),
		onSuccess: () => {
			setError(undefined);
			// an export file goes in a job: the list is read again now and once more when the job has had time to finish
			void client.invalidateQueries({ queryKey: unencryptedKey });
			setTimeout(
				() => void client.invalidateQueries({ queryKey: unencryptedKey }),
				4_000,
			);
		},
		onError: (cause) => {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
		},
	});
	if (list.isPending || list.error || !list.data?.length) return null;
	return (
		<section aria-label="Unencrypted copies">
			<Banner kind="warn" title="Unencrypted copies on the NAS">
				These files were made before backups and exports went into the encrypted
				repository. Anyone who can read the NAS can read them. Delete them when
				you no longer need them; the NAS may still keep copies in its own
				snapshots and recycle bin, which neod cannot remove.
			</Banner>
			{error ? (
				<p role="alert" className="text-sm text-bad">
					{error}
				</p>
			) : null}
			<Table
				rows={list.data}
				rowKey={(c) => `${c.kind}:${c.id}`}
				columns={[
					{ key: "title", label: "Copy", render: (c) => c.title },
					{
						key: "where",
						label: "Where",
						render: (c) => <span className="dim mono">{c.where}</span>,
					},
					{
						key: "when",
						label: "When",
						render: (c) =>
							c.at === null ? "—" : formatDateTime(c.at, timeZone),
					},
					{
						key: "size",
						label: "Size",
						render: (c) => (c.bytes === null ? "—" : formatBytes(c.bytes)),
					},
					{
						key: "act",
						label: "",
						render: (c) => (
							<Button
								variant="danger"
								size="sm"
								onClick={() => setAsking(c)}
								disabled={remove.isPending}
							>
								Delete…
							</Button>
						),
					},
				]}
			/>
			<ConfirmDialog
				open={asking !== null}
				onOpenChange={(open) => {
					if (!open) setAsking(null);
				}}
				title="Delete this unencrypted copy?"
				danger
				confirmLabel="Delete copy"
				message={
					<>
						<p>
							<b>{asking?.title}</b> is removed from the NAS for good.
						</p>
						<p>
							A snapshot or the recycle bin of the NAS may still hold a copy.
							neod cannot reach those; clear them on the NAS if the copy must be
							gone.
						</p>
					</>
				}
				onConfirm={async () => {
					if (asking) await remove.mutateAsync(asking);
				}}
			/>
		</section>
	);
}
