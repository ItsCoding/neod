import { FullContext } from "./full";
import { HitContext } from "./hit-context";
import type { LaneApi } from "./lane-context";
import { useLaneApi } from "./lane-context";
import { Rows } from "./ThreadRows";
import { TodoChecklist } from "./Todos";
import { useClaudeLane } from "./useClaudeLane";

const CLOSED_NOTE = {
	"session-changed": "This agent belongs to the earlier conversation",
	gone: "The agent's transcript is gone",
	"watch-closed": null,
} as const;

function Lane({ api, agentId }: { api: LaneApi; agentId: string }) {
	const { state, error } = useClaudeLane(
		api.terminalId,
		api.sessionId,
		agentId,
		api.active !== false,
		api.earlier === true,
	);
	const live = api.agents[agentId]?.finished !== true && state.closed === null;
	const note = state.closed ? CLOSED_NOTE[state.closed] : null;
	return (
		<div className="cv-lane scroll-thin" data-agent={agentId}>
			{error ? <div className="cv-warn">{error}</div> : null}
			{state.cutBefore ? (
				<div className="cv-cap">Earlier steps of this agent are not shown</div>
			) : null}
			{state.todos.length > 0 ? <TodoChecklist todos={state.todos} /> : null}
			{state.items.length === 0 && !error && !state.closed ? (
				<div className="cv-cap">Waiting for the agent's first step</div>
			) : (
				<Rows items={state.items} live={live} />
			)}
			{note ? <div className="cv-cap">{note}</div> : null}
		</div>
	);
}

/** One agent's live work, in a bounded box with its own scroll. It reads the chat view's `LaneContext`. */
export function LaneView({ agentId }: { agentId: string }) {
	const api = useLaneApi();
	// an agent's items come from its own transcript: their offsets are not the session's, so they get no "Show all"
	return api ? (
		<FullContext.Provider value={null}>
			<HitContext.Provider value={null}>
				<Lane key={agentId} api={api} agentId={agentId} />
			</HitContext.Provider>
		</FullContext.Provider>
	) : null;
}
