import type { FilePlace } from "@neo/shared";
import { type FormEvent, type ReactNode, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/fields";
import { Menu } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import type { FilesLayout } from "../layout";
import { parentOf } from "../paths";
import { placeOf } from "../places";
import { type CrumbDrag, PathCrumbs } from "./PathCrumbs";

/** The bar above the list: where the folder is, and what can be done with it. */
export function FilesToolbar({
	layout,
	hidden,
	paneLabel,
	places,
	current,
	root,
	rootLabel,
	onOpen,
	onRefresh,
	crumbDrag,
	typing,
	onType,
	onSubmitTyped,
	onShowTree,
	folderActions,
	showHidden,
	onShowHidden,
	onOpenInTerminal,
	barExtra,
	frozen,
	readOnly,
	failed,
	selectMode,
	onToggleSelect,
	onNew,
	onUploadFiles,
	onUploadFolder,
}: {
	layout: FilesLayout;
	/** An open file is a screen of its own: the bar stays mounted, out of sight. */
	hidden: boolean;
	/** Which pane of a split window this is. */
	paneLabel?: string;
	places: readonly FilePlace[];
	/** The folder shown, once known. */
	current: string | undefined;
	/** The folder the browser is locked to, and its name. */
	root?: string;
	rootLabel?: string;
	onOpen: (path: string) => void;
	onRefresh: (path: string) => void;
	/** Rows dragged onto a crumb. */
	crumbDrag?: CrumbDrag;
	/** The path being typed, or null while the crumbs are shown. */
	typing: string | null;
	onType: (value: string | null) => void;
	onSubmitTyped: (event: FormEvent) => void;
	onShowTree: () => void;
	/** The folder's actions are offered (no file is open in the editor). */
	folderActions: boolean;
	showHidden: boolean;
	onShowHidden: (show: boolean) => void;
	onOpenInTerminal?: (path: string) => void;
	/** More buttons of the host page. */
	barExtra?: ReactNode;
	/** A read-only browser: nothing that changes is offered. */
	frozen: boolean;
	/** Changes are refused (`frozen`, or a session that only watches). */
	readOnly: boolean;
	/** The folder could not be listed. */
	failed: boolean;
	selectMode: boolean;
	onToggleSelect: () => void;
	onNew: (type: "file" | "dir") => void;
	onUploadFiles: (files: File[], dir: string) => void;
	onUploadFolder: (files: File[], dir: string) => void;
}) {
	const picker = useRef<HTMLInputElement>(null);
	const folderPicker = useRef<HTMLInputElement>(null);
	// A narrow app frame (there the uploads are a bar, too).
	const compact = layout.tray === "bar";
	// A pane of a split window is narrow: its rare actions are one menu.
	const inSplit = layout.toolbar === "split";
	const uploadBlocked = !current || failed || readOnly;
	return (
		<div className="fb-bar" hidden={hidden}>
			{paneLabel ? <span className="fb-pane-tag">{paneLabel}</span> : null}
			{places.length > 1 && root === undefined && layout.tree === "side" ? (
				<Select
					aria-label="Place"
					value={placeOf(current, places)?.id ?? ""}
					options={places.map((p) => ({
						value: p.id,
						label: p.label,
						disabled: !p.available,
					}))}
					onChange={(event) => {
						const place = places.find((p) => p.id === event.target.value);
						if (place) onOpen(place.path);
					}}
				/>
			) : null}
			<Tip text="Parent folder">
				<Button
					variant="ghost"
					size="sm"
					iconOnly
					icon="arrow-up"
					aria-label="Parent folder"
					disabled={!current || current === "/" || current === root}
					onClick={() => current && onOpen(parentOf(current))}
				/>
			</Tip>
			<Tip text="Refresh">
				<Button
					variant="ghost"
					size="sm"
					iconOnly
					icon="refresh"
					aria-label="Refresh"
					disabled={!current}
					onClick={() => current && onRefresh(current)}
				/>
			</Tip>
			{typing !== null ? (
				<form className="fb-addr" onSubmit={onSubmitTyped}>
					<Input
						aria-label="Go to path"
						mono
						autoFocus
						value={typing}
						onChange={(e) => onType(e.target.value)}
						onKeyDown={(e) => e.key === "Escape" && onType(null)}
						onBlur={() => onType(null)}
						placeholder="/path/to/folder or ~"
					/>
				</form>
			) : (
				<>
					{current ? (
						<PathCrumbs
							path={current}
							root={root}
							rootLabel={rootLabel}
							label="Path"
							currentPage
							onOpen={onOpen}
							drag={crumbDrag}
						/>
					) : (
						<span className="grow" />
					)}
					<Tip text="Type a path">
						<Button
							variant="ghost"
							size="sm"
							iconOnly
							icon="edit"
							aria-label="Type a path"
							disabled={!current}
							onClick={() => onType(current ?? "")}
						/>
					</Tip>
				</>
			)}
			{layout.tree === "sheet" ? (
				<Tip text="Folder tree">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="layers"
						aria-label="Folder tree"
						aria-haspopup="dialog"
						onClick={onShowTree}
					/>
				</Tip>
			) : null}
			{folderActions ? (
				<Tip text={showHidden ? "Hide hidden files" : "Show hidden files"}>
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon={showHidden ? "eye" : "eye-off"}
						aria-label="Show hidden files"
						aria-pressed={showHidden}
						title={compact ? "Show hidden files" : undefined}
						onClick={() => onShowHidden(!showHidden)}
					/>
				</Tip>
			) : null}
			{onOpenInTerminal && current ? (
				<Tip text="Open this folder in the terminal">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="terminal"
						aria-label="Open this folder in the terminal"
						title={compact ? "Open this folder in the terminal" : undefined}
						onClick={() => onOpenInTerminal(current)}
					/>
				</Tip>
			) : null}
			{barExtra}
			{frozen || !folderActions ? null : (
				<Menu
					align="end"
					label="New"
					items={[
						{
							label: "New file",
							icon: "file-text",
							onSelect: () => onNew("file"),
						},
						{
							label: "New folder",
							icon: "folder",
							onSelect: () => onNew("dir"),
						},
						// The rare one of the upload buttons lives here where the bar is narrow.
						...(compact && !inSplit
							? [
									{
										label: "Upload folder",
										icon: "folder" as const,
										disabled: uploadBlocked,
										onSelect: () => folderPicker.current?.click(),
									},
								]
							: []),
					]}
					trigger={
						<Button
							size="sm"
							icon="plus"
							disabled={uploadBlocked}
							aria-label="New"
						>
							New
						</Button>
					}
				/>
			)}
			{folderActions && !inSplit ? (
				<Tip text="Tick items to download, move, copy or delete several at once">
					<Button
						size="sm"
						variant={selectMode ? "primary" : undefined}
						icon="check-circle"
						aria-pressed={selectMode}
						disabled={!current || failed}
						onClick={onToggleSelect}
					>
						Select
					</Button>
				</Tip>
			) : null}
			{frozen || !folderActions || inSplit ? null : (
				<>
					<Button
						size="sm"
						icon="upload"
						disabled={uploadBlocked}
						disabledReason={
							readOnly ? "Take the session over to upload" : undefined
						}
						onClick={() => picker.current?.click()}
					>
						Upload
					</Button>
					{compact ? null : (
						<Button
							size="sm"
							icon="folder"
							disabled={uploadBlocked}
							disabledReason={
								readOnly ? "Take the session over to upload" : undefined
							}
							onClick={() => folderPicker.current?.click()}
						>
							Upload folder
						</Button>
					)}
				</>
			)}
			{inSplit && folderActions ? (
				// A split pane is narrow: what is not "New" is one row of one menu (the labels say what each does).
				<Menu
					align="end"
					label="More"
					items={[
						{
							label: selectMode ? "Stop selecting" : "Select items",
							icon: "check-circle",
							disabled: !current || failed,
							onSelect: onToggleSelect,
						},
						...(frozen
							? []
							: [
									{
										label: "Upload files",
										icon: "upload" as const,
										disabled: uploadBlocked,
										onSelect: () => picker.current?.click(),
									},
									{
										label: "Upload folder",
										icon: "folder" as const,
										disabled: uploadBlocked,
										onSelect: () => folderPicker.current?.click(),
									},
								]),
					]}
					trigger={
						<Button
							size="sm"
							variant="ghost"
							iconOnly
							icon="more-horizontal"
							aria-label="More actions"
						/>
					}
				/>
			) : null}
			<input
				ref={folderPicker}
				type="file"
				multiple
				hidden
				// biome-ignore lint/suspicious/noExplicitAny: webkitdirectory is not among React's input attributes
				{...({ webkitdirectory: "" } as any)}
				aria-label="Choose a folder to upload"
				data-testid="fb-folder-picker"
				onChange={(event) => {
					if (current && event.target.files)
						onUploadFolder([...event.target.files], current);
					event.target.value = "";
				}}
			/>
			<input
				ref={picker}
				type="file"
				multiple
				hidden
				aria-label="Choose files to upload"
				data-testid="fb-picker"
				onChange={(event) => {
					if (current && event.target.files)
						onUploadFiles([...event.target.files], current);
					event.target.value = "";
				}}
			/>
		</div>
	);
}
