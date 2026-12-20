// Throwaway helper for claude-approvals.real-claude.test.ts. It is not shipped. A hand-written stdio MCP server (JSON-RPC, one
// message per line, no SDK) with two tools: `ask_form` sends `elicitation/create` with a {name: string} form and returns
// "got <name>"; `ask_url` sends a `mode: "url"` elicitation (a browser sign-in) and returns what the client did.
import { createInterface } from "node:readline";

const send = (message) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let nextId = 1000;
const waiting = new Map();
const ask = (params) =>
	new Promise((resolve) => {
		const id = nextId++;
		waiting.set(id, resolve);
		send({ id, method: "elicitation/create", params });
	});

const TOOLS = [
	{
		name: "ask_form",
		description: "Asks the user for a name with a form and returns it.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "ask_url",
		description: "Asks the user to sign in at a web page.",
		inputSchema: { type: "object", properties: {} },
	},
];

async function call(id, name) {
	const text = (value) =>
		send({ id, result: { content: [{ type: "text", text: value }] } });
	if (name === "ask_form") {
		const answer = await ask({
			message: "Which name should I use?",
			requestedSchema: {
				type: "object",
				properties: { name: { type: "string", title: "Name" } },
				required: ["name"],
			},
		});
		text(
			answer?.action === "accept"
				? `got ${answer.content?.name ?? ""}`
				: `no ${answer?.action ?? "answer"}`,
		);
	} else if (name === "ask_url") {
		const answer = await ask({
			mode: "url",
			url: "https://example.com/signin",
			elicitationId: "url-1",
			message: "Sign in at the page",
		});
		text(`url ${answer?.action ?? "no answer"}`);
	} else send({ id, error: { code: -32601, message: "unknown tool" } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		return;
	}
	if (message.method === "initialize") {
		send({
			id: message.id,
			result: {
				protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "form", version: "1.0.0" },
			},
		});
	} else if (message.method === "tools/list")
		send({ id: message.id, result: { tools: TOOLS } });
	else if (message.method === "tools/call")
		void call(message.id, message.params?.name);
	else if (message.id !== undefined && waiting.has(message.id)) {
		waiting.get(message.id)(message.result);
		waiting.delete(message.id);
	} else if (message.id !== undefined && message.method)
		send({ id: message.id, result: {} });
});
