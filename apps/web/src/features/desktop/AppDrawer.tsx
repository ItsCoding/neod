import type { AppRef, DesktopPrefs } from "@neo/shared";
import * as D from "@radix-ui/react-dialog";
import clsx from "clsx";
import {
	type DragEvent,
	type KeyboardEvent,
	type MouseEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import type { MenuItem } from "@/components/ui/menu";
import { AppIcon } from "./AppIcon";
import { GROUP_TITLES, iconRouteOf, type RegistryEntry } from "./app-registry";
import { DesktopMenu } from "./DesktopMenu";
import { buildDrawerView, recentRow, siblingsOf } from "./drawer-model";
import { hasTab } from "./launch-entry";
import {
	addToDesktop,
	addToFolder,
	createFolder,
	deleteFolder,
	folderOf,
	isPinned,
	moveFolder,
	moveInFolder,
	moveRef,
	onDesktop,
	removeFromDesktop,
	removeFromFolder,
	renameFolder,
	setOverride,
	togglePin,
} from "./placement";

/**
 * The App Drawer (spec 9.4): a second view over the registry the launcher searches. A full-desktop overlay with a search
 * field and an icon grid: the owner's folders first, then the groups (neo, Services, Links, My apps). Arrange with drag
 * and drop (an icon onto another makes a folder) or with each icon's menu, which also has the keyboard-friendly versions.
 */

export type DrawerActions = {
	launch(entry: RegistryEntry): void;
	openInTab(entry: RegistryEntry): void;
	/** Absent when the host cannot keep custom apps (no `desktop` feature): the button is not offered. */
	add?(): void;
	edit(entry: RegistryEntry): void;
	customize(entry: RegistryEntry): void;
	remove(entry: RegistryEntry): void;
	recheck(entry: RegistryEntry): void;
	/** Forget the app's cached icon and look for it again (only entries with a gateway route have one to refresh). */
	refreshIcon?(entry: RegistryEntry): void;
};

function Tile({ entry }: { entry: RegistryEntry }) {
	return (
		<span className={`dk-t dk-tone-${entry.tone}`}>
			<AppIcon name={entry.icon} url={entry.iconUrl} />
		</span>
	);
}

function Body({
	entries,
	prefs,
	onPrefs,
	rows,
	actions,
	close,
	recents,
	openApps,
}: {
	entries: RegistryEntry[];
	prefs: DesktopPrefs;
	onPrefs: (next: DesktopPrefs) => void;
	rows: number;
	actions: DrawerActions;
	close: () => void;
	recents: readonly AppRef[];
	openApps: ReadonlySet<AppRef>;
}) {
	const [query, setQuery] = useState("");
	const [showHidden, setShowHidden] = useState(false);
	const [openFolder, setOpenFolder] = useState<string | null>(null);
	const [menuFor, setMenuFor] = useState<string | null>(null);
	const [dragging, setDragging] = useState<AppRef | null>(null);
	const searchRef = useRef<HTMLInputElement | null>(null);
	const gridRef = useRef<HTMLDivElement | null>(null);
	const view = useMemo(
		() => buildDrawerView(entries, prefs, query),
		[entries, prefs, query],
	);

	useEffect(() => searchRef.current?.focus(), []);

	const change = (next: DesktopPrefs) => {
		if (next !== prefs) onPrefs(next);
	};
	const run = (fn: (entry: RegistryEntry) => void, entry: RegistryEntry) => {
		close();
		fn(entry);
	};

	const items = (entry: RegistryEntry): MenuItem[] => {
		const out: MenuItem[] = [
			{
				label: "Open",
				icon: "arrow-right",
				onSelect: () => run(actions.launch, entry),
			},
		];
		if (hasTab(entry))
			out.push({
				label: "Open in new tab",
				icon: "external-link",
				onSelect: () => actions.openInTab(entry),
			});
		out.push(
			{ divider: true },
			{
				label: isPinned(prefs, entry.ref) ? "Unpin from Dock" : "Pin to Dock",
				icon: "link",
				onSelect: () => change(togglePin(prefs, entry.ref)),
			},
			{
				label: onDesktop(prefs, entry.ref)
					? "Remove from desktop"
					: "Add to desktop",
				icon: "monitor",
				onSelect: () =>
					change(
						onDesktop(prefs, entry.ref)
							? removeFromDesktop(prefs, entry.ref)
							: addToDesktop(prefs, entry.ref, rows),
					),
			},
		);
		if (entry.custom) {
			out.push(
				{ divider: true },
				{
					label: "Edit…",
					icon: "edit",
					onSelect: () => run(actions.edit, entry),
				},
			);
			if (entry.custom.route)
				out.push({
					label: "Re-check address",
					icon: "refresh",
					onSelect: () => actions.recheck(entry),
				});
			out.push({
				label: "Delete…",
				icon: "trash",
				danger: true,
				onSelect: () => actions.remove(entry),
			});
		} else {
			out.push(
				{ divider: true },
				{
					label: "Rename or change icon…",
					icon: "edit",
					onSelect: () => actions.customize(entry),
				},
			);
			if (entry.detected)
				out.push({
					label: entry.hidden ? "Show in the Drawer" : "Hide",
					icon: entry.hidden ? "eye" : "eye-off",
					onSelect: () =>
						change(setOverride(prefs, entry.ref, { hidden: !entry.hidden })),
				});
		}
		if (actions.refreshIcon && iconRouteOf(entry))
			out.push({
				label: "Refresh icon",
				icon: "refresh",
				onSelect: () => actions.refreshIcon?.(entry),
			});
		out.push({ divider: true });
		for (const folder of prefs.placement.drawer.folders.slice(0, 8))
			if (!folder.refs.includes(entry.ref))
				out.push({
					label: `Move to “${folder.title}”`,
					icon: "folder",
					onSelect: () => change(addToFolder(prefs, folder.id, entry.ref)),
				});
		out.push({
			label: "Move to a new folder",
			icon: "folder",
			onSelect: () => {
				const made = createFolder(prefs, "New folder", [entry.ref]);
				change(made.prefs);
				if (made.id) setOpenFolder(made.id);
			},
		});
		if (folderOf(prefs, entry.ref))
			out.push({
				label: "Remove from folder",
				icon: "x",
				onSelect: () => change(removeFromFolder(prefs, entry.ref)),
			});
		if (!view.searching) {
			const siblings = siblingsOf(view, entry.ref);
			const at = siblings.indexOf(entry.ref);
			const inFolder = folderOf(prefs, entry.ref) !== undefined;
			const move = (delta: -1 | 1) =>
				change(
					inFolder
						? moveInFolder(prefs, entry.ref, delta)
						: moveRef(prefs, siblings, entry.ref, delta),
				);
			if (at > 0)
				out.push({
					label: "Move earlier",
					icon: "arrow-left",
					onSelect: () => move(-1),
				});
			if (at >= 0 && at < siblings.length - 1)
				out.push({
					label: "Move later",
					icon: "arrow-right",
					onSelect: () => move(1),
				});
		}
		return out;
	};

	// Arrow keys move over the icons (rows and columns by their position on screen), Escape belongs to the dialog.
	const onGridKey = (event: KeyboardEvent<HTMLElement>) => {
		const keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
		if (!keys.includes(event.key)) return;
		const list = [
			...(gridRef.current?.querySelectorAll<HTMLElement>("[data-dw-item]") ??
				[]),
		];
		const at = list.indexOf(document.activeElement as HTMLElement);
		if (at < 0) return;
		event.preventDefault();
		const here = list[at]?.getBoundingClientRect();
		let target = at;
		if (event.key === "ArrowLeft") target = at - 1;
		else if (event.key === "ArrowRight") target = at + 1;
		else if (here) {
			const down = event.key === "ArrowDown";
			let best = Number.POSITIVE_INFINITY;
			list.forEach((el, i) => {
				const box = el.getBoundingClientRect();
				const dy = down ? box.top - here.top : here.top - box.top;
				if (dy < 8) return;
				const score = dy * 4 + Math.abs(box.left - here.left);
				if (score < best) {
					best = score;
					target = i;
				}
			});
			if (target === at) target = down ? at + 1 : at - 1;
		}
		list[Math.max(0, Math.min(list.length - 1, target))]?.focus();
	};

	const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "ArrowDown") {
			event.preventDefault();
			gridRef.current?.querySelector<HTMLElement>("[data-dw-item]")?.focus();
		} else if (event.key === "Enter" && view.searching) {
			const first = view.results[0];
			if (first) run(actions.launch, first);
		}
	};

	const dragProps = (entry: RegistryEntry) => ({
		draggable: true,
		onDragStart: (event: DragEvent) => {
			event.dataTransfer.setData("text/plain", entry.ref);
			event.dataTransfer.effectAllowed = "move";
			setDragging(entry.ref);
		},
		onDragEnd: () => setDragging(null),
		// An icon dropped onto another makes a folder with both; onto a folder tile it joins that folder.
		onDragOver: (event: DragEvent) => {
			if (dragging && dragging !== entry.ref) event.preventDefault();
		},
		onDrop: (event: DragEvent) => {
			event.preventDefault();
			const dropped = dragging;
			setDragging(null);
			if (!dropped || dropped === entry.ref) return;
			const home = folderOf(prefs, entry.ref);
			if (home) {
				change(addToFolder(prefs, home.id, dropped));
				return;
			}
			const made = createFolder(prefs, "New folder", [entry.ref, dropped]);
			change(made.prefs);
			if (made.id) setOpenFolder(made.id);
		},
	});

	const icon = (entry: RegistryEntry) => (
		<div key={entry.ref} className="dw-slot">
			<button
				type="button"
				data-dw-item
				className={clsx("dw-item", dragging === entry.ref && "is-drag")}
				aria-label={`${entry.title}, ${GROUP_TITLES[entry.group]}`}
				title={entry.sub ? `${entry.title} · ${entry.sub}` : entry.title}
				onClick={() => run(actions.launch, entry)}
				onContextMenu={(event) => {
					event.preventDefault();
					setMenuFor(entry.ref);
				}}
				{...dragProps(entry)}
			>
				<Tile entry={entry} />
				<span className="dw-t">{entry.title}</span>
			</button>
			<button
				type="button"
				className="dw-more"
				aria-label={`Options for ${entry.title}`}
				onClick={() => setMenuFor(entry.ref)}
			>
				<Icon name="more-horizontal" size="sm" />
			</button>
			{menuFor === entry.ref ? (
				<DesktopMenu
					open
					onOpenChange={(open) => !open && setMenuFor(null)}
					side="right"
					label={`${entry.title} menu`}
					items={items(entry)}
					trigger={<span className="dw-anchor" aria-hidden="true" />}
				/>
			) : null}
		</div>
	);

	const recent = useMemo(() => {
		const shown = entries.filter((e) => !e.hidden);
		const byRef = new Map(shown.map((e) => [e.ref, e]));
		return recentRow(recents, openApps, new Set(byRef.keys()))
			.map((ref) => byRef.get(ref))
			.filter((e): e is RegistryEntry => e !== undefined);
	}, [entries, recents, openApps]);

	const folderPanel = view.folders.find((f) => f.id === openFolder);
	return (
		<>
			<div className="dw-head">
				<div className="dw-search">
					<Icon name="search" />
					<input
						ref={searchRef}
						type="search"
						aria-label="Search apps"
						placeholder="Search apps"
						autoComplete="off"
						spellCheck={false}
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						onKeyDown={onSearchKey}
					/>
				</div>
				<button
					type="button"
					className="dw-btn"
					onClick={() => {
						const made = createFolder(prefs, "New folder");
						change(made.prefs);
						if (made.id) setOpenFolder(made.id);
					}}
				>
					<Icon name="folder" size="sm" /> New folder
				</button>
				{actions.add ? (
					<button
						type="button"
						className="dw-btn is-primary"
						onClick={() => {
							close();
							actions.add?.();
						}}
					>
						<Icon name="plus" size="sm" /> Add app
					</button>
				) : null}
			</div>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: arrow keys bubble from the icon buttons */}
			<div
				className="dw-grid scroll-thin"
				ref={gridRef}
				onKeyDown={onGridKey}
				data-testid="drawer-grid"
			>
				{view.searching ? (
					view.results.length === 0 ? (
						<p className="dw-empty">No apps match “{query.trim()}”.</p>
					) : (
						<div className="dw-icons">{view.results.map(icon)}</div>
					)
				) : (
					<>
						{recent.length > 0 ? (
							<section aria-label="Recent">
								<h3 className="dw-h">Recent</h3>
								<div className="dw-icons">{recent.map(icon)}</div>
							</section>
						) : null}
						{view.folders.length > 0 ? (
							<section aria-label="Folders">
								<h3 className="dw-h">Folders</h3>
								<div className="dw-icons">
									{view.folders.map((folder) => (
										<div key={folder.id} className="dw-slot">
											<button
												type="button"
												data-dw-item
												className={clsx(
													"dw-item dw-folder",
													openFolder === folder.id && "is-open",
												)}
												aria-label={`${folder.title}, folder`}
												aria-expanded={openFolder === folder.id}
												onClick={() =>
													setOpenFolder(
														openFolder === folder.id ? null : folder.id,
													)
												}
												onDragOver={(event) => {
													if (dragging) event.preventDefault();
												}}
												onDrop={(event) => {
													event.preventDefault();
													const dropped = dragging;
													setDragging(null);
													if (dropped)
														change(addToFolder(prefs, folder.id, dropped));
												}}
											>
												<span className="dk-t dk-tone-gray dw-folder-t">
													{folder.entries.slice(0, 4).map((entry) => (
														<span
															key={entry.ref}
															className={`dw-mini dk-tone-${entry.tone}`}
														>
															<AppIcon
																name={entry.icon}
																url={entry.iconUrl}
																size="xs"
															/>
														</span>
													))}
												</span>
												<span className="dw-t">{folder.title}</span>
											</button>
										</div>
									))}
								</div>
								{folderPanel ? (
									<fieldset
										className="dw-panel"
										aria-label={`Folder ${folderPanel.title}`}
									>
										<div className="dw-panel-h">
											<input
												key={folderPanel.id + folderPanel.title}
												aria-label="Folder name"
												defaultValue={folderPanel.title}
												maxLength={40}
												onBlur={(event) =>
													change(
														renameFolder(
															prefs,
															folderPanel.id,
															event.target.value,
														),
													)
												}
												onKeyDown={(event) => {
													if (event.key === "Enter") event.currentTarget.blur();
													event.stopPropagation();
												}}
											/>
											<button
												type="button"
												className="dw-btn"
												aria-label="Move folder earlier"
												onClick={() =>
													change(moveFolder(prefs, folderPanel.id, -1))
												}
											>
												<Icon name="arrow-left" size="sm" />
											</button>
											<button
												type="button"
												className="dw-btn"
												aria-label="Move folder later"
												onClick={() =>
													change(moveFolder(prefs, folderPanel.id, 1))
												}
											>
												<Icon name="arrow-right" size="sm" />
											</button>
											<button
												type="button"
												className="dw-btn"
												onClick={() => {
													change(deleteFolder(prefs, folderPanel.id));
													setOpenFolder(null);
												}}
											>
												Delete folder
											</button>
										</div>
										{folderPanel.entries.length === 0 ? (
											<p className="dw-empty">
												Empty. Drop an app on the folder, or use “Move to” in an
												app’s menu.
											</p>
										) : (
											<div className="dw-icons">
												{folderPanel.entries.map(icon)}
											</div>
										)}
									</fieldset>
								) : null}
							</section>
						) : null}
						{view.sections.map((section) => (
							<section key={section.group} aria-label={section.title}>
								<h3 className="dw-h">{section.title}</h3>
								<div className="dw-icons">{section.entries.map(icon)}</div>
							</section>
						))}
					</>
				)}
				{view.hidden.length > 0 ? (
					<section aria-label="Hidden apps">
						<button
							type="button"
							className="dw-link"
							aria-expanded={showHidden}
							onClick={() => setShowHidden(!showHidden)}
						>
							{showHidden ? "Hide" : "Show"} hidden apps ({view.hidden.length})
						</button>
						{showHidden ? (
							<div className="dw-icons">{view.hidden.map(icon)}</div>
						) : null}
					</section>
				) : null}
			</div>
		</>
	);
}

const NO_REFS: readonly AppRef[] = [];
const NO_OPEN: ReadonlySet<AppRef> = new Set();
// The Content covers the blurred scrim, so a click on its empty space never reaches the overlay and Radix does not
// close the Drawer; AppDrawer closes it there unless the click landed on one of these. The icons' context menus are
// portaled, but React events bubble through the portal, so their [role="menu"] items are listed too.
const KEEP_OPEN =
	'button, input, .dw-search, .dw-panel, [role="menu"], [role="menuitem"]';
const outsideKeep = (target: EventTarget | null) =>
	!(target instanceof Element && target.closest(KEEP_OPEN) !== null);

export function AppDrawer({
	open,
	onOpenChange,
	entries,
	prefs,
	onPrefs,
	rows,
	actions,
	recents = NO_REFS,
	openApps = NO_OPEN,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	entries: RegistryEntry[];
	prefs: DesktopPrefs;
	onPrefs: (next: DesktopPrefs) => void;
	/** Rows of the desktop icon grid (for "Add to desktop"). */
	rows: number;
	actions: DrawerActions;
	/** The apps this device used last (newest first); the Drawer shows those that are not open in a Recent row. */
	recents?: readonly AppRef[];
	/** The refs of the apps that have a window open. */
	openApps?: ReadonlySet<AppRef>;
}) {
	// The pointerdown target of the current press, and whether an icon's menu was open when it began.
	const press = useRef<{ target: EventTarget; menuOpen: boolean } | null>(null);
	return (
		<D.Root open={open} onOpenChange={onOpenChange}>
			<D.Portal>
				<D.Overlay className="dlg-scrim wm-drawer-scrim">
					<D.Content
						className="wm-drawer"
						aria-describedby={undefined}
						onOpenAutoFocus={(event) => event.preventDefault()}
						onPointerDown={(event) => {
							press.current = {
								target: event.target,
								// Radix closes an open menu on this same pointerdown, but its listener runs after React's, so it is still here.
								menuOpen: document.querySelector('[role="menu"]') !== null,
							};
						}}
						onClick={(event: MouseEvent<HTMLElement>) => {
							const start = press.current;
							press.current = null;
							// A press that began while an icon's menu was open only dismisses the menu.
							if (start?.menuOpen) return;
							// Both ends of the press must be on the background: a text selection begun in a field and released here is not a close.
							if (
								outsideKeep(event.target) &&
								(!start || outsideKeep(start.target))
							)
								onOpenChange(false);
						}}
					>
						<D.Title className="sr-only">App Drawer</D.Title>
						<Body
							entries={entries}
							prefs={prefs}
							onPrefs={onPrefs}
							rows={rows}
							actions={actions}
							close={() => onOpenChange(false)}
							recents={recents}
							openApps={openApps}
						/>
					</D.Content>
				</D.Overlay>
			</D.Portal>
		</D.Root>
	);
}
