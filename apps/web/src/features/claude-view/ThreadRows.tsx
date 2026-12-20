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

/** A background task or agent ended: one slim row; when it was an agent of this session, its work can be opened below. */
function TaskNotice({
	item,
}: {
	item: Extract<ThreadItem, { kind: "task-notice" }>;
}) {
	const api = useLaneApi();
	const [shown, setShown] = useState(false);
	const lane =
		api && item.taskId && api.agents[item.taskId] ? item.taskId : undefined;
	const Lane = api?.Lane;
	return (
		<>
			<div className="asst-sys">
				<span>{`Background task ${item.status}: ${item.summary}`}</span>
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
				// a record Claude Code marks as a task notification whose text carries no tag: it was not typed by the owner
				item.origin === "task-notification" ? "background task" : null,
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

export function Rows({ items, live }: { items: ThreadItem[]; live: boolean }) {
	return (
		<>
			{items.map((item) => (
				<Row key={item.id} item={item} live={live} />
			))}
		</>
	);
}
