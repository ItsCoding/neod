import { VOLUME_FILES, type VolumeFileEntry } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatSize, formatWhen } from "@/features/docker/format";
import { startDownload } from "@/features/files/useDownload";
import { errorText } from "@/features/settings/format";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";

const joinPath = (dir: string, name: string) =>
	dir === "/" ? `/${name}` : `${dir}/${name}`;

/** The folders of a path from the volume's top, each with the path that opens it. */
function crumbsOf(path: string): { name: string; path: string }[] {
	const parts = path === "/" ? [] : path.slice(1).split("/");
	const crumbs: { name: string; path: string }[] = [];
	for (const part of parts)
		crumbs.push({
			name: part,
			path: joinPath(crumbs.at(-1)?.path ?? "/", part),
		});
	return crumbs;
}

/**
 * Looks into a Docker volume, read only. A throwaway container on the host reads one folder at a time (links are shown, never
 * followed); a file is downloaded through a one-time link. A name that looks like a secret asks for a fresh login first.
 */
export function VolumeBrowserDialog({
	volume,
	onClose,
}: {
	volume: string;
	onClose: () => void;
}) {
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const timeZone = useHostInfo().data?.timeZone;
	const [path, setPath] = useState("/");
	const [busy, setBusy] = useState<string | null>(null);
	const listing = useQuery({
		queryKey: ["docker", "volume-files", volume, path],
		queryFn: () =>
			retryAfterConfirm(() =>
				trpcClient.docker.volumes.files.list.query({ volume, path }),
			),
		retry: false,
		// a folder is read by a container: not again on every focus
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});

	const download = async (entry: VolumeFileEntry) => {
		const target = joinPath(path, entry.name);
		setBusy(entry.name);
		try {
			const prepared = await retryAfterConfirm(() =>
				trpcClient.docker.volumes.files.prepareDownload.mutate({
					volume,
					path: target,
				}),
			);
			startDownload(
				`${VOLUME_FILES.DOWNLOAD_PATH}?ticket=${encodeURIComponent(prepared.ticket)}`,
			);
		} catch (error) {
			toast.error("Could not download that", error);
		} finally {
			setBusy(null);
		}
	};

	const entries = [...(listing.data?.entries ?? [])].sort(
		(a, b) =>
			Number(b.type === "dir") - Number(a.type === "dir") ||
			a.name.localeCompare(b.name),
	);
	const crumbs = crumbsOf(path);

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
				<nav className="dkr-vf-crumbs" aria-label="Path in the volume">
					<ol>
						<li>
							<button
								type="button"
								aria-current={path === "/" ? "page" : undefined}
								onClick={() => setPath("/")}
							>
								{volume}
							</button>
						</li>
						{crumbs.map((crumb, index) => (
							<li key={crumb.path}>
								<Icon name="chevron-right" size="xs" />
								<button
									type="button"
									aria-current={
										index === crumbs.length - 1 ? "page" : undefined
									}
									onClick={() => setPath(crumb.path)}
								>
									{crumb.name}
								</button>
							</li>
						))}
					</ol>
				</nav>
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
														name={entry.secret ? "key" : "file-text"}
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
														<Badge kind="warn">Asks for a fresh login</Badge>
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
													loading={busy === entry.name}
													disabled={busy !== null}
													aria-label={`Download ${entry.name}`}
													onClick={() => void download(entry)}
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
				{listing.data?.truncated ? (
					<p className="muted">
						Only the first {VOLUME_FILES.LIST_MAX_ENTRIES.toLocaleString()}{" "}
						entries are shown.
					</p>
				) : null}
				{listing.data && listing.data.unshown > 0 ? (
					<p className="muted">
						{listing.data.unshown}{" "}
						{listing.data.unshown === 1 ? "entry has" : "entries have"} a name
						that cannot be shown here.
					</p>
				) : null}
			</div>
		</Dialog>
	);
}
