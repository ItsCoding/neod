// biome-ignore-all lint/a11y/useKeyWithClickEvents: the tree handles arrow keys, Enter and Space on the list (ARIA tree pattern)
// biome-ignore-all lint/a11y/useSemanticElements: ARIA tree and group roles have no native element
// biome-ignore-all lint/a11y/noNoninteractiveElementToInteractiveRole: ARIA tree pattern
import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { type KeyboardEvent, useMemo } from "react";
import { Icon } from "@/components/icons";
import type { FilesApi } from "./client";
import { endDrag, FOLDER_TYPE, startDrag } from "./drag";
import { baseName, isFolder, parentOf } from "./paths";

interface NodeProps {
	path: string;
	label: string;
	depth: number;
	current: string;
	expanded: ReadonlySet<string>;
	showHidden: boolean;
	api: FilesApi;
	onToggle: (path: string) => void;
	onOpen: (path: string) => void;
	/** A folder that is not to be listed (below a share that does not answer). */
	blocked?: (path: string) => boolean;
	/** Folders of this server can be dragged out, to Favorites. */
	draggable?: boolean;
	/** Nothing is asked for this folder now: what is held of it is shown. */
	hold?: boolean;
	/** Folders below one are asked only once it was answered (where each question can be a sign-in). */
	inTurn?: boolean;
}

function Node(props: NodeProps) {
	const { path, label, depth, current, expanded, showHidden, api } = props;
	const blocked = props.blocked?.(path) === true;
	const open = expanded.has(path) && !blocked;
	const listing = useQuery({
		queryKey: api.listKey(path),
		queryFn: () => api.list(path),
		enabled: open && !props.hold,
		retry: false,
	});
	const folders = useMemo(
		() =>
			(listing.data?.entries ?? [])
				.filter((e) => isFolder(e) && (showHidden || !e.name.startsWith(".")))
				.sort((a, b) =>
					a.name.localeCompare(b.name, undefined, {
						numeric: true,
						sensitivity: "base",
					}),
				),
		[listing.data, showHidden],
	);
	return (
		<li role="none">
			<div
				role="treeitem"
				tabIndex={current === path ? 0 : -1}
				aria-expanded={open}
				aria-selected={current === path}
				aria-level={depth + 1}
				data-path={path}
				className={clsx("fb-ti", current === path && "is-current")}
				style={{ paddingLeft: 6 + depth * 14 }}
				onClick={() => props.onOpen(path)}
				draggable={props.draggable === true && path !== "/"}
				onDragStart={(event) => {
					startDrag({
						pane: "tree",
						dir: parentOf(path),
						names: [baseName(path)],
						folders: [path],
					});
					event.dataTransfer.effectAllowed = "link";
					event.dataTransfer.setData(FOLDER_TYPE, path);
				}}
				onDragEnd={endDrag}
			>
				<button
					type="button"
					tabIndex={-1}
					className="fb-ti-chev"
					aria-label={open ? `Collapse ${label}` : `Expand ${label}`}
					onClick={(event) => {
						event.stopPropagation();
						props.onToggle(path);
					}}
				>
					<Icon name={open ? "chevron-down" : "chevron-right"} size="xs" />
				</button>
				<Icon name="folder" size="sm" />
				<span className="fb-ti-n">{label}</span>
			</div>
			{open ? (
				<ul role="group">
					{listing.isPending ? (
						<li
							role="none"
							className="fb-ti-note"
							style={{ paddingLeft: 30 + depth * 14 }}
						>
							{/* held: nothing is asked while the folder on screen is not answered */}
							{props.hold ? "Not read yet" : "Loading…"}
						</li>
					) : listing.isError ? (
						<li
							role="none"
							className="fb-ti-note is-bad"
							style={{ paddingLeft: 30 + depth * 14 }}
							title={listing.error.message}
						>
							{listing.error.message}
						</li>
					) : (
						folders.map((entry) => (
							<Node
								key={entry.name}
								{...props}
								path={path === "/" ? `/${entry.name}` : `${path}/${entry.name}`}
								label={entry.name}
								depth={depth + 1}
								hold={
									props.inTurn === true &&
									(props.hold === true || listing.isFetching || listing.isError)
								}
							/>
						))
					)}
				</ul>
			) : null}
		</li>
	);
}

/**
 * The folders of the host as a tree (ARIA tree: arrow keys move, Right/Left open and close, Enter goes in). A folder's
 * children are listed when it is opened, through the same cache as the folder list.
 */
export function FileTree({
	home,
	root,
	rootLabel,
	...props
}: Omit<NodeProps, "path" | "label" | "depth"> & {
	home: string | undefined;
	/** The tree starts at this folder (and has no Home shortcut) instead of at `/`. */
	root?: string;
	rootLabel?: string;
}) {
	const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
		const items = [
			...event.currentTarget.querySelectorAll<HTMLElement>('[role="treeitem"]'),
		];
		const at = items.indexOf(document.activeElement as HTMLElement);
		if (at < 0) return;
		const item = items[at];
		const path = item?.dataset.path;
		if (!item || !path) return;
		const level = Number(item.getAttribute("aria-level"));
		const focus = (el: HTMLElement | undefined) => {
			el?.focus();
			event.preventDefault();
		};
		switch (event.key) {
			case "ArrowDown":
				return focus(items[at + 1]);
			case "ArrowUp":
				return focus(items[at - 1]);
			case "Home":
				return focus(items[0]);
			case "End":
				return focus(items.at(-1));
			case "ArrowRight":
				if (item.getAttribute("aria-expanded") === "false") {
					props.onToggle(path);
					event.preventDefault();
				} else focus(items[at + 1]);
				return;
			case "ArrowLeft":
				if (item.getAttribute("aria-expanded") === "true") {
					props.onToggle(path);
					event.preventDefault();
				} else {
					focus(
						items
							.slice(0, at)
							.reverse()
							.find((el) => Number(el.getAttribute("aria-level")) < level),
					);
				}
				return;
			case "Enter":
			case " ":
				props.onOpen(path);
				event.preventDefault();
		}
	};
	return (
		<>
			{home && home !== "/" ? (
				<button
					type="button"
					className={clsx(
						"fb-ti fb-ti-home",
						props.current === home && "is-current",
					)}
					onClick={() => props.onOpen(home)}
				>
					<Icon name="folder" size="sm" />
					<span className="fb-ti-n">Home</span>
					<span className="fb-ti-sub">{baseName(home)}</span>
				</button>
			) : null}
			<ul
				role="tree"
				aria-label="Folders"
				className="fb-tree-list"
				onKeyDown={onKeyDown}
			>
				<Node
					{...props}
					path={root ?? "/"}
					label={root === undefined ? "/" : (rootLabel ?? baseName(root))}
					depth={0}
				/>
			</ul>
		</>
	);
}
