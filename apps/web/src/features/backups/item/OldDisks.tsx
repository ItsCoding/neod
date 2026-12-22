import type { BackupItemView } from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";

const KEY = ["backups", "old-disks"] as const;

/**
 * The old disks a restore over this machine had to leave in a pool (another machine or a snapshot still used them). They stay until
 * nothing uses them, when neod removes them itself; until then they take space and can be removed here by hand.
 */
export function OldDisks({ item }: { item: BackupItemView }) {
	const queryClient = useQueryClient();
	// removing a disk is for good: the first click asks
	const [asking, setAsking] = useState<string | null>(null);
	const uuid = item.id.startsWith("vm-") ? item.id.slice(3) : null;
	const disks = useQuery({
		queryKey: [...KEY, uuid],
		enabled: uuid !== null,
		queryFn: () =>
			trpcClient.backups.oldDisks.query({ machineUuid: uuid as string }),
	});
	const remove = useMutation({
		mutationFn: (d: { box: string; pool: string; volume: string }) =>
			trpcClient.backups.removeOldDisk.mutate({
				box: d.box as never,
				pool: d.pool as never,
				volume: d.volume,
			}),
		onSettled: () => {
			setAsking(null);
			return queryClient.invalidateQueries({ queryKey: KEY });
		},
	});
	if (!disks.data || disks.data.length === 0) return null;
	return (
		<Banner kind="warn" title="Old disks of this machine are still in the pool">
			<ul className="stack-8">
				{disks.data.map((d) => {
					const key = `${d.box}/${d.pool}/${d.volume}`;
					return (
						<li key={key}>
							<span className="mono">{d.volume}</span> stays because {d.why}.{" "}
							{asking === key ? (
								<>
									Remove it for good?{" "}
									<Button
										size="sm"
										variant="danger"
										icon="trash"
										onClick={() => remove.mutate(d)}
										disabled={remove.isPending}
									>
										Remove it
									</Button>{" "}
									<Button size="sm" onClick={() => setAsking(null)}>
										Keep it
									</Button>
								</>
							) : (
								<Button size="sm" icon="trash" onClick={() => setAsking(key)}>
									Remove…
								</Button>
							)}
						</li>
					);
				})}
			</ul>
			{remove.isError ? <p role="alert">{errorText(remove.error)}</p> : null}
		</Banner>
	);
}
