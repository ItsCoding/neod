import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Skeleton } from "@/components/ui/empty";
import { Checkbox } from "@/components/ui/fields";
import "../files.css";

export interface FolderRow {
	name: string;
	/** It cannot be opened (`title` says why). */
	disabled?: boolean;
	/** The tip of the row (its full path, say). */
	title?: string;
	/** A file: it is shown and cannot be chosen. `badge` and `size` stand after its name. */
	file?: boolean;
	badge?: ReactNode;
	size?: string;
	/** A tick box before the folder, for a dialog that picks several. */
	check?: {
		/** What a screen reader calls it. */
		label: string;
		checked: boolean;
		disabled?: boolean;
		title?: string;
		onChange: (checked: boolean) => void;
	};
}

/** The folders to pick from, one level at a time: a click on one opens it. */
export function FolderRows({
	folders,
	state,
	error,
	emptyText,
	label,
	onOpen,
}: {
	/** What a screen reader calls the list. */
	label?: string;
	folders: readonly FolderRow[];
	state: "loading" | "error" | "ready";
	/** Why the folder cannot be listed (`state` "error"). */
	error?: ReactNode;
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
				<ul aria-label={label}>
					{folders.map((folder) => (
						<li
							key={folder.name}
							className={folder.check ? "fb-pick-checked" : undefined}
						>
							{folder.check ? (
								<Checkbox
									label=""
									aria-label={folder.check.label}
									checked={folder.check.checked}
									disabled={folder.check.disabled}
									title={folder.check.title}
									onChange={(event) =>
										folder.check?.onChange(event.target.checked)
									}
								/>
							) : null}
							{folder.file ? (
								<div className="fb-pick-item is-file" title={folder.title}>
									<Icon name="file-text" size="sm" />
									<span>{folder.name}</span>
									<span className="fb-pick-end">
										{folder.badge}
										{folder.size ? <span>{folder.size}</span> : null}
									</span>
								</div>
							) : (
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
							)}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
