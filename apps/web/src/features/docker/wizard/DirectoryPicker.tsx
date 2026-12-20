import { NormalisedAbsolutePath, type PathEntry } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Badge, Chip } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Tile } from "@/components/ui/table";
import { formatSize } from "@/features/docker/format";
import { useDockerFeatures } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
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
			<nav className="dkr-crumbs" aria-label="Path">
				<button type="button" onClick={() => setCwd("/")}>
					<Icon name="server" size="sm" />
					<span className="sr-only">root</span>
				</button>
				{segments.map((seg, i) => (
					<span key={segments.slice(0, i + 1).join("/")} className="row">
						<span className="sep">/</span>
						<button
							type="button"
							aria-current={i === segments.length - 1 ? "page" : undefined}
							onClick={() => setCwd(`/${segments.slice(0, i + 1).join("/")}`)}
						>
							{seg}
						</button>
					</span>
				))}
			</nav>
			<div className="card tbl-card mt12">
				<div className="list dkr-fslist">
					{cwd !== "/" ? (
						<button
							type="button"
							className="lrow dkr-fsrow"
							onClick={() => setCwd(parent)}
						>
							<Tile icon="arrow-up" />
							<div className="name-2">
								<b className="mono">..</b>
								<span>Parent folder</span>
							</div>
						</button>
					) : null}
					{listing.isError ? (
						<div className="dkr-fsempty">
							<Icon name="alert-triangle" />
							<span>{messageOf(listing.error, "Cannot read this folder")}</span>
						</div>
					) : entries.length === 0 && !listing.isPending ? (
						<div className="dkr-fsempty">
							<Icon name="folder" />
							<span>This folder is empty</span>
						</div>
					) : (
						entries.map((e) =>
							e.dir ? (
								<button
									type="button"
									key={e.name}
									className="lrow dkr-fsrow"
									onClick={() => setCwd(join(cwd, e.name))}
								>
									<Tile icon="folder" />
									<div className="name-2">
										<b className="mono">{e.name}/</b>
									</div>
									<span className="lrow-chev">
										<Icon name="chevron-right" />
									</span>
								</button>
							) : (
								<div key={e.name} className="lrow dkr-fsrow is-file">
									<Tile icon="file-text" />
									<div className="name-2">
										<b className="mono">{e.name}</b>
										<span>{formatSize(e.sizeBytes)}</span>
									</div>
									{e.composeFile ? (
										<Badge kind="info" sq>
											compose
										</Badge>
									) : null}
								</div>
							),
						)
					)}
				</div>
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
