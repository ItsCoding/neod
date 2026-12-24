import type { ChangeSet, ChangesView } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { errorText } from "@/features/settings/format";
import { useChanges } from "../../queries";
import { formatBytes } from "../../shell/format";
import {
	changeCounts,
	changePathLabel,
	changesLead,
	changesNotShown,
} from "../model";
import type { StepProps } from "../types";

/** "What changed since this backup": a step between Where and Confirm. */
export const available = true;

const STATUS_WORD = { new: "New", modified: "Changed", removed: "Removed" };

function Changes({
	title,
	help,
	set,
	testid,
	label,
}: {
	label: (path: string) => string;
	title: string;
	help: string;
	set: ChangeSet;
	testid: string;
}) {
	const hidden = changesNotShown(set);
	const none = set.new + set.modified + (set.removed ?? 0) === 0;
	return (
		<section className="bk-ch-part" data-testid={testid}>
			<p className="bk-q">{title}</p>
			<p className="bk-help bk-ch-help">{help}</p>
			<p className="bk-ch-sum" data-testid={`${testid}-counts`}>
				{none ? "No differences." : changeCounts(set)}
			</p>
			{set.removed === null ? (
				<p className="bk-help">
					Files that were deleted are not counted: a backup cannot see them.
				</p>
			) : null}
			{set.entries.length > 0 ? (
				<ul className="bk-ch-list">
					{set.entries.map((entry) => (
						<li key={`${entry.status}:${entry.path}`}>
							<span className={`st ${entry.status}`}>
								{STATUS_WORD[entry.status]}
							</span>
							<span className="p">{label(entry.path)}</span>
						</li>
					))}
				</ul>
			) : null}
			{hidden > 0 ? (
				<p className="bk-help">
					{set.entries.length.toLocaleString()} of{" "}
					{(set.entries.length + hidden).toLocaleString()} are listed; the
					counts include all of them.
				</p>
			) : null}
		</section>
	);
}

function Disks({ view }: { view: ChangesView }) {
	if (!view.disks) return null;
	return (
		<ul className="bk-ch-list" data-testid="bk-changes-disks">
			{view.disks.map((disk) => (
				<li key={disk.name}>
					<span className="st">Disk</span>
					<span className="p">
						{disk.name} · {formatBytes(disk.bytes)} in this backup
						{disk.newestBytes === null
							? ", not in the newest backup"
							: `, ${formatBytes(disk.newestBytes)} in the newest`}
						{" · "}
						{formatBytes(disk.virtualSize)} as a disk
					</span>
				</li>
			))}
		</ul>
	);
}

/** Step: what differs between the chosen backup, the newest one and the data now, before anything is restored. */
export function ChangesStep({ item, draft, ctx }: StepProps) {
	const paths = draft.what.kind === "paths" ? draft.what.paths : undefined;
	const changes = useChanges(
		{
			id: item.id,
			pointId: draft.pointId ?? "",
			...(paths ? { paths } : {}),
		},
		draft.pointId !== null,
	);
	return (
		<div className="bk-ch" data-testid="bk-changes">
			<p className="bk-q">What changed since this backup</p>
			<p className="bk-help bk-ch-help">{changesLead(item, draft)}</p>
			{changes.isError ? (
				<Banner kind="warn" title="The comparison could not be made">
					{errorText(changes.error)} You can still go on: the restore does not
					depend on it.
				</Banner>
			) : !changes.data ? (
				<Skeleton lines={3} />
			) : (
				<>
					<Disks view={changes.data} />
					{changes.data.isNewest ? (
						<p className="bk-help" data-testid="bk-changes-newest">
							This is the newest backup.
						</p>
					) : changes.data.betweenPoints ? (
						<Changes
							testid="bk-changes-between"
							title="This backup and the newest one"
							help="What was added, changed or removed between the two."
							set={changes.data.betweenPoints}
							label={(path) => changePathLabel(item, path, ctx.points)}
						/>
					) : null}
					{changes.data.sinceNewest ? (
						<Changes
							testid="bk-changes-since"
							title="The data now and the newest backup"
							help="What was added or changed since the newest backup was made."
							set={changes.data.sinceNewest}
							label={(path) => changePathLabel(item, path, ctx.points)}
						/>
					) : null}
					{changes.data.notes.map((note) => (
						<p key={note} className="bk-help">
							{note}
						</p>
					))}
				</>
			)}
		</div>
	);
}
