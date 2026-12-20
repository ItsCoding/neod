import type { AgentInfo, ToolCallItem } from "@neo/server";
import type { ReactElement } from "react";
import type { IconName } from "@/components/icons";
import { GENERIC, MCP } from "./generic";

/** What a header can know besides the call: the session's agents (their `finished`, name and colour come from the agent's meta). */
export interface CardEnv {
	agents?: Record<string, AgentInfo>;
}

export interface CardProps {
	item: ToolCallItem;
	live: boolean;
}

export interface CardSpec {
	verb: string;
	icon?: IconName;
	target(item: ToolCallItem): string | null;
	/** The result word of the header ("ok", "+1 -1", "3 files"); null falls back to ok / error. */
	result(item: ToolCallItem, live: boolean, env?: CardEnv): string | null;
	/** The header word of a call that has no result yet (default: "running" or "no result"); `live` is the turn state. */
	pending?(item: ToolCallItem, live: boolean, env?: CardEnv): string | null;
	/** A one-line row: no body to open (and no chevron). */
	slim?: boolean;
	/** False when the input does not have the shape this card reads: the generic card is shown instead. */
	fits?(item: ToolCallItem): boolean;
	Body(props: CardProps): ReactElement | null;
}

const cards = new Map<string, CardSpec>();

export function registerCard(names: readonly string[], spec: CardSpec): void {
	for (const name of names) cards.set(name, spec);
}

/** `mcp__*` gets the MCP card, a tool nobody registered the generic JSON card. */
export function cardFor(name: string): CardSpec {
	const known = cards.get(name);
	if (known) return known;
	return name.startsWith("mcp__") ? MCP : GENERIC;
}
