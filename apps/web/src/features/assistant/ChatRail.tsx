import type { AssistantChat } from "@neo/shared";
import { memo, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Menu } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import {
	moveFocusOnArrows,
	SidebarHeading,
} from "@/features/native/AppSidebar";
import { Glyph } from "./icons";
import { formatMicros, formatUsd } from "./money";
import { dotKind, railGroups, railStatus } from "./rail";
import type { SlotView } from "./watch";

/** A chat the server has not titled yet (the title is made from its first message); not "New chat", the name of the button above the list. */
const nameOf = (chat: AssistantChat) => chat.title.trim() || "Untitled chat";

/** `apps` ("Access to apps") is opened from the settings pane, not from the rail. */
export type PaneName = "memory" | "rules" | "settings" | "apps";

const PANES: { name: PaneName; label: string }[] = [
	{ name: "memory", label: "Memory" },
	{ name: "rules", label: "House rules" },
	{ name: "settings", label: "Assistant settings" },
];

/**
 * The three-dot menu of a chat row: Export as Markdown and Delete. Memoized, because the page re-renders on every keystroke of the
 * prompt and the rows should not rebuild their menus each time.
 */
const RowMenu = memo(function RowMenu({
	chat,
	holdsSlot,
	onExport,
	onAskDelete,
}: {
	chat: AssistantChat;
	holdsSlot: boolean;
	onExport(chat: AssistantChat): Promise<void>;
	onAskDelete(chat: AssistantChat): void;
}) {
	return (
		<Menu
			align="end"
			label={`Actions for chat ${nameOf(chat)}`}
			items={[
				{
					label: "Export as Markdown",
					icon: "download",
					onSelect: () => void onExport(chat),
				},
				{ divider: true },
				{
					label: "Delete",
					icon: "trash",
					danger: true,
					disabled: holdsSlot,
					right: holdsSlot ? "stop the run first" : undefined,
					onSelect: () => onAskDelete(chat),
				},
			]}
			trigger={
				<Button
					variant="ghost"
					size="sm"
					iconOnly
					icon="more-vertical"
					className="asst-rx"
					aria-label={`Actions for ${nameOf(chat)}`}
				/>
			}
		/>
	);
});

/** The chat list: search, new chat, the chats by day with their state dot, and the footer (memory, house rules, settings, the month's cost). */
export function ChatRail({
	chats,
	activeId,
	slot,
	slim,
	now,
	monthMicros,
	warnMonthUsd,
	pane,
	hidden = false,
	loaded = true,
	listError = false,
	onRetry,
	onOpen,
	onNew,
	onDelete,
	onExport,
	onPane,
}: {
	chats: AssistantChat[];
	activeId: string | null;
	slot: SlotView;
	slim: boolean;
	now: number;
	monthMicros: number | null;
	warnMonthUsd: number;
	pane: PaneName | null;
	/** Not on screen (a compact frame shows the rail only as the root screen); it keeps its search and its open dialog. */
	hidden?: boolean;
	/** The chat list was read at least once; until then the list is a skeleton. */
	loaded?: boolean;
	/** Reading the list failed and no list is known: the rail says so and offers Try again. */
	listError?: boolean;
	onRetry?(): void;
	onOpen(id: string): void;
	onNew(): void;
	onDelete(id: string): Promise<void>;
	/** Writes the whole chat as a Markdown file (the page reads it and saves it). */
	onExport(chat: AssistantChat): Promise<void>;
	onPane(name: PaneName): void;
}) {
	const [query, setQuery] = useState("");
	const [deleting, setDeleting] = useState<AssistantChat | null>(null);
	const list = useRef<HTMLDivElement>(null);
	const groups = useMemo(
		() => railGroups(chats, query, now),
		[chats, query, now],
	);
	const row = (chat: AssistantChat) => {
		const status = railStatus(chat, now);
		const holdsSlot = slot.owner === chat.id;
		return (
			<div
				key={chat.id}
				className={`asst-row${chat.id === activeId ? " is-active" : ""}`}
			>
				<button
					type="button"
					className="asst-rb"
					aria-label={nameOf(chat)}
					aria-current={chat.id === activeId ? "true" : undefined}
					title={slim ? nameOf(chat) : undefined}
					data-nx-focus
					onClick={() => onOpen(chat.id)}
				>
					<span className="nv-l">
						<Icon name="message-square" />
					</span>
					<span className="asst-rt">
						<b>{nameOf(chat)}</b>
						<span className="asst-rs">
							<span className={status.attention ? "asst-need" : undefined}>
								{status.text}
							</span>
							<span className="mono">{formatMicros(chat.costMicros)}</span>
						</span>
					</span>
					{/* the state is a dot at the end of the row, after the icon (design rule 1) */}
					<span className={`asst-sd is-${dotKind(chat)}`} />
				</button>
				<RowMenu
					chat={chat}
					holdsSlot={holdsSlot}
					onExport={onExport}
					onAskDelete={setDeleting}
				/>
			</div>
		);
	};
	const none =
		chats.length === 0 || (!groups.today.length && !groups.earlier.length);
	return (
		<aside
			className={`asst-rail${slim ? " is-slim" : ""}`}
			aria-label="Chats"
			hidden={hidden}
		>
			<div className="asst-rail-h">
				<label className="asst-search">
					<Icon name="search" />
					<input
						type="search"
						placeholder="Search chats"
						aria-label="Search chats"
						spellCheck={false}
						autoComplete="off"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
				</label>
				<Button size="sm" icon="plus" className="asst-new" onClick={onNew}>
					<span>New chat</span>
				</Button>
			</div>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the chats inside this list */}
			<div
				className="asst-list scroll-thin"
				ref={list}
				onKeyDown={(event) => moveFocusOnArrows(list.current, event)}
			>
				{!loaded && listError ? (
					<div className="asst-none" role="alert">
						<p>The chats could not be loaded.</p>
						<RetryButton onClick={onRetry} />
					</div>
				) : !loaded ? (
					<Skeleton lines={4} />
				) : none ? (
					<div className="asst-none">
						{query.trim()
							? `No chat matches "${query.trim()}".`
							: "No chats yet."}
					</div>
				) : null}
				{groups.today.length ? (
					<>
						<SidebarHeading title="Today" />
						{groups.today.map(row)}
					</>
				) : null}
				{groups.earlier.length ? (
					<>
						<SidebarHeading title="Earlier" />
						{groups.earlier.map(row)}
					</>
				) : null}
			</div>
			<div className="asst-rail-f">
				{PANES.map((item) => (
					<button
						key={item.name}
						type="button"
						className="asst-rl"
						aria-current={pane === item.name}
						title={item.label}
						onClick={() => onPane(item.name)}
					>
						{item.name === "memory" ? (
							<Icon name="memory" />
						) : item.name === "rules" ? (
							<Glyph name="rules" />
						) : (
							<Icon name="settings" />
						)}
						<span>{item.label}</span>
					</button>
				))}
				<div
					className={`asst-month${monthMicros !== null && monthMicros >= warnMonthUsd * 1_000_000 ? " is-warn" : ""}`}
				>
					This month{" "}
					<span className="mono">
						{monthMicros === null ? "..." : formatMicros(monthMicros)}
					</span>
					<br />
					Warns at {formatUsd(warnMonthUsd)}
				</div>
			</div>
			<ConfirmDialog
				open={deleting !== null}
				onOpenChange={(open) => {
					if (!open) setDeleting(null);
				}}
				title="Delete this chat?"
				message={`The chat "${deleting ? nameOf(deleting) : ""}" and its history are removed. Memory the Assistant wrote from it stays.`}
				confirmLabel="Delete chat"
				danger
				onConfirm={async () => {
					if (deleting) await onDelete(deleting.id);
				}}
			/>
		</aside>
	);
}
