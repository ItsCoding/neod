import type { DiskNode, DiskOwner } from "@neo/shared";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import {
	type KeyboardEvent,
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useReducer,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { filesHref } from "@/features/files/href";
import { filesCanOpen, formatDelta, formatShare, sizeText } from "../format";
import { useDiskNode } from "../queries";
import { ChartCard, describeNode, useChartCard } from "./ChartCard";
import { joinPath, parentPath } from "./layout";
import { type Entry, entriesOf } from "./model";
import { OwnerChips } from "./OwnerChips";

/** A folder shows this many items at first and this many more each time "N more" is pressed (the server keeps at most 51). */
export const PAGE = 100;

// ---- what is open: kept for the scan while the page is on screen and after it was left ----

const stores = new WeakMap<QueryClient, Map<number, Set<string>>>();
const openOf = (client: QueryClient, scanId: number): Set<string> => {
	const byScan = stores.get(client) ?? new Map<number, Set<string>>();
	stores.set(client, byScan);
	const open = byScan.get(scanId) ?? new Set<string>();
	byScan.set(scanId, open);
	return open;
};

/**
 * The folders of a scan the owner opened in the tree, kept for as long as the app is open (leaving the Space view and coming
 * back, or going into a folder and out again, finds them as they were). A new scan starts with none open.
 */
function useOpenFolders(scanId: number) {
	const client = useQueryClient();
	const [, bump] = useReducer((n: number) => n + 1, 0);
	const open = openOf(client, scanId);
	return {
		client,
		has: (path: string) => open.has(path),
		set: (path: string, on: boolean) => {
			if (on === open.has(path)) return;
			if (on) open.add(path);
			else open.delete(path);
			bump();
		},
		addAll: (paths: Iterable<string>) => {
			for (const p of paths) open.add(p);
			bump();
		},
		clear: () => {
			open.clear();
			bump();
		},
	};
}

type Open = ReturnType<typeof useOpenFolders>;

/**
 * Every folder under `entries` whose items are already known: carried by the node on screen or kept by an earlier request. Only
 * those, so "Expand all" asks the server for nothing.
 */
function loadedFolders(
	client: QueryClient,
	scanId: number,
	entries: readonly Entry[],
): string[] {
	const cached = new Map<string, DiskNode>();
	for (const [key, data] of client.getQueriesData<{ node: DiskNode }>({
		queryKey: ["disk", "node", scanId],
	})) {
		const path = key[3];
		if (typeof path === "string" && data?.node.children?.length)
			cached.set(path, data.node);
	}
	const found = new Set<string>();
	const visit = (path: string, node: DiskNode) => {
		for (const child of node.children ?? []) {
			if (!child.dir || child.other) continue;
			const at = joinPath(path, child.name);
			const known = child.children?.length ? child : cached.get(at);
			if (known) {
				found.add(at);
				visit(at, known);
			}
		}
	};
	for (const e of entries) {
		if (!e.path || !e.node.dir) continue;
		const known = e.node.children?.length ? e.node : cached.get(e.path);
		if (known) {
			found.add(e.path);
			visit(e.path, known);
		}
	}
	return [...found];
}

/**
 * Set by Enter on a folder: the folder that Enter went to. Only the tree that shows that folder takes the wish, and it
 * gives focus to its first row (or drops the wish when the folder has no items). Module level because the tree may be
 * drawn anew while the folder loads; it lapses after a few seconds so a navigation that never came cannot take focus
 * later, and a click that goes somewhere else, or another window's tree, cannot use it.
 */
let focusFirstOf: string | null = null;
let focusFirstTimer: ReturnType<typeof setTimeout> | undefined;
function wantFirstFocus(path: string) {
	focusFirstOf = path;
	clearTimeout(focusFirstTimer);
	focusFirstTimer = setTimeout(() => {
		focusFirstOf = null;
	}, 5_000);
}

type Ctx = {
	scanId: number;
	rootDisk: number;
	owners: Record<string, DiskOwner[]> | undefined;
	comparing: boolean;
	/** Whether the Files app shows these folders: it shows this server's. */
	inFiles: boolean;
	hrefOf: (path: string) => string;
	open: Open;
	focus: string | null;
	setFocus: (key: string) => void;
	showCard: (el: HTMLElement, info: ReturnType<typeof describeNode>) => void;
	hideCard: (key: string) => void;
};

function Row({
	ctx,
	entry,
	parentDisk,
	level,
}: {
	ctx: Ctx;
	entry: Entry;
	parentDisk: number;
	level: number;
}) {
	const { node, path, delta } = entry;
	const openable = path !== null && node.dir;
	const expandable = openable && node.disk > 0;
	const expanded = expandable && path !== null && ctx.open.has(path);
	const share = parentDisk > 0 ? (node.disk / parentDisk) * 100 : 0;
	const info = describeNode(
		entry.key,
		node,
		path,
		parentDisk,
		ctx.rootDisk,
		ctx.owners,
	);
	return (
		<li
			role="treeitem"
			aria-level={level}
			aria-expanded={expandable ? expanded : undefined}
			tabIndex={ctx.focus === entry.key ? 0 : -1}
			data-key={entry.key}
			data-path={path ?? undefined}
			data-dir={openable ? "1" : undefined}
			data-expandable={expandable ? "1" : undefined}
			className={clsx(node.other && "is-other")}
			onFocus={(e) => {
				if (e.target !== e.currentTarget) return;
				ctx.setFocus(entry.key);
				ctx.showCard(e.currentTarget, info);
			}}
			onBlur={(e) => {
				if (e.target === e.currentTarget) ctx.hideCard(entry.key);
			}}
		>
			<div className="dsk-row" style={{ paddingLeft: 12 + (level - 1) * 20 }}>
				<span className="dsk-row-name">
					{expandable && path ? (
						<button
							type="button"
							className="dsk-toggle"
							tabIndex={-1}
							aria-label={`${expanded ? "Collapse" : "Expand"} ${node.name}`}
							onClick={() => ctx.open.set(path, !expanded)}
						>
							<Icon
								name={expanded ? "chevron-down" : "chevron-right"}
								size="xs"
							/>
						</button>
					) : (
						<span className="dsk-toggle is-none" aria-hidden="true" />
					)}
					<Icon
						name={
							node.other ? "more-horizontal" : node.dir ? "folder" : "file-text"
						}
						size="sm"
					/>
					{openable && path ? (
						<NavLink className="dsk-open" href={ctx.hrefOf(path)} tabIndex={-1}>
							{node.name}
						</NavLink>
					) : (
						<span>{node.name}</span>
					)}
				</span>
				<span className="dsk-row-size">{sizeText(node.disk, node.size)}</span>
				<span className="dsk-row-share dim">
					{formatShare(node.disk, parentDisk)}
				</span>
				{ctx.comparing ? (
					<span className="dsk-row-delta">
						{delta ? (
							<Badge kind={delta.delta > 0 ? "warn" : "success"}>
								{delta.status === "added"
									? `new ${formatDelta(delta.delta)}`
									: formatDelta(delta.delta)}
							</Badge>
						) : null}
					</span>
				) : null}
				<span className="dsk-bar" aria-hidden="true">
					<i style={{ width: `${Math.max(share, 0.5)}%` }} />
				</span>
				{ctx.inFiles &&
				path &&
				filesCanOpen(node.dir ? path : parentPath(path)) ? (
					<span className="dsk-row-files">
						<NavLink
							className="btn-link"
							tabIndex={-1}
							href={filesHref(node.dir ? path : parentPath(path), undefined)}
							aria-label={`Open ${node.name} in Files`}
						>
							Open in Files
						</NavLink>
					</span>
				) : null}
			</div>
			{path && ctx.owners?.[path]?.length ? (
				<div
					className="dsk-row-owners"
					style={{ paddingLeft: 12 + (level - 1) * 20 }}
				>
					<OwnerChips owners={ctx.owners[path]} />
				</div>
			) : null}
			{expanded && path ? (
				<Branch ctx={ctx} entry={entry} path={path} level={level + 1} />
			) : null}
		</li>
	);
}

/** The items of an open folder are a group of the tree (a `ul` carrying the role the tree needs). */
function Group({ children }: { children: ReactNode }) {
	// biome-ignore lint/a11y/useSemanticElements: a group of tree items is a list, not a fieldset
	return <ul role="group">{children}</ul>;
}

/** The items of an open folder: what its node carries, or one `disk.node` request (kept for good: a scan never changes). */
function Branch({
	ctx,
	entry,
	path,
	level,
}: {
	ctx: Ctx;
	entry: Entry;
	path: string;
	level: number;
}) {
	const carried = entry.node.children !== undefined;
	const fetched = useDiskNode(ctx.scanId, path, 1, !carried);
	const node = carried ? entry.node : fetched.data?.node;
	const [limit, setLimit] = useState(PAGE);
	if (!node)
		return (
			<Group>
				<li role="none" className="dsk-tree-note dim">
					{fetched.isError ? "Could not read this folder." : "Loading…"}
				</li>
			</Group>
		);
	const items = entriesOf(node, path, undefined);
	if (items.length === 0)
		return (
			<Group>
				<li role="none" className="dsk-tree-note dim">
					Nothing big in this folder.
				</li>
			</Group>
		);
	return (
		<Group>
			{items.slice(0, limit).map((child) => (
				<Row
					key={child.key}
					ctx={ctx}
					entry={child}
					parentDisk={node.disk}
					level={level}
				/>
			))}
			{items.length > limit ? (
				<li role="none" className="dsk-tree-note">
					<button
						type="button"
						className="btn-link"
						onClick={() => setLimit(limit + PAGE)}
					>
						{items.length - limit} more…
					</button>
				</li>
			) : null}
		</Group>
	);
}

/**
 * The items of the folder as a tree: a row per item with an arrow to open the folder (its items are asked for when it opens),
 * indentation, the size, the share of its folder and a bar. This is the accessible view of the charts. Keys, on the row that has
 * focus: Up and Down move through the rows that are shown, Right opens a folder (or goes to its first item), Left closes it (or
 * goes to the folder it is in), Enter goes into the folder (the Space view shows it), Home and End go to the first and last
 * row. Which folders are open is kept per scan.
 */
export function SizeTree({
	scanId,
	path,
	entries,
	total,
	rootDisk,
	label,
	owners,
	comparing,
	inFiles,
	hrefOf,
	onOpen,
}: {
	scanId: number;
	/** The folder the items are in. */
	path: string;
	entries: readonly Entry[];
	/** The size of the folder the shares are of. */
	total: number;
	/** What the whole scan counted, for the card of a focused row. */
	rootDisk: number;
	label: string;
	owners: Record<string, DiskOwner[]> | undefined;
	/** A scan is chosen for comparison: an item without a change says so by showing nothing, a new one says "new". */
	comparing: boolean;
	/** Whether the Files app shows these folders: it shows this server's. */
	inFiles: boolean;
	/** The address of a folder in the Space view. */
	hrefOf: (path: string) => string;
	/** Goes into a folder (Enter). */
	onOpen: (path: string) => void;
}) {
	const open = useOpenFolders(scanId);
	const [focus, setFocusState] = useState<string | null>(null);
	const card = useChartCard();
	const tree = useRef<HTMLUListElement>(null);
	const first = entries[0]?.key ?? null;

	// The row that is the tab stop must be on screen: after Enter into a folder or Collapse all the row that was last focused is
	// gone, and the first row takes over.
	useLayoutEffect(() => {
		if (focus === null) return;
		const rows =
			tree.current?.querySelectorAll<HTMLElement>('[role="treeitem"]');
		if (rows && ![...rows].some((r) => r.dataset.key === focus))
			setFocusState(null);
	});
	// After Enter into a folder the focus goes to the first row of what is shown next (the page changes the entries).
	useEffect(() => {
		if (focusFirstOf !== path) return;
		// Nothing to focus in an empty folder: the wish is over, it must not wait for the next list of some other folder.
		if (entries.length === 0) {
			focusFirstOf = null;
			return;
		}
		const active = document.activeElement;
		const box = tree.current;
		if (active && active !== document.body && !box?.contains(active)) return;
		focusFirstOf = null;
		box?.querySelector<HTMLElement>('[role="treeitem"]')?.focus();
	}, [entries, path]);
	const collapseAll = () => {
		// a row inside a folder that closes goes with it: focus goes to the top-level row it was in
		const active = document.activeElement;
		const top =
			active && tree.current?.contains(active)
				? (active as HTMLElement).closest<HTMLElement>('[aria-level="1"]')
				: null;
		open.clear();
		top?.focus();
	};
	const showCard = (el: HTMLElement, info: ReturnType<typeof describeNode>) => {
		const box = card.containerRef.current?.getBoundingClientRect();
		const row = el.getBoundingClientRect();
		card.show(info, 24, row.top - (box?.top ?? 0) + row.height / 2);
	};
	const ctx: Ctx = {
		scanId,
		rootDisk,
		owners,
		comparing,
		inFiles,
		hrefOf,
		open,
		focus: focus ?? first,
		setFocus: setFocusState,
		showCard,
		hideCard: card.hide,
	};

	const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
		const item = event.target as HTMLElement;
		if (item.getAttribute("role") !== "treeitem") return;
		const items = [
			...(tree.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ??
				[]),
		];
		const at = items.indexOf(item);
		const path = item.dataset.path;
		const expandable = item.dataset.expandable === "1";
		const expanded = item.getAttribute("aria-expanded") === "true";
		const go = (el: HTMLElement | null | undefined) => {
			if (!el) return;
			event.preventDefault();
			el.focus();
		};
		switch (event.key) {
			case "ArrowDown":
				return go(items[at + 1]);
			case "ArrowUp":
				return go(items[at - 1]);
			case "Home":
				return go(items[0]);
			case "End":
				return go(items.at(-1));
			case "ArrowRight":
				if (expandable && !expanded && path) {
					event.preventDefault();
					open.set(path, true);
				} else if (expanded)
					go(
						item.querySelector<HTMLElement>(':scope > ul > [role="treeitem"]'),
					);
				return;
			case "ArrowLeft":
				if (expanded && path) {
					event.preventDefault();
					open.set(path, false);
				} else
					go(item.parentElement?.closest<HTMLElement>('[role="treeitem"]'));
				return;
			case "Enter":
				if (item.dataset.dir === "1" && path) {
					event.preventDefault();
					wantFirstFocus(path);
					onOpen(path);
				}
				return;
		}
	};

	if (entries.length === 0)
		return <p className="dim dsk-empty-list">Nothing big in this folder.</p>;
	return (
		<div
			className="dsk-tree-box"
			ref={card.containerRef}
			onPointerLeave={() => card.hide()}
		>
			<div className="dsk-tree-tools">
				<Button
					size="sm"
					onClick={() =>
						open.addAll(loadedFolders(open.client, scanId, entries))
					}
				>
					Expand all
				</Button>
				<Button size="sm" onClick={collapseAll}>
					Collapse all
				</Button>
			</div>
			<ul
				className="dsk-tree"
				// biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: the tree is a list that handles the keys of the row that has focus
				role="tree"
				aria-label={label}
				ref={tree}
				onKeyDown={onKeyDown}
			>
				{entries.map((entry) => (
					<Row
						key={entry.key}
						ctx={ctx}
						entry={entry}
						parentDisk={total}
						level={1}
					/>
				))}
			</ul>
			<ChartCard store={card.store} />
		</div>
	);
}
