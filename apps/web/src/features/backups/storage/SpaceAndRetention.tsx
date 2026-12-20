import type { BackupItemView, StorageView } from "@neo/shared";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { SectionHead } from "@/components/ui/page-header";
import { Progress } from "@/components/ui/progress";
import { ResponsiveTable } from "@/components/ui/table";
import { formatBytes } from "../shell/format";
import { plural } from "../shell/model";

/** The share is almost full when less than a tenth is free. */
export const LOW_SPACE_FRACTION = 0.1;

export function isLowSpace(space: { totalBytes: number; freeBytes: number }) {
	return (
		space.totalBytes > 0 &&
		space.freeBytes / space.totalBytes < LOW_SPACE_FRACTION
	);
}

/** Space on the share the repository is on, with a warning when it is almost full. */
export function SpaceCard({ storage }: { storage: StorageView }) {
	const share = storage.repository.share;
	const space = storage.space;
	const low = space ? isLowSpace(space) : false;
	const used = space ? space.totalBytes - space.freeBytes : 0;
	const pct =
		space && space.totalBytes > 0
			? Math.round((used / space.totalBytes) * 100)
			: 0;
	return (
		<Card
			title="Space on the share"
			subtitle={
				space && share
					? `${share} · ${formatBytes(space.totalBytes)} in total`
					: undefined
			}
		>
			<div className="stack-12" data-testid="bk-space">
				{low ? (
					<Banner kind="warn" title="The share is almost full">
						Backups will fail when it is full. Free space on the NAS, or lower
						what is kept (Retention below).
					</Banner>
				) : null}
				{space ? (
					<>
						<Progress
							value={pct}
							kind={low ? "bad" : "ok"}
							ariaLabel={`The share is ${pct} percent full`}
						/>
						<div className="bk-space-l">
							<span>
								<b>{formatBytes(used)}</b> used ({pct}%)
							</span>
							<span>{formatBytes(space.freeBytes)} free</span>
						</div>
						{storage.repository.bytes !== null ? (
							<p className="bk-help">
								Backups use {formatBytes(storage.repository.bytes)} of it.
							</p>
						) : null}
						{storage.mirrorBytes ? (
							<p className="bk-help" data-testid="bk-mirror-size">
								The copy of other servers kept on this machine before each
								backup takes {formatBytes(storage.mirrorBytes)} of its own disk.
							</p>
						) : null}
					</>
				) : (
					<p className="bk-p dim">
						The share is not mounted, so its space is not known.
					</p>
				)}
			</div>
		</Card>
	);
}

type RetentionRow = {
	id: string;
	kind: string;
	retention: StorageView["retention"][keyof StorageView["retention"]];
	applies: string;
};

/** The numbers each group keeps, read only; they are edited in Settings. */
export function RetentionCard({
	storage,
	items,
}: {
	storage: StorageView;
	items: readonly BackupItemView[];
}) {
	const go = useGo();
	const own = (list: readonly BackupItemView[]) => {
		const n = list.filter((i) => i.schedule.mode === "own").length;
		return n > 0 ? ` · ${n} ${n === 1 ? "has" : "have"} its own` : "";
	};
	const machines = items.filter((i) => i.kind === "machine");
	const stacks = items.filter((i) => i.kind === "stack");
	const folders = items.filter(
		(i) =>
			i.kind === "host-folders" ||
			i.kind === "server-folders" ||
			i.kind === "server-project" ||
			i.kind === "server-container",
	);
	const rows: RetentionRow[] = [
		{
			id: "neo",
			kind: "neo",
			retention: storage.retention.neo,
			applies: "neod itself",
		},
		{
			id: "machines",
			kind: "Machines",
			retention: storage.retention.machines,
			applies: `${plural(machines.length, "machine")}${own(machines)}`,
		},
		{
			id: "stacks",
			kind: "Docker stacks",
			retention: storage.retention.stacks,
			applies: `${plural(stacks.length, "stack")}${own(stacks)}`,
		},
		{
			id: "folders",
			kind: "Folders and other servers",
			retention: storage.retention["folders-servers"],
			applies: `${plural(folders.length, "item")}${own(folders)}`,
		},
	];
	return (
		<section aria-label="Retention">
			<SectionHead
				title="Retention"
				desc="How many backups neod keeps, per kind. After every backup it removes the ones outside these numbers; the newest good backup is never deleted."
				actions={
					<Button
						size="sm"
						icon="settings"
						onClick={() => go("/backups/settings")}
					>
						Open Settings
					</Button>
				}
			/>
			<ResponsiveTable
				rows={rows}
				rowKey={(r) => r.id}
				compact
				columns={[
					{ key: "kind", label: "Kind", render: (r) => <b>{r.kind}</b> },
					{ key: "daily", label: "Daily", render: (r) => r.retention.daily },
					{ key: "weekly", label: "Weekly", render: (r) => r.retention.weekly },
					{
						key: "monthly",
						label: "Monthly",
						render: (r) => r.retention.monthly,
					},
					{
						key: "applies",
						label: "Applies to",
						render: (r) => <span className="dim">{r.applies}</span>,
					},
				]}
				title={(r) => r.kind}
				sub={(r) =>
					`${r.retention.daily} daily, ${r.retention.weekly} weekly, ${r.retention.monthly} monthly · ${r.applies}`
				}
			/>
		</section>
	);
}
