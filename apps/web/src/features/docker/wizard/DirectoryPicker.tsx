import { NormalisedAbsolutePath, type PathEntry } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Badge, Chip } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { formatSize } from "@/features/docker/format";
import { useDockerFeatures } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { FolderRows } from "@/features/files/parts/FolderRows";
import { PathCrumbs } from "@/features/files/parts/PathCrumbs";
import { trpcClient } from "@/lib/trpc";

/** `stacks.paths.browse` for one folder; disabled for text that is not an absolute normalised path. */
export function useDirListing(dir: string) {
	const valid = NormalisedAbsolutePath.safeParse(dir).success;
	return useQuery({
		queryKey: ["docker", "browse", dir],
		queryFn: (): Promise<PathEntry[]> =>
			trpcClient.stacks.paths.browse.query({ dir }),
		enabled: valid && dir !== "/",
		retry: false,
	});
}

/** The compose file in a folder listing, if any. */
export const composeFileIn = (entries: PathEntry[] | undefined) =>
	entries?.find((e) => !e.dir && e.composeFile)?.composeFile ?? null;

const join = (dir: string, name: string) =>
	dir === "/" ? `/${name}` : `${dir}/${name}`;

/** A folder browser over the host's file system (read-only). Picks the folder itself, not a file. */
export function DirectoryPicker({
	open,
	onOpenChange,
	start,
	onPick,
	requireCompose = true,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	start: string;
	onPick: (dir: string) => void;
	requireCompose?: boolean;
}) {
	const features = useDockerFeatures();
	const roots: { path: string; icon: IconName }[] = [
		{ path: "/srv/stacks", icon: "folder" },
		...(features.nas
			? [{ path: "/mnt/neo", icon: "hard-drive" as const }]
			: []),
	];
	const [cwd, setCwd] = useState(start || "/srv/stacks");
	const listing = useDirListing(cwd);
	const entries = listing.data ?? [];
	const compose = composeFileIn(listing.data);
	const segments = cwd.split("/").filter(Boolean);
	const parent = `/${segments.slice(0, -1).join("/")}`;
	const pickable = !requireCompose || compose !== null;

	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title="Choose a folder"
			subtitle="Browsing the host file system (read-only)"
			icon="folder"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={() => onOpenChange(false)}>Cancel</Button>
					<Button
						variant="primary"
						disabled={!pickable}
						onClick={() => {
							onPick(cwd);
							onOpenChange(false);
						}}
					>
						Select {segments.at(-1) ?? "/"}
					</Button>
				</>
			}
		>
			<div className="dkr-roots">
				{roots.map((r) => (
					<Chip
						key={r.path}
						icon={r.icon}
						pressed={cwd === r.path || cwd.startsWith(`${r.path}/`)}
						onClick={() => setCwd(r.path)}
					>
						{r.path}
					</Chip>
				))}
			</div>
			<div className="fb-pick mt12">
				<div className="fb-pick-bar">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="arrow-up"
						aria-label="Parent folder"
						disabled={cwd === "/"}
						onClick={() => setCwd(parent)}
					/>
					{/* from the segments: the start may be typed text with a trailing or doubled slash */}
					<PathCrumbs
						path={`/${segments.join("/")}`}
						label="Path"
						currentPage
						onOpen={setCwd}
					/>
				</div>
				<FolderRows
					folders={entries.map((e) =>
						e.dir
							? { name: e.name }
							: {
									name: e.name,
									file: true,
									size: formatSize(e.sizeBytes),
									badge: e.composeFile ? (
										<Badge kind="info" sq>
											compose
										</Badge>
									) : undefined,
								},
					)}
					state={
						listing.isError ? "error" : listing.isLoading ? "loading" : "ready"
					}
					error={
						listing.isError ? (
							<span role="alert">
								{messageOf(listing.error, "Cannot read this folder")}
							</span>
						) : undefined
					}
					// nothing is asked for at "/" (or for text that is no path), so nothing is called empty there
					emptyText={listing.isPending ? "" : "This folder is empty"}
					onOpen={(name) => setCwd(join(cwd, name))}
				/>
			</div>
			{compose ? (
				<div className="dkr-found mt12">
					<Icon name="check-circle" size="sm" />
					<span>
						<b>{compose}</b> found
					</span>
				</div>
			) : requireCompose && !listing.isPending ? (
				<div className="dkr-found is-warn mt12">
					<Icon name="alert-triangle" size="sm" />
					<span>No docker-compose.yml or compose.yaml in this folder</span>
				</div>
			) : null}
			<p className="help mt12">
				Folders with a compose file are chosen by opening them. Pick the folder
				itself, not the file.
			</p>
		</Dialog>
	);
}
