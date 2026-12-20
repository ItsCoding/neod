// Throwaway helper for claude-approvals.real-claude.test.ts. It is not shipped. It runs INSIDE the dev target, as the login user,
// and stands in for neo: it listens on the approve socket the decision hook connects to, writes one JSON log line per request with
// METADATA ONLY (never a command, a path, a message or a text), and answers by the first rule of the plan that matches.
//
//   node claude-fake-neo.mjs <socket> <log> <plan.json>
//
// plan.json: [{ "session"?, "event"?, "tool"?, "afterMs"?, "reply"?: {verdict, message?, always?, alwaysIndex?, confirmBypass?, content?},
//               "answerList"?: [string, ...] }]
// A rule without `reply` never answers (the hook waits for its own timeout). `answerList` fills `reply.answers` from the question
// texts of the request, in order. The process ends when its stdin closes (the test's docker exec goes away).
import { appendFileSync, chmodSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";

const [socketPath, logPath, planPath] = process.argv.slice(2);
const plan = JSON.parse(readFileSync(planPath, "utf8"));
const kind = (v) =>
	Array.isArray(v) ? "array" : v === null ? "null" : typeof v;
/** The keys and value TYPES of a tool input (never a value), and the keys of what a question and its options carry. */
const shapeOf = (input) => {
	const inputShape = {};
	const nestedKeys = new Set();
	if (input && typeof input === "object")
		for (const [k, v] of Object.entries(input)) inputShape[k] = kind(v);
	for (const q of Array.isArray(input?.questions) ? input.questions : []) {
		for (const k of Object.keys(q ?? {})) nestedKeys.add(`questions[].${k}`);
		for (const o of Array.isArray(q?.options) ? q.options : [])
			for (const k of Object.keys(o ?? {}))
				nestedKeys.add(`questions[].options[].${k}`);
	}
	return { inputShape, nestedKeys: [...nestedKeys] };
};
const log = (entry) => appendFileSync(logPath, `${JSON.stringify(entry)}\n`);

rmSync(socketPath, { force: true });
const server = createServer((socket) => {
	const connectedAt = Date.now();
	let buffer = "";
	let meta = null;
	let timer = null;
	let answeredAt = null;
	socket.on("error", () => {});
	socket.on("close", () => {
		if (timer) clearTimeout(timer);
		log({
			...(meta ?? { unparsed: true }),
			connectedAt,
			answeredAt,
			closedAt: Date.now(),
		});
	});
	socket.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		const nl = buffer.indexOf("\n");
		if (nl < 0 || meta) return;
		let request;
		try {
			request = JSON.parse(buffer.slice(0, nl));
		} catch {
			socket.destroy();
			return;
		}
		meta = {
			at: Date.now(),
			id: request.id,
			event: request.event,
			tool: request.tool ?? null,
			toolUse: request.toolUse ?? null,
			session: request.session,
			elicitation: request.elicitation ?? null,
			mode: request.mode ?? null,
			suggestions: Array.isArray(request.suggestions)
				? request.suggestions.map((s) => `${s?.type}:${s?.destination ?? ""}`)
				: [],
			questions: Array.isArray(request.input?.questions)
				? request.input.questions.length
				: 0,
			planChars:
				typeof request.input?.plan === "string" ? request.input.plan.length : 0,
			wait: request.wait ?? null,
			...shapeOf(request.input),
			// the hook's symlink resolution: only whether a path came, and whether the file sits under the folder
			hasRealRoot: typeof request.realRoot === "string",
			hasRealFile: typeof request.realFile === "string",
			realInside:
				typeof request.realRoot === "string" &&
				typeof request.realFile === "string" &&
				request.realFile.startsWith(`${request.realRoot}/`),
		};
		// a request is on the log from the moment it arrives (closedAt null); the line is written again when it closes
		log({ ...meta, connectedAt, answeredAt: null, closedAt: null });
		const rule = plan.find(
			(r) =>
				(r.session === undefined || r.session === request.session) &&
				(r.event === undefined || r.event === request.event) &&
				(r.tool === undefined || r.tool === (request.tool ?? null)),
		);
		if (!rule?.reply) return;
		timer = setTimeout(() => {
			const reply = { v: 1, id: request.id, ...rule.reply };
			if (rule.answerList) {
				const asked = (request.input?.questions ?? []).map((q) => q.question);
				reply.answers = Object.fromEntries(
					asked.map((question, i) => [question, rule.answerList[i] ?? "x"]),
				);
			}
			answeredAt = Date.now();
			socket.write(`${JSON.stringify(reply)}\n`);
			socket.end();
		}, rule.afterMs ?? 0);
	});
});
server.listen(socketPath, () => {
	chmodSync(socketPath, 0o600);
	console.log("listening");
});
process.stdin.resume();
process.stdin.on("end", () => {
	server.close();
	rmSync(socketPath, { force: true });
	process.exit(0);
});
