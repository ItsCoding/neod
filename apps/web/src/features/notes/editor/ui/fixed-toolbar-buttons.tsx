// The buttons of the fixed toolbar. Based on the Plate playground template (MIT, see THIRD-PARTY-NOTICES.md) without its
// AI, comment, export/import, font, colour, emoji, line-height, alignment and mode buttons.
//
// The toolbar never clips (P-93): the groups that do not fit move into a "⋯" menu, and a narrow frame (a phone) shows six
// actions and the menu with everything.
import {
	BoldIcon,
	Code2Icon,
	EllipsisIcon,
	HighlighterIcon,
	ItalicIcon,
	StrikethroughIcon,
	UnderlineIcon,
} from "lucide-react";
import { KEYS } from "platejs";
import { useEditorReadOnly } from "platejs/react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { RedoToolbarButton, UndoToolbarButton } from "./history-toolbar-button";
import {
	IndentToolbarButton,
	OutdentToolbarButton,
} from "./indent-toolbar-button";
import { InsertToolbarButton } from "./insert-toolbar-button";
import { LinkToolbarButton } from "./link-toolbar-button";
import {
	BulletedListToolbarButton,
	NumberedListToolbarButton,
	TodoListToolbarButton,
} from "./list-toolbar-button";
import { MarkToolbarButton } from "./mark-toolbar-button";
import {
	EmbedToolbarButton,
	UploadToolbarButton,
} from "./media-toolbar-button";
import { MoreToolbarButton } from "./more-toolbar-button";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import { TableToolbarButton } from "./table-toolbar-button";
import { ToggleToolbarButton } from "./toggle-toolbar-button";
import { Toolbar, ToolbarButton, ToolbarGroup } from "./toolbar";
import { TurnIntoToolbarButton } from "./turn-into-toolbar-button";

/** Below this width the toolbar shows the compact set. */
const COMPACT_BELOW_PX = 520;
/** The room the "⋯" button needs. */
const MENU_BUTTON_PX = 40;

type Part = { id: string; render: () => ReactNode };

/** The groups of the toolbar, in the order they are dropped into the menu from the end. */
const PARTS: Part[] = [
	{
		id: "history",
		render: () => (
			<>
				<UndoToolbarButton />
				<RedoToolbarButton />
			</>
		),
	},
	{
		id: "insert",
		render: () => (
			<>
				<InsertToolbarButton />
				<TurnIntoToolbarButton />
			</>
		),
	},
	{
		id: "marks",
		render: () => (
			<>
				<MarkToolbarButton nodeType={KEYS.bold} tooltip="Bold (⌘+B)">
					<BoldIcon />
				</MarkToolbarButton>
				<MarkToolbarButton nodeType={KEYS.italic} tooltip="Italic (⌘+I)">
					<ItalicIcon />
				</MarkToolbarButton>
				<MarkToolbarButton nodeType={KEYS.underline} tooltip="Underline (⌘+U)">
					<UnderlineIcon />
				</MarkToolbarButton>
				<MarkToolbarButton
					nodeType={KEYS.strikethrough}
					tooltip="Strikethrough (⌘+⇧+X)"
				>
					<StrikethroughIcon />
				</MarkToolbarButton>
				<MarkToolbarButton nodeType={KEYS.code} tooltip="Code (⌘+E)">
					<Code2Icon />
				</MarkToolbarButton>
			</>
		),
	},
	{
		id: "lists",
		render: () => (
			<>
				<NumberedListToolbarButton />
				<BulletedListToolbarButton />
				<TodoListToolbarButton />
				<ToggleToolbarButton />
			</>
		),
	},
	{
		id: "link",
		render: () => (
			<>
				<LinkToolbarButton />
				<TableToolbarButton />
			</>
		),
	},
	{
		id: "media",
		render: () => (
			<>
				<UploadToolbarButton nodeType={KEYS.img} />
				<UploadToolbarButton nodeType={KEYS.file} />
				<EmbedToolbarButton />
			</>
		),
	},
	{
		id: "indent",
		render: () => (
			<>
				<OutdentToolbarButton />
				<IndentToolbarButton />
			</>
		),
	},
	{ id: "more", render: () => <MoreToolbarButton /> },
	{
		id: "highlight",
		render: () => (
			<MarkToolbarButton nodeType={KEYS.highlight} tooltip="Highlight">
				<HighlighterIcon />
			</MarkToolbarButton>
		),
	},
];

type Layout = { compact: boolean; hidden: ReadonlySet<string> };
const ALL_SHOWN: Layout = { compact: false, hidden: new Set() };

/** Which groups fit in `available` px, from the widths measured when everything was on screen. */
export function layoutFor(
	available: number,
	widths: Readonly<Record<string, number>>,
): Layout {
	// Nothing to measure against (a test without layout): show everything.
	if (available <= 0) return ALL_SHOWN;
	if (available < COMPACT_BELOW_PX) return { compact: true, hidden: new Set() };
	const total = PARTS.reduce((sum, part) => sum + (widths[part.id] ?? 0), 0);
	if (total <= available) return ALL_SHOWN;
	const limit = available - MENU_BUTTON_PX;
	const hidden = new Set<string>();
	let used = 0;
	for (const part of PARTS) {
		used += widths[part.id] ?? 0;
		if (used > limit) hidden.add(part.id);
	}
	return { compact: false, hidden };
}

export function FixedToolbarButtons() {
	const readOnly = useEditorReadOnly();
	const bar = useRef<HTMLDivElement>(null);
	const widths = useRef<Record<string, number>>({});
	const [layout, setLayout] = useState<Layout>(ALL_SHOWN);
	const [menu, setMenu] = useState(false);

	const fit = useRef<() => void>(() => {});
	useLayoutEffect(() => {
		const element = bar.current;
		if (!element) return;
		fit.current = () => {
			// Every group that is on screen is measured (the widest it has been); the hidden ones keep their last width.
			for (const part of element.querySelectorAll<HTMLElement>(
				"[data-tb-part]",
			)) {
				const width = part.offsetWidth;
				const id = part.dataset.tbPart;
				if (id && width > (widths.current[id] ?? 0)) widths.current[id] = width;
			}
			const next = layoutFor(element.clientWidth, widths.current);
			setLayout((current) =>
				current.compact === next.compact &&
				current.hidden.size === next.hidden.size &&
				[...next.hidden].every((id) => current.hidden.has(id))
					? current
					: next,
			);
		};
		fit.current();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => fit.current());
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	// Groups that were not on screen have no width yet: measure again once they are.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the layout is what changed the groups on screen
	useLayoutEffect(() => fit.current(), [layout]);

	if (readOnly) {
		return (
			<div className="flex w-full">
				<div className="grow" />
				<ToolbarGroup>{PARTS[PARTS.length - 1]?.render()}</ToolbarGroup>
			</div>
		);
	}

	const inMenu = layout.compact
		? PARTS
		: PARTS.filter((part) => layout.hidden.has(part.id));

	return (
		<div className="flex w-full min-w-0 items-center" ref={bar}>
			{layout.compact ? (
				<ToolbarGroup data-tb-part="compact">
					<UndoToolbarButton />
					<InsertToolbarButton />
					<MarkToolbarButton nodeType={KEYS.bold} tooltip="Bold (⌘+B)">
						<BoldIcon />
					</MarkToolbarButton>
					<MarkToolbarButton nodeType={KEYS.italic} tooltip="Italic (⌘+I)">
						<ItalicIcon />
					</MarkToolbarButton>
					<BulletedListToolbarButton />
					<LinkToolbarButton />
				</ToolbarGroup>
			) : (
				PARTS.filter((part) => !layout.hidden.has(part.id)).map((part) => (
					<ToolbarGroup
						className={part.id === "highlight" ? "ml-auto" : "shrink-0"}
						data-tb-part={part.id}
						key={part.id}
					>
						{part.render()}
					</ToolbarGroup>
				))
			)}
			{inMenu.length > 0 ? (
				<Popover onOpenChange={setMenu} open={menu}>
					<PopoverTrigger asChild>
						<ToolbarButton
							className="ml-auto"
							pressed={menu}
							tooltip="More tools"
						>
							<EllipsisIcon />
						</ToolbarButton>
					</PopoverTrigger>
					<PopoverContent
						align="end"
						className="ignore-click-outside/toolbar w-auto max-w-[min(92vw,420px)] p-1"
					>
						<Toolbar className="flex-wrap gap-y-1" aria-label="More tools">
							{inMenu.map((part) => (
								<ToolbarGroup key={part.id}>{part.render()}</ToolbarGroup>
							))}
						</Toolbar>
					</PopoverContent>
				</Popover>
			) : null}
		</div>
	);
}
