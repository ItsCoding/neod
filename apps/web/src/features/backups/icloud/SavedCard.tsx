import type { ICloudLastRunView } from "@neo/shared";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Kv, type KvItem } from "@/components/ui/kv";
import { formatBytes, formatDateTime } from "../shell/format";
import {
	albums,
	count,
	files,
	folders,
	namesWords,
	partWords,
	pictures,
	took,
} from "./saved";

/**
 * "What was saved" on the iCloud item's page: what the archive holds after the last run that finished (a complete one or one that
 * left some items out), counted by the worker. A part the summary does not hold is not shown; an older run has none at all.
 */
export function SavedCard({
	lastRun,
	zone,
	onShowSkipped,
}: {
	lastRun: ICloudLastRunView | null;
	zone: string | undefined;
	/** Brings the list of items that could not be saved into view. */
	onShowSkipped?: () => void;
}) {
	if (!lastRun)
		return (
			<div data-testid="bk-icloud-saved">
				<Card title="What was saved">
					<p className="bk-help">
						Nothing has been copied yet. After the first copy this shows what
						the archive holds.
					</p>
				</Card>
			</div>
		);
	const { summary } = lastRun;
	const rows: KvItem[] = [
		{
			k: "When",
			value:
				lastRun.durationMs === undefined
					? formatDateTime(lastRun.at, zone)
					: `${formatDateTime(lastRun.at, zone)} · took ${took(lastRun.durationMs)}`,
		},
		{
			k: "Added",
			value: `${formatBytes(lastRun.bytes)} added in ${files(lastRun.downloaded)}`,
		},
	];
	if (summary?.photos)
		rows.push({ k: "Photos", value: partWords(summary.photos) });
	if (summary?.hidden)
		rows.push({ k: "Hidden photos", value: partWords(summary.hidden) });
	if (summary?.sharedLibrary)
		rows.push({
			k: "Shared Photo Library",
			value: partWords(summary.sharedLibrary),
		});
	if (summary?.sharedAlbums)
		rows.push({
			k: "Shared albums",
			value: `${albums(summary.sharedAlbums.albums)} · ${partWords(summary.sharedAlbums)}`,
		});
	if (summary?.albums)
		rows.push({
			k: "Albums",
			value:
				summary.albums.count === 0 ? (
					"None"
				) : (
					<span className="bk-saved-names">
						{albums(summary.albums.count)}
						{summary.albums.names.length > 0
							? `: ${namesWords(summary.albums.names, summary.albums.count)}`
							: ""}
					</span>
				),
		});
	if (summary?.favorites !== undefined)
		rows.push({ k: "Favorites", value: count(summary.favorites) });
	if (summary?.drive) {
		const drive = summary.drive;
		const more = Math.max(0, drive.topCount - drive.top.length);
		rows.push({
			k: "iCloud Drive",
			value: (
				<span className="bk-saved-drive">
					<span>
						{`${files(drive.files)} in ${folders(drive.folders)} · ${formatBytes(drive.bytes)}`}
						{drive.fresh > 0 ? ` · ${count(drive.fresh)} new` : ""}
					</span>
					{drive.top.length > 0 ? (
						<ul className="bk-saved-folders" aria-label="Drive folders saved">
							{drive.top.map((folder, i) => (
								// two folders can come out with one name once it is cleaned and cut: the place in the list is the key
								// biome-ignore lint/suspicious/noArrayIndexKey: a fixed list that is replaced whole by the next run
								<li key={i}>
									<span className="bk-saved-folder" title={folder.name}>
										{folder.name || "Files at the top level"}
									</span>
									<span className="bk-saved-folder-n">
										{files(folder.files)} · {formatBytes(folder.bytes)}
									</span>
								</li>
							))}
							{more > 0 ? (
								<li className="bk-help">{`+${count(more)} more ${more === 1 ? "folder" : "folders"}`}</li>
							) : null}
						</ul>
					) : null}
				</span>
			),
		});
	}
	if (lastRun.skippedCount > 0)
		rows.push({
			k: "Not saved",
			value: (
				<span className="row wrap-f g8">
					<span>{`${count(lastRun.skippedCount)} ${lastRun.skippedCount === 1 ? "item" : "items"} could not be saved`}</span>
					{onShowSkipped ? (
						<Button size="sm" onClick={onShowSkipped}>
							Show the list
						</Button>
					) : null}
				</span>
			),
		});
	return (
		<div data-testid="bk-icloud-saved">
			<Card title="What was saved">
				<div className="stack-12">
					<Kv compact items={rows} />
					{summary ? null : (
						<p className="bk-help">
							This run did not say what the archive holds. The next run does.
						</p>
					)}
				</div>
			</Card>
		</div>
	);
}
