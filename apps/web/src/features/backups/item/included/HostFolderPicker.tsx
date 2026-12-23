import { hostPathProblem } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { FolderRows } from "@/features/files/parts/FolderRows";
import { PathCrumbs } from "@/features/files/parts/PathCrumbs";
import { joinPath, parentOf } from "@/features/files/paths";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";

/**
 * Picks a folder of this host, one level at a time (the folders Files shows). The path can also be typed. The server decides again
 * what may be backed up; the rule that says "never" is the same shared one, so the button says why a folder cannot be used.
 */
export function HostFolderPicker({
	title = "Add a folder",
	taken = [],
	onPick,
	onClose,
}: {
	title?: string;
	/** Folders the item has already: they are listed but cannot be added again. */
	taken?: readonly string[];
	onPick: (path: string) => void;
	onClose: () => void;
}) {
	const retry = useRetryAfterConfirm();
	const home = useQuery({
		queryKey: ["backups", "files-home"],
		queryFn: () => retry(() => trpcClient.files.home.query()),
		retry: false,
	});
	const [dir, setDir] = useState<string>();
	const [typed, setTyped] = useState<string>();
	const shown = dir ?? home.data?.home ?? "/";
	const listing = useQuery({
		queryKey: ["backups", "files-list", shown],
		queryFn: () => retry(() => trpcClient.files.list.query({ path: shown })),
		retry: false,
		enabled: dir !== undefined || home.isSuccess || home.isError,
	});
	const folders = (listing.data?.entries ?? [])
		.filter(
			(e) =>
				e.type === "dir" || (e.type === "symlink" && e.link?.kind === "dir"),
		)
		.sort((a, b) => a.name.localeCompare(b.name));
	/** Shows a folder; what was typed gives way to it. */
	const open = (path: string) => {
		setDir(path);
		setTyped(undefined);
	};
	const candidate = typed ?? shown;
	const problem = hostPathProblem(candidate);
	const duplicate = taken.includes(candidate);
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={title}
			subtitle="Folders of this host. A backup reads them, never changes them."
			icon="folder"
			size="md"
			phone="full"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						icon="plus"
						{...(problem
							? { disabledReason: problem }
							: duplicate
								? { disabledReason: "This folder is part of the item already." }
								: {})}
						onClick={() => onPick(candidate)}
					>
						Use this folder
					</Button>
				</>
			}
		>
			<div className="stack-12">
				<Field label="Folder" htmlFor="bk-folder-path">
					<Input
						id="bk-folder-path"
						mono
						value={candidate}
						onChange={(event) => setTyped(event.target.value)}
					/>
				</Field>
				<div className="fb-pick">
					<div className="fb-pick-bar">
						<Button
							variant="ghost"
							size="sm"
							iconOnly
							icon="arrow-up"
							aria-label="Parent folder"
							disabled={shown === "/"}
							onClick={() => open(parentOf(shown))}
						/>
						<PathCrumbs path={shown} label="Path" onOpen={open} />
					</div>
					<FolderRows
						folders={folders.map((folder) => ({ name: folder.name }))}
						state={
							listing.isPending
								? "loading"
								: listing.isError
									? "error"
									: "ready"
						}
						error={
							listing.isError ? (
								<span role="status">
									<b>Cannot list this folder</b>
									<br />
									{errorText(listing.error)} You can still type the path above.
								</span>
							) : undefined
						}
						emptyText="There are no folders in here."
						onOpen={(name) => open(joinPath(shown, name))}
					/>
				</div>
			</div>
		</Dialog>
	);
}
