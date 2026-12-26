import type { StackDetail } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { stackHref } from "@/features/docker/format";
import { filesStatusKey, useFilesStatus } from "@/features/docker/queries";
import { DeployDialog } from "@/features/docker/stack/DeployDialog";
import { useFilesApi } from "@/features/files/client";
import { type Decoration, FilesBrowser } from "@/features/files/FilesBrowser";
import { isWithin } from "@/features/files/paths";
import { errorText } from "@/features/settings/format";
import { useKeepMounted } from "@/lib/window";

export const GIT_NOTE =
	"Files come from the repository and are replaced on each deploy.";
const LIVE_DATA = "live data, not versioned";

const trimSlashes = (path: string) =>
	path.length > 1 ? path.replace(/\/+$/, "") : path;

/** A path of the stack's project folder as the browser sees it (`root` stands for the project folder), or null outside it. */
function mapPath(
	path: string,
	projectDir: string,
	root: string,
): string | null {
	const from = trimSlashes(path);
	const base = trimSlashes(projectDir);
	if (from === base) return root;
	return from.startsWith(`${base}/`)
		? `${root}${from.slice(base.length)}`
		: null;
}

const filesChangedText = (count: number, rev: number | null) =>
	`${count} ${count === 1 ? "file" : "files"} changed since ${rev === null ? "the last deploy" : `r${rev}`} was deployed`;

/**
 * The files of a stack: the Files app's browser locked to the stack's folder. An inline stack is writable and has a
 * snapshot per deploy (a banner says how many files changed since the deployed revision); a git stack is read-only; a
 * directory stack follows the Files app's own rules for its folder. compose.yaml is read-only here (the Compose tab owns
 * it), and bind-mounted paths carry a badge because the snapshot leaves them out.
 */
export function FilesTab({ stack }: { stack: StackDetail }) {
	const api = useFilesApi();
	const queryClient = useQueryClient();
	const inline = stack.source === "inline";
	const git = stack.source === "git";
	const [redeploy, setRedeploy] = useState(false);
	const [dirty, setDirty] = useState(false);
	const [uploading, setUploading] = useState(false);
	useKeepMounted(dirty || uploading);
	const home = useQuery({
		queryKey: api.homeKey,
		queryFn: api.home,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
	});
	const status = useFilesStatus(stack.name, inline);
	const refreshStatus = useCallback(
		() =>
			void queryClient.invalidateQueries({
				queryKey: filesStatusKey(stack.name),
			}),
		[queryClient, stack.name],
	);

	// An inline or git stack lives in the Stacks place under its name (not at `projectDir`: the Files app may see the
	// place at another path); a directory stack's folder is wherever its source says.
	const place = home.data?.places.find((p) => p.id === "stacks");
	const root =
		stack.source === "directory"
			? stack.projectDir
			: place?.available
				? `${trimSlashes(place.path)}/${stack.name}`
				: null;

	const decorate = useMemo(() => {
		if (root === null) return undefined;
		const live = inline
			? stack.services
					.flatMap((s) => s.mounts)
					.filter((m) => m.kind === "bind" && m.source !== null)
					.map((m) => mapPath(m.source as string, stack.projectDir, root))
					.filter((p): p is string => p !== null)
			: [];
		const compose = git
			? null
			: mapPath(stack.composeFile, stack.projectDir, root);
		return (path: string): Decoration | null => {
			const badge = live.some((l) => isWithin(path, l)) ? LIVE_DATA : undefined;
			const own =
				path === compose
					? {
							readOnly: true,
							note: (
								<>
									Edit it in the{" "}
									<NavLink href={stackHref(stack.name, "compose")}>
										Compose tab
									</NavLink>
									.
								</>
							),
						}
					: undefined;
			return badge || own ? { badge, ...own } : null;
		};
	}, [
		root,
		inline,
		git,
		stack.services,
		stack.projectDir,
		stack.composeFile,
		stack.name,
	]);

	if (home.isPending) {
		return (
			<div className="dkr-files" aria-busy="true">
				<Skeleton lines={7} />
			</div>
		);
	}
	if (home.isLoadingError) {
		return (
			<Empty
				icon="alert-circle"
				title="Cannot open the files"
				text={errorText(home.error)}
				actions={
					<Button icon="refresh" onClick={() => void home.refetch()}>
						Try again
					</Button>
				}
			/>
		);
	}
	if (root === null) {
		return (
			<Empty
				icon="folder"
				title="The Stacks folder is not available"
				text="The Files app cannot reach the folder that holds the stacks, so the files of this stack cannot be shown."
			/>
		);
	}

	const state = status.data;
	const banner =
		inline && state?.state === "changed" ? (
			<Banner
				kind="warn"
				action={
					<Button size="sm" onClick={() => setRedeploy(true)}>
						Redeploy
					</Button>
				}
			>
				{filesChangedText(state.changed, state.deployedRev)}
			</Banner>
		) : inline && state?.state === "unavailable" ? (
			<Banner kind="info">
				{`Changes to the files could not be checked${state.note ? `: ${state.note}` : "."}`}
			</Banner>
		) : undefined;

	return (
		<>
			<div className="dkr-files">
				<FilesBrowser
					root={root}
					rootLabel={stack.name}
					readOnly={git}
					readOnlyNote={git ? GIT_NOTE : undefined}
					decorate={decorate}
					banner={banner}
					onChanged={inline ? refreshStatus : undefined}
					onDirtyChange={setDirty}
					onUploadingChange={setUploading}
				/>
			</div>
			{redeploy ? (
				<DeployDialog
					name={stack.name}
					open
					onOpenChange={(open) => {
						if (!open) {
							setRedeploy(false);
							refreshStatus();
						}
					}}
					onDeployed={refreshStatus}
				/>
			) : null}
		</>
	);
}
