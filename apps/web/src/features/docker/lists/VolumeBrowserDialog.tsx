import { useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty } from "@/components/ui/empty";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatSize, formatWhen } from "@/features/docker/format";
import { iconOf } from "@/features/files/entry-icon";
import { PathCrumbs } from "@/features/files/parts/PathCrumbs";
import {
	joinPath,
	ListingNotes,
	useVolumeDownload,
	useVolumeListing,
} from "@/features/files/volumes/VolumeFolder";
import { errorText } from "@/features/settings/format";
import { useHostInfo } from "@/lib/host";

/**
 * Looks into a Docker volume, read only. A throwaway container on the host reads one folder at a time (links are shown, never
 * followed); a file is downloaded through a one-time link.
 */
export function VolumeBrowserDialog({
	volume,
	onClose,
}: {
	volume: string;
	onClose: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const timeZone = useHostInfo().data?.timeZone;
	const [path, setPath] = useState("/");
	const listing = useVolumeListing(volume, path, retryAfterConfirm);
	const { busy, download } = useVolumeDownload(volume, retryAfterConfirm);

	const entries = [...(listing.data?.entries ?? [])].sort(
		(a, b) =>
			Number(b.type === "dir") - Number(a.type === "dir") ||
			a.name.localeCompare(b.name),
	);

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Files in ${volume}`}
			subtitle="Read only. Opening a volume and every download are written to the audit log."
			icon="folder"
			size="lg"
			footer={<Button onClick={onClose}>Close</Button>}
		>
			<div className="stack-12 dkr-vf">
				<div className="fb-pick">
					<PathCrumbs
						path={path}
						root="/"
						rootLabel={volume}
						label="Path in the volume"
						currentPage
						onOpen={setPath}
					/>
				</div>
				{listing.isError ? (
					<Banner
						kind="error"
						title="This folder could not be read"
						action={
							<Button size="sm" onClick={() => void listing.refetch()}>
								Try again
							</Button>
						}
					>
						{errorText(listing.error)}
					</Banner>
				) : listing.isPending ? (
					<p className="muted" role="status">
						Reading the folder…
					</p>
				) : entries.length === 0 ? (
					<Empty
						title="Nothing here"
						text={
							path === "/" ? "This volume is empty." : "This folder is empty."
						}
					/>
				) : (
					<div className="dkr-vf-scroll">
						<table className="dkr-vf-table">
							<thead>
								<tr>
									<th>Name</th>
									<th className="num">Size</th>
									<th>Modified</th>
									<th>
										<span className="sr-only">Actions</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{entries.map((entry) => (
									<tr key={entry.name}>
										<td>
											{entry.type === "dir" ? (
												<button
													type="button"
													className="dkr-vf-open"
													onClick={() => setPath(joinPath(path, entry.name))}
												>
													<Icon name="folder" size="sm" />
													<span title={entry.name}>{entry.name}</span>
												</button>
											) : (
												<span className="dkr-vf-file">
													<Icon
														name={
															entry.secret
																? "key"
																: iconOf({
																		type:
																			entry.type === "link"
																				? "symlink"
																				: entry.type,
																	})
														}
														size="sm"
													/>
													<span title={entry.name}>{entry.name}</span>
													{entry.type === "link" ? (
														<Badge kind="neutral">Link, not followed</Badge>
													) : null}
													{entry.type === "other" ? (
														<Badge kind="neutral">Special file</Badge>
													) : null}
													{entry.secret ? (
														<Badge kind="warn">May hold a secret</Badge>
													) : null}
												</span>
											)}
										</td>
										<td className="num mono">
											{entry.type === "file" ? formatSize(entry.size) : ""}
										</td>
										<td className="dim">
											{formatWhen(entry.mtime, Date.now(), timeZone)}
										</td>
										<td className="r">
											{entry.type === "file" ? (
												<Button
													size="sm"
													icon="download"
													loading={busy === joinPath(path, entry.name)}
													disabled={busy !== null}
													aria-label={`Download ${entry.name}`}
													onClick={() =>
														void download(joinPath(path, entry.name))
													}
												>
													Download
												</Button>
											) : null}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				)}
				<ListingNotes listing={listing.data} className="muted" />
			</div>
		</Dialog>
	);
}
