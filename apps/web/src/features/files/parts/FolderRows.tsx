import { Icon } from "@/components/icons";
import { Skeleton } from "@/components/ui/empty";
import "../files.css";

export interface FolderRow {
	name: string;
	/** It cannot be opened (`title` says why). */
	disabled?: boolean;
	/** The tip of the row (its full path, say). */
	title?: string;
}

/** The folders to pick from, one level at a time: a click on one opens it. */
export function FolderRows({
	folders,
	state,
	error,
	emptyText,
	onOpen,
}: {
	folders: readonly FolderRow[];
	state: "loading" | "error" | "ready";
	/** Why the folder cannot be listed (`state` "error"). */
	error?: string;
	/** What a folder without folders says. */
	emptyText: string;
	onOpen: (name: string) => void;
}) {
	return (
		<div className="fb-pick-list" aria-busy={state === "loading"}>
			{state === "loading" ? (
				<Skeleton lines={4} />
			) : state === "error" ? (
				<p className="fb-note">{error}</p>
			) : folders.length === 0 ? (
				<p className="fb-note">{emptyText}</p>
			) : (
				<ul>
					{folders.map((folder) => (
						<li key={folder.name}>
							<button
								type="button"
								className="fb-pick-item"
								disabled={folder.disabled}
								title={folder.title}
								onClick={() => onOpen(folder.name)}
							>
								<Icon name="folder" size="sm" />
								<span>{folder.name}</span>
							</button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
