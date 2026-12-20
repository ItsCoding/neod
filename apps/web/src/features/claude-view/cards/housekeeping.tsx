import { Folded } from "./Folded";
import { text } from "./fields";
import { ResultText } from "./generic";
import { type CardSpec, registerCard } from "./registry";

const failed = (item: { result?: { isError: boolean } }) =>
	item.result?.isError === true;

const sendMessage: CardSpec = {
	verb: "Message",
	icon: "send",
	target(item) {
		const to =
			item.result?.view?.target ??
			text(item.input, "to") ??
			text(item.input, "recipient");
		return to ? `to ${to}` : "";
	},
	result(item) {
		return failed(item) || item.result?.view?.success === false
			? "failed"
			: null;
	},
	Body({ item }) {
		const message = text(item.input, "message") ?? text(item.input, "content");
		return message ? <div className="cv-bubble">{message}</div> : null;
	},
};

const taskStop: CardSpec = {
	verb: "Stop task",
	icon: "stop",
	slim: true,
	target(item) {
		const view = item.result?.view;
		if (view?.taskType && view.command)
			return `${view.taskType}: ${view.command}`;
		return text(item.input, "task_id") ?? "";
	},
	result: () => null,
	Body: () => null,
};

const monitor: CardSpec = {
	verb: "Monitor",
	icon: "activity",
	target: (item) => text(item.input, "description") ?? "",
	result: () => null,
	Body({ item }) {
		const command = text(item.input, "command");
		return command ? <Folded text={command} /> : null;
	},
};

const skill: CardSpec = {
	verb: "Skill",
	icon: "sparkles",
	slim: true,
	target(item) {
		const name = text(item.input, "skill") ?? item.result?.view?.commandName;
		return name ? `/${name}` : "";
	},
	result: () => null,
	Body: () => null,
};

const toolSearch: CardSpec = {
	verb: "ToolSearch",
	icon: "search",
	slim: true,
	target: (item) => text(item.input, "query") ?? "",
	result(item) {
		const matches = item.result?.view?.matches;
		if (failed(item) || matches === undefined) return null;
		return `${matches} ${matches === 1 ? "match" : "matches"}`;
	},
	Body: () => null,
};

const listAgents: CardSpec = {
	verb: "Agents",
	icon: "list",
	target: () => "agents",
	result: () => null,
	Body: ({ item }) => <ResultText item={item} live={false} />,
};

registerCard(["SendMessage"], sendMessage);
registerCard(["TaskStop"], taskStop);
registerCard(["Monitor"], monitor);
registerCard(["Skill"], skill);
registerCard(["ToolSearch"], toolSearch);
registerCard(["ListAgents"], listAgents);
