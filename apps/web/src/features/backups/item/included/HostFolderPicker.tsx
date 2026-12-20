import { hostPathProblem } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { baseName, joinPath, parentOf } from "@/features/files/paths";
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
				<div className="row between wrap-f g8">
					<code className="mono bk-help">{shown}</code>
					{shown !== "/" ? (
						<Button
							size="sm"
							onClick={() => {
								setDir(parentOf(shown));
								setTyped(undefined);
							}}
						>
							Up
						</Button>
					) : null}
				</div>
				{listing.isError ? (
					<Banner kind="warn" title="Cannot list this folder">
						{errorText(listing.error)} You can still type the path above.
					</Banner>
				) : (
					<div className="bk-pl">
						{listing.isPending ? (
							<div className="bk-f-empty">Reading the folder…</div>
						) : folders.length === 0 ? (
							<div className="bk-f-empty">There are no folders in here.</div>
						) : (
							folders.map((folder) => (
								<button
									type="button"
									key={folder.name}
									className="bk-pl-row"
									onClick={() => {
										setDir(joinPath(shown, folder.name));
										setTyped(undefined);
									}}
								>
									<Icon name="folder" size="sm" />
									<span>{baseName(joinPath(shown, folder.name))}</span>
								</button>
							))
						)}
					</div>
				)}
			</div>
		</Dialog>
	);
}
