import type { ToolCallItem } from "@neo/server";
import { agentColor } from "@neo/shared";
import { useState } from "react";
import { useLaneApi } from "../lane-context";
import { text } from "./fields";
import { ResultText } from "./generic";
import { type CardEnv, type CardSpec, registerCard } from "./registry";

const failed = (item: { result?: { isError: boolean } }) =>
	item.result?.isError === true;
const plural = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;

// Agent and the older name Task -------------------------------------------------------------------------------------

/** The agent a call started, as the session's summary knows it. */
const agentOf = (item: ToolCallItem, env?: CardEnv) =>
	item.agentId ? env?.agents?.[item.agentId] : undefined;

/** Shows and hides the agent's own transcript in place. Nothing without a lane API (tests, views without lanes). */
function AgentWork({ item, name }: { item: ToolCallItem; name?: string }) {
	const api = useLaneApi();
	const [shown, setShown] = useState(false);
	if (!api) return null;
	// a subagent is found by the id of its call; a teammate (its own session) by its name in the team
	const lane =
		item.agentId ??
		(name ? api.members.find((m) => m.name === name)?.lane : undefined);
	if (!lane)
		return (
			<div className="cv-cap">The agent's transcript is not there yet</div>
		);
	const Lane = api.Lane;
	return (
		<>
			<button
				type="button"
				className="cv-more"
				aria-expanded={shown}
				onClick={() => setShown((value) => !value)}
			>
				{shown ? "Hide the agent's work" : "Show the agent's work"}
			</button>
			{shown ? <Lane agentId={lane} /> : null}
		</>
	);
}

const agent: CardSpec = {
	verb: "Agent",
	icon: "sparkles",
	target: (item) => text(item.input, "description") ?? "",
	result(item, _live, env) {
		if (failed(item)) return null;
		if (agentOf(item, env)?.finished) return "finished";
		const view = item.result?.view;
		if (view?.isAsync) return "running in the background";
		return view?.status ?? null;
	},
	pending: (item, _live, env) =>
		agentOf(item, env)?.finished ? "finished" : null,
	Body({ item }) {
		const api = useLaneApi();
		const info = item.agentId ? api?.agents[item.agentId] : undefined;
		const view = item.result?.view;
		const kind =
			info?.agentType ?? view?.agentType ?? text(item.input, "subagent_type");
		const name = info?.name ?? view?.name ?? text(item.input, "name");
		const color = agentColor(
			info?.color ??
				view?.color ??
				api?.members.find((m) => m.name === name)?.color,
		);
		return (
			<>
				<div className="cv-badges">
					{color ? (
						<span className={`cv-dot is-${color}`} aria-hidden="true" />
					) : null}
					{kind ? <span className="cv-chip">{kind}</span> : null}
					{name ? <span className="cv-badge">{name}</span> : null}
					{view?.resolvedModel ? (
						<span className="cv-badge">{view.resolvedModel}</span>
					) : null}
				</div>
				<ResultText item={item} live={false} />
				<AgentWork item={item} name={name} />
			</>
		);
	},
};

// WebFetch and WebSearch ------------------------------------------------------------------------------------------------

function host(url: string | undefined): string {
	if (!url) return "";
	try {
		return new URL(url).hostname || url;
	} catch {
		return url;
	}
}

const webFetch: CardSpec = {
	verb: "WebFetch",
	icon: "globe",
	target: (item) => host(text(item.input, "url")),
	result(item) {
		if (failed(item)) return null;
		const view = item.result?.view;
		if (view?.code === undefined) return null;
		return view.codeText ? `${view.code} ${view.codeText}` : `${view.code}`;
	},
	Body({ item }) {
		const prompt = text(item.input, "prompt");
		return (
			<>
				{prompt ? <div className="cv-cap">{prompt}</div> : null}
				<ResultText item={item} live={false} />
			</>
		);
	},
};

const webSearch: CardSpec = {
	verb: "WebSearch",
	icon: "search",
	target: (item) => text(item.input, "query") ?? "",
	result(item) {
		if (failed(item)) return null;
		const count = item.result?.view?.searchCount;
		return count === undefined ? null : plural(count, "search", "searches");
	},
	Body({ item }) {
		const links = item.result?.view?.links;
		// Title and address as text, never an anchor: the address comes from a web page the model read.
		if (links && links.length > 0)
			return (
				<ul className="cv-links">
					{links.map((link, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: static list
						<li key={i}>
							{link.title ? <span>{link.title}</span> : null}
							<span className="cv-cap">{link.url}</span>
						</li>
					))}
				</ul>
			);
		return <ResultText item={item} live={false} />;
	},
};

registerCard(["Agent", "Task"], agent);
registerCard(["WebFetch"], webFetch);
registerCard(["WebSearch"], webSearch);
