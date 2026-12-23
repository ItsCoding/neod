import type { MountName, NasEntry } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { FolderRows } from "@/features/files/parts/FolderRows";
import { PathCrumbs } from "@/features/files/parts/PathCrumbs";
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
	const share = `/mnt/neo/${mount}`;
	return (
		// in the image library the picker stands in a form, which must keep its buttons in view
		<div className={via === "iso" ? "fb-pick is-fit" : "fb-pick"}>
			<div className="fb-pick-bar">
				<Button
					variant="ghost"
					size="sm"
					iconOnly
					icon="arrow-up"
					aria-label="Parent folder"
					disabled={rel === ""}
					onClick={() => onRel(parentOf(rel))}
				/>
				<PathCrumbs
					path={rel ? `${share}/${rel}` : share}
					root={share}
					rootLabel={share}
					label="Path"
					onOpen={(path) => onRel(path.slice(share.length + 1))}
				/>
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
			<FolderRows
				label="Folders and images"
				folders={[
					...folders.map((f: NasEntry) => ({ name: f.name })),
					...images.map((i: NasEntry) => ({
						name: i.name,
						file: true,
						size: formatBytes(i.sizeBytes ?? 0),
					})),
				]}
				state={
					entries.isPending ? "loading" : entries.isError ? "error" : "ready"
				}
				error={
					entries.isError ? (
						<span role="alert">
							<b>Cannot open this folder</b>
							<br />
							{errorText(entries.error)}
						</span>
					) : undefined
				}
				emptyText="No folders here."
				onOpen={(name) => onRel(rel ? `${rel}/${name}` : name)}
			/>
			{/* the rows are not empty then, but there is still no folder to open */}
			{folders.length === 0 && images.length > 0 ? (
				<p className="dim t12">No folders here.</p>
			) : null}
		</div>
	);
}
