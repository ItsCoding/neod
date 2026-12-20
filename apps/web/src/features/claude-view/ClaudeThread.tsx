import type { SessionSummary, ThreadItem } from "@neo/server";
import { useEffect, useMemo } from "react";
import { useStickToBottom } from "use-stick-to-bottom";
import { FullContext } from "./full";
import { HitContext } from "./hit-context";
import { LaneContext, useLaneApi } from "./lane-context";
import { atCap, THREAD_MAX_ITEMS, type ViewState } from "./store";
import { Chip, Rows } from "./ThreadRows";

/** Is Claude working on a turn right now: a call without a result is only "running" while this is true. */
export function isLive(state: Pick<ViewState, "status" | "summary">): boolean {
	return state.summary?.turn === "working" || state.status?.state === "busy";
}

function Queued({ summary }: { summary: SessionSummary | null }) {
	return (
		<>
			{(summary?.queued ?? []).map((text, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a queue is only ever appended to or cleared
				<div key={i} className="asst-msg asst-user cv-queued">
					<div className="cv-chips">
						<Chip>queued</Chip>
					</div>
					<div className="asst-ut">{text}</div>
				</div>
			))}
		</>
	);
}

/**
 * The rows of the earlier conversation (before /clear or /resume). Their agent views belong to that conversation: they keep what
 * they showed and ask the server for nothing.
 */
function EarlierRows({
	sessionId,
	items,
}: {
	sessionId: string;
	items: ThreadItem[];
}) {
	const api = useLaneApi();
	const earlier = useMemo(
		() => (api ? { ...api, sessionId, earlier: true } : null),
		[api, sessionId],
	);
	// the items' `src` offsets are in the earlier session's file, not the new one's: no "Show all", no image buttons (see FullContext)
	const rows = (
		<FullContext.Provider value={null}>
			<Rows items={items} live={false} />
		</FullContext.Provider>
	);
	return earlier ? (
		<LaneContext.Provider value={earlier}>{rows}</LaneContext.Provider>
	) : (
		rows
	);
}

/** The thread of one Claude Code session, read only. It sticks to the bottom while the owner is at the bottom. */
export function ClaudeThread({
	state,
	onLoadOlder,
	loadingOlder,
	hitId = null,
}: {
	state: ViewState;
	onLoadOlder: () => void;
	loadingOlder: boolean;
	/** The row the chat's search shows: the thread stops following the bottom while there is one. */
	hitId?: string | null;
}) {
	const { scrollRef, contentRef, isAtBottom, scrollToBottom, stopScroll } =
		useStickToBottom({ resize: "smooth", initial: "instant" });
	useEffect(() => {
		if (hitId !== null) stopScroll();
	}, [hitId, stopScroll]);
	const live = isLive(state);
	const empty =
		state.items.length === 0 &&
		!state.previous &&
		(state.summary?.queued.length ?? 0) === 0;
	return (
		<HitContext.Provider value={hitId}>
			<div className="asst-body cv-body">
				<div className="asst-thread scroll-thin" ref={scrollRef}>
					<div className="asst-col cv-col" ref={contentRef}>
						{state.olderCursor && atCap(state) ? (
							<div className="cv-cap">{`The chat keeps the newest ${THREAD_MAX_ITEMS.toLocaleString("en-US")} rows. Older ones are in the terminal's history.`}</div>
						) : state.olderCursor ? (
							<button
								type="button"
								className="cv-more cv-older"
								disabled={loadingOlder}
								onClick={onLoadOlder}
							>
								Load older messages
							</button>
						) : null}
						{state.previous ? (
							<>
								<EarlierRows
									sessionId={state.previous.sessionId}
									items={state.previous.items}
								/>
								<div className="asst-sys">
									<span>Earlier conversation (before /clear or /resume)</span>
								</div>
							</>
						) : null}
						{empty ? (
							<div className="cv-cap">Waiting for the first prompt</div>
						) : (
							<Rows items={state.items} live={live} />
						)}
						<Queued summary={state.summary} />
					</div>
				</div>
				{!isAtBottom ? (
					<div className="asst-jump">
						<button
							type="button"
							className="btn btn-sm"
							onClick={() => void scrollToBottom()}
						>
							Latest
						</button>
					</div>
				) : null}
			</div>
		</HitContext.Provider>
	);
}
