import type { ThreadItem } from "@neo/server";
import { agentColor } from "@neo/shared";
import { useEffect, useRef, useState } from "react";
import { Markdown } from "@/features/assistant/Markdown";
import { ClaudeImages } from "./cards/ClaudeImage";
import { Folded } from "./cards/Folded";
import { Whole } from "./cards/more";
import { ToolCard } from "./cards/ToolCard";
import { useHitId } from "./hit-context";
import { useLaneApi } from "./lane-context";

export function Chip({ children }: { children: string }) {
	return <span className="cv-chip">{children}</span>;
}

type TaskNoticeItem = Extract<ThreadItem, { kind: "task-notice" }>;

/** A task that ended well (or whose end says nothing else): it may be folded into a run of others. */
function settled(item: TaskNoticeItem): boolean {
	const status = item.status.trim().toLowerCase();
	return status === "" || status === "completed";
}

/** A background task or agent ended: one muted line; when it was an agent of this session, its work can be opened below. */
function TaskNotice({ item }: { item: TaskNoticeItem }) {
	const api = useLaneApi();
	const [shown, setShown] = useState(false);
	const lane =
		api && item.taskId && api.agents[item.taskId] ? item.taskId : undefined;
	const Lane = api?.Lane;
	const warn = !settled(item);
	return (
		<>
			<div className={`cv-notice${warn ? " is-warn" : ""}`}>
				<span className="cv-notice-mark" aria-hidden="true">
					{warn ? "!" : "✓"}
				</span>
				{warn ? <span className="cv-notice-status">{item.status}</span> : null}
				<span className="cv-notice-text">
					{item.summary || `Background task ${item.status || "finished"}`}
				</span>
				{lane ? (
					<button
						type="button"
						className="cv-more"
						aria-expanded={shown}
						onClick={() => setShown((value) => !value)}
					>
						{shown ? "Hide the agent's work" : "Show the agent's work"}
					</button>
				) : null}
			</div>
			{shown && lane && Lane ? <Lane agentId={lane} /> : null}
		</>
	);
}

export function ItemRow({
	item,
	live,
	hit = false,
}: {
	item: ThreadItem;
	live: boolean;
	/** The chat's search shows this row. */
	hit?: boolean;
}) {
	const api = useLaneApi();
	switch (item.kind) {
		case "user-message": {
			// a record Claude Code marks as a task notification was not typed by the owner: a notice row, never a bubble
			if (item.origin === "task-notification")
				return (
					<TaskNotice
						item={{
							...item,
							kind: "task-notice",
							status: "",
							summary: "",
						}}
					/>
				);
			// a teammate's message: its name and colour (the wrapper's own, else the team member's of that name)
			const sender =
				item.origin === "teammate" || item.origin === "peer"
					? item.from
					: undefined;
			const color = sender
				? agentColor(
						item.color ?? api?.members.find((m) => m.name === sender)?.color,
					)
				: undefined;
			const chips = [
				item.origin === "queued" ? "queued" : null,
				item.from ? `from ${item.from}` : null,
			].filter((chip): chip is string => chip !== null);
			return (
				<div className="asst-msg asst-user">
					{chips.length > 0 ? (
						<div className="cv-chips">
							{chips.map((chip) => (
								<Chip key={chip}>{chip}</Chip>
							))}
							{color ? (
								<span className={`cv-dot is-${color}`} aria-hidden="true" />
							) : null}
						</div>
					) : null}
					{item.text ? (
						<Whole item={item}>
							{(text) => <div className="asst-ut">{text}</div>}
						</Whole>
					) : null}
					<ClaudeImages src={item.src} itemId={item.id} count={item.images} />
				</div>
			);
		}
		case "task-notice":
			return <TaskNotice item={item} />;
		case "assistant-text":
			return item.text ? (
				<div className="asst-msg">
					<div className="asst-say">
						<Whole item={item}>{(text) => <Markdown>{text}</Markdown>}</Whole>
					</div>
				</div>
			) : null;
		case "assistant-thinking":
			return item.redacted ? (
				<div className="cv-cap">Thinking (redacted)</div>
			) : (
				<details className="cv-think">
					<summary>Thinking</summary>
					<Whole item={item}>
						{(text) => <pre className="cv-pre">{text}</pre>}
					</Whole>
				</details>
			);
		case "tool-call":
			return <ToolCard item={item} live={live} forceOpen={hit} />;
		case "local-command":
			return (
				<div className="cv-cmd">
					{`/${item.command.replace(/^\//, "")} ${item.args}`.trim()}
				</div>
			);
		case "local-command-output":
			return item.text ? (
				<Whole item={item}>{(text) => <Folded text={text} />}</Whole>
			) : null;
		case "compact": {
			const tokens =
				item.preTokens !== undefined && item.postTokens !== undefined
					? `, ${item.preTokens} → ${item.postTokens} tokens`
					: "";
			return (
				<div className="asst-sys">
					<span>{`Conversation compacted (${item.trigger}${tokens})`}</span>
				</div>
			);
		}
		case "notice":
			return (
				<div className={`asst-sys${item.tone === "warn" ? " is-warn" : ""}`}>
					<span>{item.text}</span>
				</div>
			);
		default:
			return null;
	}
}

/** One row; the row of the search's hit carries `is-hit` and scrolls into the middle. The wrapper has no box of its own. */
function Row({ item, live }: { item: ThreadItem; live: boolean }) {
	const hit = useHitId() === item.id;
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (hit)
			ref.current?.firstElementChild?.scrollIntoView?.({ block: "center" });
	}, [hit]);
	return (
		<div ref={ref} className={`cv-row${hit ? " is-hit" : ""}`}>
			<ItemRow item={item} live={live} hit={hit} />
		</div>
	);
}

/** Two or more settled notices in a row (nothing between them) as one line that opens to the list. */
function NoticeGroup({ items }: { items: TaskNoticeItem[] }) {
	const [open, setOpen] = useState(false);
	return (
		<div className="cv-row">
			<div className="cv-notice cv-notice-group">
				<span className="cv-notice-mark" aria-hidden="true">
					{open ? "▾" : "▸"}
				</span>
				<button
					type="button"
					className="cv-more cv-notice-text"
					aria-expanded={open}
					onClick={() => setOpen((value) => !value)}
				>
					{`${items.length} background tasks finished`}
				</button>
			</div>
			{open
				? items.map((item) => <TaskNotice key={item.id} item={item} />)
				: null}
		</div>
	);
}

type Segment =
	| { kind: "item"; item: ThreadItem }
	| { kind: "group"; items: TaskNoticeItem[] };

/** The items as rows: a run of settled task notices with nothing between them becomes one group; a failed one stands alone. */
function segments(items: ThreadItem[]): Segment[] {
	const out: Segment[] = [];
	let run: TaskNoticeItem[] = [];
	const flush = () => {
		if (run.length === 1)
			out.push({ kind: "item", item: run[0] as ThreadItem });
		else if (run.length > 1) out.push({ kind: "group", items: run });
		run = [];
	};
	for (const item of items) {
		if (item.kind === "task-notice" && settled(item)) run.push(item);
		else {
			flush();
			out.push({ kind: "item", item });
		}
	}
	flush();
	return out;
}

export function Rows({ items, live }: { items: ThreadItem[]; live: boolean }) {
	return (
		<>
			{segments(items).map((segment) =>
				segment.kind === "group" ? (
					<NoticeGroup
						key={`group:${(segment.items[0] as TaskNoticeItem).id}`}
						items={segment.items}
					/>
				) : (
					<Row key={segment.item.id} item={segment.item} live={live} />
				),
			)}
		</>
	);
}
