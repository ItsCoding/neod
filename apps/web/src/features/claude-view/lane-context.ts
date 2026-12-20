import type { AgentInfo, CrewMember } from "@neo/server";
import { type ComponentType, createContext, useContext } from "react";

// What a card or a row needs to open an agent's lane in place. It lives in its own module and imports no card and no row, so the
// cards can read it without an import cycle; the chat view provides it.

export interface LaneApi {
	terminalId: string;
	/** The Claude session of the thread; null while the pane runs none. */
	sessionId: string | null;
	/** The agents of the session's summary (a card finds its agent by the call's `agentId`). */
	agents: Record<string, AgentInfo>;
	/** The team's members (a teammate's lane is found by name). */
	members: CrewMember[];
	/** The chat view is in front: lanes hold a subscription only then (default true). */
	active?: boolean;
	/** The lane belongs to the earlier conversation (after /clear): it shows what it kept and asks the server for nothing. */
	earlier?: boolean;
	/** The lane of one agent, with its own subscription. */
	Lane: ComponentType<{ agentId: string }>;
}

export const LaneContext = createContext<LaneApi | null>(null);

/** Null in tests and in views that provide no lanes: a card then looks as it did without them. */
export function useLaneApi(): LaneApi | null {
	return useContext(LaneContext);
}
