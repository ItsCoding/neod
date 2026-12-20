import type { MountName, NasEntry } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { formatBytes } from "@/features/machines/format";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";

const parentOf = (rel: string): string =>
	rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";

/**
 * The folders and image files below one share, one level at a time. `rel` is the folder shown (empty = the share
 * itself). With `onPick` it offers "Use this folder"; without, it only browses.
 */
export function FolderPicker({
	mount,
	rel,
	onRel,
	onPick,
	picking,
	via = "storage",
}: {
	mount: MountName;
	rel: string;
	onRel: (rel: string) => void;
	onPick?: (rel: string) => void;
	picking?: boolean;
	/** Which door to the share: Settings > Storage, or the image library (needs only the NAS feature). */
	via?: "storage" | "iso";
}) {
	const entries = useQuery({
		queryKey: ["storage", "browse", via, mount, rel],
		queryFn: () =>
			via === "iso"
				? trpcClient.iso.nas.browse.query({ name: mount, rel })
				: trpcClient.storage.mounts.browse.query({ name: mount, rel }),
		retry: false,
	});
	const folders = (entries.data ?? []).filter((e: NasEntry) => e.dir);
	const images = (entries.data ?? []).filter((e: NasEntry) => !e.dir);
	return (
		<div className="stack-8">
			<div className="row between wrap-f g8">
				<code className="mono">
					/mnt/neo/{mount}
					{rel ? `/${rel}` : ""}
				</code>
				<div className="row g8">
					{rel !== "" ? (
						<Button size="sm" onClick={() => onRel(parentOf(rel))}>
							Up
						</Button>
					) : null}
					{onPick ? (
						<Button
							size="sm"
							variant="primary"
							disabled={picking || entries.isError}
							onClick={() => onPick(rel)}
						>
							Use this folder
						</Button>
					) : null}
				</div>
			</div>
			{entries.isError ? (
				<Banner kind="error" title="Cannot open this folder">
					{errorText(entries.error)}
				</Banner>
			) : null}
			<ul className="list" aria-label="Folders">
				{folders.map((f: NasEntry) => (
					<li key={f.name}>
						<Button
							variant="ghost"
							size="sm"
							icon="folder"
							onClick={() => onRel(rel ? `${rel}/${f.name}` : f.name)}
						>
							{f.name}
						</Button>
					</li>
				))}
			</ul>
			{entries.isSuccess && folders.length === 0 ? (
				<p className="dim t12">No folders here.</p>
			) : null}
			{images.length > 0 ? (
				<ul className="list" aria-label="Image files">
					{images.map((i: NasEntry) => (
						<li key={i.name} className="row between g8">
							<span className="mono">{i.name}</span>
							<span className="dim t12">{formatBytes(i.sizeBytes ?? 0)}</span>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}
