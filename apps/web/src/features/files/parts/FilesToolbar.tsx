import type { FilePlace } from "@neo/shared";
import { type FocusEvent, type ReactNode, useEffect, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Menu, type MenuItem } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { detectPlatform } from "@/features/desktop/keyboard";
import type { FilesLayout } from "../layout";
import { Mark } from "../Mark";
import { parentOf } from "../paths";
import { groupsOf, PlaceSelect, placeOf } from "../places";
import { type CrumbDrag, PathCrumbs } from "./PathCrumbs";
import "../files.css";

/**
 * The bar above the list: where the folder is, and what can be done with it. Wide, every control is a button. Narrow, it is
 * two rows in the same order (Up, Refresh, path; then New, Upload, More): the rarer controls are items of More. Both forms
 * are one list of elements with fixed places, so a control they share stays the same element when the width changes.
 */
export function FilesToolbar({
	layout,
	hidden,
	paneLabel,
	places,
	grouped,
	current,
	root,
	rootLabel,
	onOpen,
	onRefresh,
	crumbDrag,
	goToField,
	onGoTo,
	mark,
	badge,
	onCopyPath,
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
	/** The places the bar offers to switch between (none where the host offers no switch). */
	places: readonly FilePlace[];
	/** They are this server's own, shown in their groups. */
	grouped: boolean;
	/** The folder shown, once known. */
	current: string | undefined;
	/** The folder the browser is locked to, and its name. */
	root?: string;
	rootLabel?: string;
	onOpen: (path: string) => void;
	onRefresh: (path: string) => void;
	/** Rows dragged onto a crumb. */
	crumbDrag?: CrumbDrag;
	/** The "Go to folder" field, in the place of the path while it is open. */
	goToField: ReactNode;
	onGoTo: () => void;
	/** What the folder shown is, where neod fills it or an app uses it. */
	mark?: { name: string; text: string };
	/** "App" or "System", outside the owner's own places. */
	badge?: string;
	onCopyPath: () => void;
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
	const narrow = layout.toolbar === "narrow";
	const uploadBlocked = !current || failed || readOnly;
	// Select mode has no button of its own in the narrow bar: More wears its pressed look, so a tap on a folder that ticks it
	// is not a surprise.
	const selecting = selectMode && folderActions;
	const switchable = root === undefined && places.length > 1;

	// What an item of More does once the menu is gone: the menu gives the focus back to its button, which would take it out
	// of the path field (`takesFocus` stops that), and a sheet that opens must not meet the menu still closing.
	const afterMenu = useRef<{ run: () => void; takesFocus?: boolean } | null>(
		null,
	);

	// The focus was on a control of the bar (or in a menu of it) that the other form does not have: it goes to where that
	// control went.
	const moreButton = useRef<HTMLButtonElement>(null);
	const selectButton = useRef<HTMLButtonElement>(null);
	const typeButton = useRef<HTMLButtonElement>(null);
	const focused = useRef<Element | null>(null);
	const onFocus = (event: FocusEvent) => {
		focused.current = event.target;
	};
	const onBlur = (event: FocusEvent) => {
		// Without a `relatedTarget` the element may just be going away: only one that is gone keeps its place here. (React
		// sends no events for what it removes itself, and a click on empty space leaves the element where it is.)
		if (event.relatedTarget || (event.target as Element).isConnected)
			focused.current = null;
	};
	useEffect(() => {
		afterMenu.current = null;
		const was = focused.current;
		if (!was || was.isConnected || document.activeElement !== document.body)
			return;
		const to = narrow
			? moreButton.current
			: (selectButton.current ?? typeButton.current);
		to?.focus();
	}, [narrow]);

	const placeItem = (place: FilePlace): MenuItem => ({
		label: place.label,
		// which one is open is said, as the Place select of the wide bar says it
		toggle: true,
		checked: place.id === placeOf(current, places)?.id,
		disabled: !place.available,
		onSelect: () => onOpen(place.path),
	});
	const placeItems: MenuItem[] =
		layout.places === "menu" && switchable
			? [
					{ divider: true },
					...(grouped
						? groupsOf(places).flatMap((group) => [
								{ heading: group.title },
								...group.rows.map(placeItem),
							])
						: [{ heading: "Places" }, ...places.map(placeItem)]),
				]
			: [];
	const mac = detectPlatform() === "mac";
	const keys = (key: string) => `${mac ? "Cmd" : "Ctrl"}+Shift+${key}`;
	// Every control the wide bar has and the narrow bar does not show as a button (New, Upload and the host's stay buttons).
	const moreItems: MenuItem[] = [
		...(folderActions
			? [
					{
						label: selectMode ? "Stop selecting" : "Select items",
						icon: "check-circle" as const,
						disabled: !current || failed,
						onSelect: onToggleSelect,
					},
					{
						label: "Show hidden files",
						icon: showHidden ? ("eye" as const) : ("eye-off" as const),
						toggle: true,
						checked: showHidden,
						onSelect: () => onShowHidden(!showHidden),
					},
				]
			: []),
		...(layout.tree === "sheet"
			? [
					{
						label: "Folder tree",
						icon: "layers" as const,
						onSelect: () => {
							afterMenu.current = { run: onShowTree };
						},
					},
				]
			: []),
		{
			label: "Go to folder…",
			icon: "edit",
			disabled: !current,
			onSelect: () => {
				afterMenu.current = { run: onGoTo, takesFocus: true };
			},
		},
		...(folderActions && !frozen
			? [
					{
						label: "Upload folder",
						icon: "folder" as const,
						disabled: uploadBlocked,
						// in the click itself: a browser opens a file picker for nothing else
						onSelect: () => folderPicker.current?.click(),
					},
				]
			: []),
		...(onOpenInTerminal && current
			? [
					{
						label: "Open this folder in the terminal",
						icon: "terminal" as const,
						onSelect: () => onOpenInTerminal(current),
					},
				]
			: []),
		...placeItems,
	];

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: only notes where the focus is; the events bubble up from the controls inside
		<div
			className={narrow ? "fb-bar is-narrow" : "fb-bar"}
			hidden={hidden}
			onFocus={onFocus}
			onBlur={onBlur}
		>
			{paneLabel ? <span className="fb-pane-tag">{paneLabel}</span> : null}
			{layout.places === "select" && switchable ? (
				<PlaceSelect
					places={places}
					grouped={grouped}
					current={current}
					onOpen={onOpen}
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
			{goToField ?? (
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
					{mark ? <Mark name={mark.name} text={mark.text} /> : null}
					{badge ? (
						<Badge kind="outline" className="fg-kind">
							{badge}
						</Badge>
					) : null}
					{current ? (
						<Tip text="Copy path">
							<Button
								variant="ghost"
								size="sm"
								iconOnly
								icon="copy"
								aria-label="Copy path"
								onClick={onCopyPath}
							/>
						</Tip>
					) : null}
					{narrow ? null : (
						<Tip text={`Go to folder… (${keys("G")})`}>
							<Button
								variant="ghost"
								size="sm"
								iconOnly
								icon="edit"
								aria-label="Go to folder…"
								ref={typeButton}
								disabled={!current}
								onClick={onGoTo}
							/>
						</Tip>
					)}
				</>
			)}
			{!narrow && folderActions ? (
				<Tip
					text={`${showHidden ? "Hide" : "Show"} hidden files (${keys(".")})`}
				>
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon={showHidden ? "eye" : "eye-off"}
						aria-label="Show hidden files"
						aria-pressed={showHidden}
						onClick={() => onShowHidden(!showHidden)}
					/>
				</Tip>
			) : null}
			{!narrow && onOpenInTerminal && current ? (
				<Tip text="Open this folder in the terminal">
					<Button
						variant="ghost"
						size="sm"
						iconOnly
						icon="terminal"
						aria-label="Open this folder in the terminal"
						onClick={() => onOpenInTerminal(current)}
					/>
				</Tip>
			) : null}
			{narrow ? <span className="fb-bar-break" /> : null}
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
			{!narrow && folderActions ? (
				<Tip text="Tick items to download, move, copy or delete several at once">
					<Button
						size="sm"
						variant={selectMode ? "primary" : undefined}
						icon="check-circle"
						aria-pressed={selectMode}
						ref={selectButton}
						disabled={!current || failed}
						onClick={onToggleSelect}
					>
						Select
					</Button>
				</Tip>
			) : null}
			{frozen || !folderActions ? null : (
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
					{narrow ? null : (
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
			{narrow ? (
				<Menu
					align="end"
					label="More"
					items={moreItems}
					onCloseAutoFocus={(event) => {
						const next = afterMenu.current;
						afterMenu.current = null;
						if (!next) return;
						if (next.takesFocus) event.preventDefault();
						next.run();
					}}
					trigger={
						<Button
							size="sm"
							variant={selecting ? "primary" : undefined}
							icon="more-horizontal"
							aria-label={
								selecting ? "More actions, selecting items" : "More actions"
							}
							ref={moreButton}
						>
							More
						</Button>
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
