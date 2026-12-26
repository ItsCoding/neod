// biome-ignore-all lint/a11y/noStaticElementInteractions: the wrapper around the row menu only stops clicks reaching the row; the drop strip at the end of the tree is a drag target (keyboard users move with the menu)
// biome-ignore-all lint/a11y/useKeyWithClickEvents: the tree handles arrow keys, Enter and F2 on its rows (ARIA tree pattern)
// biome-ignore-all lint/a11y/useSemanticElements: ARIA tree roles have no native element
import type { NoteNode } from "@neo/shared";
import * as ContextMenu from "@radix-ui/react-context-menu";
import clsx from "clsx";
import {
	type DragEvent,
	Fragment,
	type KeyboardEvent,
	type ReactNode,
	useMemo,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { Menu, type MenuItem } from "@/components/ui/menu";
import type { MemoryTree } from "@/features/memory/pages/tree";
import { buildTree, dropIndex, flatten, iconOfNote, type Row } from "./tree";

export type TreeActions = {
	onOpen(id: string): void;
	onCreate(kind: "folder" | "page", parentId: string | null): void;
	onRename(node: NoteNode): void;
	onMoveTo(node: NoteNode): void;
	onTrash(node: NoteNode): void;
	onMove(input: {
		id: string;
		parentId: string | null;
		index: number;
	}): unknown;
};

type DropZone = "before" | "into" | "after";

const DRAG_TYPE = "application/x-neo-note";

/** The actions of a row, as menu items (the "…" button and the right-click menu show the same list). */
function itemsFor(
	node: NoteNode,
	row: Row,
	actions: TreeActions,
	reorder: (delta: -1 | 1) => void,
	/** Memory keeps it in place: nothing that renames, moves or trashes it. */
	fixed: boolean,
): MenuItem[] {
	const folder = node.kind === "folder";
	const items: MenuItem[] = [
		{
			label: "Open",
			icon: "file-text",
			onSelect: () => actions.onOpen(node.id),
			disabled: folder,
		},
		...(folder
			? ([
					{
						label: "New page here",
						icon: "plus",
						onSelect: () => actions.onCreate("page", node.id),
					},
					{
						label: "New folder here",
						icon: "folder",
						onSelect: () => actions.onCreate("folder", node.id),
					},
				] satisfies MenuItem[])
			: []),
		{ divider: true },
		{
			label: "Rename",
			icon: "edit",
			kbd: "F2",
			onSelect: () => actions.onRename(node),
		},
		{
			label: "Move to…",
			icon: "arrow-right",
			onSelect: () => actions.onMoveTo(node),
		},
		{
			label: "Move up",
			icon: "arrow-up",
			kbd: "Alt ↑",
			disabled: row.position === 0,
			onSelect: () => reorder(-1),
		},
		{
			label: "Move down",
			icon: "arrow-down",
			kbd: "Alt ↓",
			disabled: row.position >= row.siblings - 1,
			onSelect: () => reorder(1),
		},
		{ divider: true },
		{
			label: "Move to Trash",
			icon: "trash",
			danger: true,
			kbd: "Del",
			onSelect: () => actions.onTrash(node),
		},
	];
	if (!fixed) return items;
	// what comes before the first line: opening it and making something in it
	return items.slice(
		0,
		items.findIndex((item) => "divider" in item),
	);
}

function ContextItems({ items }: { items: MenuItem[] }) {
	return (
		<>
			{items.map((item, index) => {
				if ("divider" in item) {
					// biome-ignore lint/suspicious/noArrayIndexKey: a fixed list
					return <ContextMenu.Separator className="menu-sep" key={index} />;
				}
				if ("heading" in item || "node" in item) return null;
				return (
					<ContextMenu.Item
						className={clsx("menu-item", item.danger && "is-danger")}
						disabled={item.disabled}
						key={item.label}
						onSelect={() => item.onSelect?.()}
					>
						{item.icon ? <Icon name={item.icon as IconName} /> : null}
						<span>{item.label}</span>
						{item.kbd ? <span className="menu-r">{item.kbd}</span> : null}
					</ContextMenu.Item>
				);
			})}
		</>
	);
}

/** Folders and pages as an ARIA tree: arrow keys, F2, Delete, Alt+arrows to reorder, drag and drop, a context menu. */
export function TreeSidebar({
	nodes,
	selectedId,
	expanded,
	onToggle,
	actions,
	onProblem,
	memory,
}: {
	nodes: readonly NoteNode[];
	selectedId: string | null;
	expanded: ReadonlySet<string>;
	onToggle(id: string, open?: boolean): void;
	actions: TreeActions;
	/** The Memory section: its folder has its own symbol, and a page with something to look at a dot. */
	memory?: MemoryTree | null;
	/** A drop the server refused (for instance a folder into itself). */
	onProblem(message: string): void;
}) {
	const forest = useMemo(() => buildTree(nodes), [nodes]);
	const rows = useMemo(() => flatten(forest, expanded), [forest, expanded]);
	const [focusId, setFocusId] = useState<string | null>(null);
	const [dragId, setDragId] = useState<string | null>(null);
	const [over, setOver] = useState<{ id: string; zone: DropZone } | null>(null);

	const current =
		(focusId && rows.some((r) => r.node.id === focusId) ? focusId : null) ??
		(selectedId && rows.some((r) => r.node.id === selectedId)
			? selectedId
			: null) ??
		rows[0]?.node.id ??
		null;

	const focusRow = (id: string) => {
		setFocusId(id);
		requestAnimationFrame(() => {
			document.querySelector<HTMLElement>(`[data-note-row="${id}"]`)?.focus();
		});
	};

	const move = async (
		id: string,
		parentId: string | null,
		before: string | null,
	) => {
		try {
			await actions.onMove({
				id,
				parentId,
				index: dropIndex(nodes, id, parentId, before),
			});
		} catch (error) {
			onProblem(error instanceof Error ? error.message : "Could not move it");
		}
	};

	const reorder = (row: Row, delta: -1 | 1) => {
		const siblings = rows
			.filter((r) => r.node.parentId === row.node.parentId)
			.map((r) => r.node.id);
		const at = siblings.indexOf(row.node.id);
		const target = siblings[at + delta];
		if (target === undefined) return;
		// Up: in front of the previous sibling. Down: in front of the one after the next (or last).
		const before = delta < 0 ? target : (siblings[at + 2] ?? null);
		void move(row.node.id, row.node.parentId, before);
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, row: Row) => {
		const index = rows.findIndex((r) => r.node.id === row.node.id);
		const go = (r: Row | undefined) => {
			if (!r) return;
			event.preventDefault();
			focusRow(r.node.id);
		};
		const node = row.node;
		if (
			memory?.fixed.has(node.id) &&
			(event.key === "F2" || event.key === "Delete" || event.altKey)
		) {
			event.preventDefault();
			return;
		}
		if (
			event.altKey &&
			(event.key === "ArrowUp" || event.key === "ArrowDown")
		) {
			event.preventDefault();
			reorder(row, event.key === "ArrowUp" ? -1 : 1);
			return;
		}
		switch (event.key) {
			case "ArrowDown":
				return go(rows[index + 1]);
			case "ArrowUp":
				return go(rows[index - 1]);
			case "Home":
				return go(rows[0]);
			case "End":
				return go(rows.at(-1));
			case "ArrowRight":
				if (node.kind === "folder" && !row.expanded) {
					event.preventDefault();
					onToggle(node.id, true);
				} else if (row.expanded) go(rows[index + 1]);
				return;
			case "ArrowLeft":
				if (row.expanded) {
					event.preventDefault();
					onToggle(node.id, false);
				} else {
					go(rows.find((r) => r.node.id === node.parentId));
				}
				return;
			case "Enter":
			case " ":
				event.preventDefault();
				if (node.kind === "folder") onToggle(node.id);
				else actions.onOpen(node.id);
				return;
			case "F2":
				event.preventDefault();
				actions.onRename(node);
				return;
			case "Delete":
				event.preventDefault();
				actions.onTrash(node);
				return;
		}
	};

	const zoneOf = (event: DragEvent<HTMLElement>, node: NoteNode): DropZone => {
		const box = event.currentTarget.getBoundingClientRect();
		const y = box.height > 0 ? (event.clientY - box.top) / box.height : 0.5;
		if (node.kind === "folder")
			return y < 0.25 ? "before" : y > 0.75 ? "after" : "into";
		return y < 0.5 ? "before" : "after";
	};

	const drop = (row: Row, zone: DropZone) => {
		const id = dragId;
		setDragId(null);
		setOver(null);
		if (!id || id === row.node.id) return;
		if (zone === "into") {
			onToggle(row.node.id, true);
			void move(id, row.node.id, null);
			return;
		}
		if (zone === "before") {
			void move(id, row.node.parentId, row.node.id);
			return;
		}
		// After: in front of the next sibling, or last.
		const siblings = rows.filter((r) => r.node.parentId === row.node.parentId);
		const at = siblings.findIndex((r) => r.node.id === row.node.id);
		let next = siblings[at + 1]?.node.id ?? null;
		if (next === id) next = siblings[at + 2]?.node.id ?? null;
		void move(id, row.node.parentId, next);
	};

	if (rows.length === 0) return null;

	return (
		<div
			aria-label="Notes"
			className="nt-tree"
			role="tree"
			// Alt and Up or Down reorder here; the desktop leaves them alone.
			data-wm-alt-keys
		>
			{rows.map((row) => {
				const { node } = row;
				const isFolder = node.kind === "folder";
				const zone = over?.id === node.id ? over.zone : null;
				const fixed = !!memory?.fixed.has(node.id);
				const items = itemsFor(
					node,
					row,
					actions,
					(delta) => reorder(row, delta),
					fixed,
				);
				const line: ReactNode = (
					<div
						aria-expanded={isFolder ? row.expanded : undefined}
						aria-level={row.depth + 1}
						aria-posinset={row.position + 1}
						aria-selected={selectedId === node.id}
						aria-setsize={row.siblings}
						className={clsx(
							"nt-row",
							selectedId === node.id && "is-current",
							dragId === node.id && "is-dragging",
							zone && `is-drop-${zone}`,
						)}
						data-note-row={node.id}
						draggable={!fixed}
						onClick={() => {
							setFocusId(node.id);
							if (isFolder) onToggle(node.id);
							else actions.onOpen(node.id);
						}}
						onDragEnd={() => {
							setDragId(null);
							setOver(null);
						}}
						onDragLeave={() => setOver((o) => (o?.id === node.id ? null : o))}
						onDragOver={(event) => {
							if (!dragId || dragId === node.id) return;
							event.preventDefault();
							event.dataTransfer.dropEffect = "move";
							const next = zoneOf(event, node);
							if (over?.id !== node.id || over.zone !== next) {
								setOver({ id: node.id, zone: next });
							}
						}}
						onDragStart={(event) => {
							event.dataTransfer.setData(DRAG_TYPE, node.id);
							event.dataTransfer.effectAllowed = "move";
							setDragId(node.id);
						}}
						onDrop={(event) => {
							event.preventDefault();
							drop(row, zoneOf(event, node));
						}}
						onFocus={() => setFocusId(node.id)}
						onKeyDown={(event) => onKeyDown(event, row)}
						role="treeitem"
						style={{ paddingLeft: 6 + row.depth * 16 }}
						tabIndex={current === node.id ? 0 : -1}
					>
						<span className="nt-chev" aria-hidden="true">
							{isFolder ? (
								<Icon
									name={row.expanded ? "chevron-down" : "chevron-right"}
									size="sm"
								/>
							) : null}
						</span>
						<Icon
							name={memory?.root === node.id ? "brain" : iconOfNote(node)}
							size="sm"
						/>
						<span className="nt-title truncate">{node.title}</span>
						{memory?.root === node.id ? (
							<span className="nt-bywhom">written by neod</span>
						) : null}
						{memory?.open.has(node.id) ? (
							<span className="nt-check" title="Something to check">
								<span className="sr-only">, something to check</span>
							</span>
						) : null}
						{node.tags.length > 0 ? (
							<span className="nt-tagcount" title={node.tags.join(", ")}>
								<Icon name="tag" size="xs" />
								{node.tags.length}
							</span>
						) : null}
						<span
							className="nt-more"
							onClick={(event) => event.stopPropagation()}
							onKeyDown={(event) => event.stopPropagation()}
						>
							<Menu
								align="end"
								items={items}
								label={`Actions for ${node.title}`}
								trigger={
									<button
										aria-label={`Actions for ${node.title}`}
										className="icon-btn nt-more-btn"
										tabIndex={-1}
										type="button"
									>
										<Icon name="more-horizontal" size="sm" />
									</button>
								}
							/>
						</span>
					</div>
				);
				return (
					<Fragment key={node.id}>
						<ContextMenu.Root>
							<ContextMenu.Trigger asChild>{line}</ContextMenu.Trigger>
							<ContextMenu.Portal>
								<ContextMenu.Content className="menu rx" collisionPadding={8}>
									<ContextItems items={items} />
								</ContextMenu.Content>
							</ContextMenu.Portal>
						</ContextMenu.Root>
						{memory?.root === node.id && row.expanded ? (
							<div
								aria-level={row.depth + 2}
								aria-selected={selectedId === node.id}
								className={clsx(
									"nt-row",
									selectedId === node.id && "is-current",
								)}
								onClick={() => actions.onOpen(node.id)}
								onKeyDown={(event) => {
									if (event.key !== "Enter" && event.key !== " ") return;
									event.preventDefault();
									actions.onOpen(node.id);
								}}
								role="treeitem"
								style={{ paddingLeft: 6 + (row.depth + 1) * 16 }}
								tabIndex={0}
							>
								<span className="nt-chev" aria-hidden="true" />
								<Icon name="list" size="sm" />
								<span className="nt-title truncate">All pages</span>
							</div>
						) : null}
					</Fragment>
				);
			})}
			<div
				className={clsx("nt-tree-end", over?.id === "__end" && "is-drop-into")}
				onDragLeave={() => setOver((o) => (o?.id === "__end" ? null : o))}
				onDragOver={(event) => {
					if (!dragId) return;
					event.preventDefault();
					setOver({ id: "__end", zone: "into" });
				}}
				onDrop={(event) => {
					event.preventDefault();
					const id = dragId;
					setDragId(null);
					setOver(null);
					if (id) void move(id, null, null);
				}}
			/>
		</div>
	);
}
