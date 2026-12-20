// Live check of the neo bridge mod inside a REAL Claude Code process with NO account: a dummy API key, a fake Messages API
// on 127.0.0.1 (ANTHROPIC_BASE_URL) and a fake neo on a unix socket. Everything lives under the throw-away home
// (a folder you give it): the real ~/.claude, credentials and sessions are never read.
// Usage: node live-mod.mjs <throw-away-home-dir> <path to claude> <mod dir>
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const [home, claudeBin, modDir] = process.argv.slice(2);
if (!home || !claudeBin || !modDir)
	throw new Error("usage: live-mod.mjs <home> <claude> <mod dir>");
const work = join(home, "work");
const sock = join(home, "n.sock");
const token = "test-token-0123456789abcdef0123";
mkdirSync(work, { recursive: true });
rmSync(sock, { force: true });

const log = { polls: [], api: [], stdout: [], stderr: [] };
const queue = [];
let polls = 0;

// ---- fake neo: the inbox the mod polls
const neo = createServer((req, res) => {
	let body = "";
	req.on("data", (d) => {
		body += d;
	});
	req.on("end", () => {
		if (req.headers.authorization !== `Bearer ${token}`) {
			res.statusCode = 401;
			res.end("{}");
			return;
		}
		polls += 1;
		const parsed = JSON.parse(body || "{}");
		log.polls.push({
			n: polls,
			path: req.url,
			state: parsed.state,
			acks: parsed.acks,
		});
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify({ v: 1, messages: queue.splice(0, 5) }));
	});
});
await new Promise((r) => neo.listen(sock, r));

// ---- fake Messages API: always answers "ok" and records what the model was sent
const api = createServer((req, res) => {
	let body = "";
	req.on("data", (d) => {
		body += d;
	});
	req.on("end", () => {
		let parsed = {};
		try {
			parsed = JSON.parse(body);
		} catch {}
		const text = JSON.stringify(parsed.messages ?? "");
		log.api.push({
			method: req.method,
			url: req.url,
			hasPing: text.includes("ping from neo"),
			bareUser:
				text.includes('"text":"ping from neo"') ||
				text.includes('"content":"ping from neo"'),
			plugin: text.includes("plugin sent a message"),
			bytes: body.length,
		});
		if (
			!req.url?.startsWith("/v1/messages") ||
			req.url.includes("count_tokens")
		) {
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ input_tokens: 10 }));
			return;
		}
		const model = parsed.model ?? "claude-sonnet-5-5";
		if (parsed.stream === false) {
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					id: "msg_1",
					type: "message",
					role: "assistant",
					model,
					content: [{ type: "text", text: "ok" }],
					stop_reason: "end_turn",
					usage: { input_tokens: 5, output_tokens: 1 },
				}),
			);
			return;
		}
		res.setHeader("content-type", "text/event-stream");
		const ev = (name, data) =>
			res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
		ev("message_start", {
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model,
				content: [],
				stop_reason: null,
				usage: { input_tokens: 5, output_tokens: 1 },
			},
		});
		ev("content_block_start", {
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		});
		ev("content_block_delta", {
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "ok" },
		});
		ev("content_block_stop", { type: "content_block_stop", index: 0 });
		ev("message_delta", {
			type: "message_delta",
			delta: { stop_reason: "end_turn", stop_sequence: null },
			usage: { output_tokens: 2 },
		});
		ev("message_stop", { type: "message_stop" });
		res.end();
	});
});
await new Promise((r) => api.listen(0, "127.0.0.1", r));
const apiPort = api.address().port;

const configPath = join(home, "bridge.json");
writeFileSync(
	configPath,
	JSON.stringify({
		v: 1,
		socket: sock,
		token,
		pollMs: 700,
	}),
);

const env = {
	PATH: "/usr/bin:/bin:/opt/homebrew/bin",
	HOME: home,
	CLAUDE_CONFIG_DIR: join(home, "cfg"),
	ANTHROPIC_BASE_URL: `http://127.0.0.1:${apiPort}`,
	ANTHROPIC_API_KEY: "dummy-key-not-real",
	NEO_BRIDGE_CONFIG: configPath,
	DISABLE_TELEMETRY: "1",
	DISABLE_AUTOUPDATER: "1",
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
};
// mode "reload": the session starts WITHOUT the mod; the mod is installed from a local marketplace by another process
// while it runs, then `/reload-plugins` is typed. Default mode: --plugin-dir at launch.
const reload = process.argv[5] === "reload";
const args = [
	"-p",
	"--input-format",
	"stream-json",
	"--output-format",
	"stream-json",
	"--verbose",
	"--dangerously-skip-permissions",
];
if (!reload) args.push("--plugin-dir", modDir);
const child = spawn(claudeBin, args, {
	cwd: work,
	env,
	stdio: ["pipe", "pipe", "pipe"],
});
const user = (text) =>
	child.stdin.write(
		`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`,
	);
child.stdout.on("data", (d) => log.stdout.push(String(d).slice(0, 20000)));
child.stderr.on("data", (d) => log.stderr.push(String(d).slice(0, 400)));
let exited = null;
child.on("exit", (code, signal) => {
	exited = { code, signal };
});

const wait = async (cond, ms) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (cond()) return true;
		await new Promise((r) => setTimeout(r, 100));
	}
	return false;
};
const result = {};
if (process.argv[5] === "down") {
	// neo is not there: the socket does not exist. The session must start, answer prompts and report the state.
	neo.close();
	rmSync(sock, { force: true });
	await new Promise((r) => setTimeout(r, 4000));
	user("/neo-status");
	user("hello");
	result.sessionAnswered = await wait(
		() =>
			log.api.some(
				(a) =>
					a.url?.startsWith("/v1/messages?") && !a.url.includes("count_tokens"),
			),
		30000,
	);
	await new Promise((r) => setTimeout(r, 2000));
	result.statusLine = log.stdout.join("").match(/neo bridge:[^"\\]*/)?.[0];
	child.kill("SIGTERM");
	await new Promise((r) => setTimeout(r, 500));
	api.close();
	console.log(JSON.stringify(result, null, 1));
	process.exit(0);
}
if (reload) {
	user("hello");
	result.sessionRunningWithoutMod = await wait(
		() => log.api.some((a) => a.url?.startsWith("/v1/messages?")),
		30000,
	);
	await new Promise((r) => setTimeout(r, 3000));
	result.pollsBeforeInstall = polls;
	const market = join(home, "marketplace");
	rmSync(market, { recursive: true, force: true });
	mkdirSync(join(market, ".claude-plugin"), { recursive: true });
	cpSync(modDir, join(market, "neo-bridge"), {
		recursive: true,
		filter: (p) => !p.includes("/tests"),
	});
	writeFileSync(
		join(market, ".claude-plugin", "marketplace.json"),
		JSON.stringify({
			name: "neo-livecheck",
			owner: { name: "neo" },
			plugins: [
				{
					name: "neo-bridge",
					source: "./neo-bridge",
					description: "live check",
				},
			],
		}),
	);
	const add = spawnSync(
		claudeBin,
		["plugin", "marketplace", "add", market, "--scope", "user"],
		{ env, encoding: "utf8" },
	);
	const inst = spawnSync(
		claudeBin,
		["plugin", "install", "neo-bridge@neo-livecheck", "--scope", "user"],
		{ env, encoding: "utf8" },
	);
	result.install = {
		add: add.status,
		install: inst.status,
		out: `${add.stdout}${add.stderr}${inst.stdout}${inst.stderr}`.slice(0, 300),
	};
	await new Promise((r) => setTimeout(r, 2500));
	result.pollsAfterInstallBeforeReload = polls;
	user("/reload-plugins");
	await new Promise((r) => setTimeout(r, 4000));
}
result.firstPoll = await wait(() => polls > 0, 20000);
if (result.firstPoll) {
	queue.push({ id: "p1", kind: "prompt", text: "ping from neo" });
	result.promptReachedModel = await wait(
		() => log.api.some((a) => a.hasPing),
		20000,
	);
	queue.push({ id: "c1", kind: "command", command: "context", args: "" });
	queue.push({ id: "c2", kind: "command", command: "login", args: "" });
	queue.push({ id: "x1", kind: "shell", text: "rm -rf /" });
	await wait(
		() => log.polls.some((p) => (p.acks ?? []).some((a) => a.id === "x1")),
		20000,
	);
	// which built-in commands answer with text when run from a mod (the allowlist in the config names them)
	for (const name of ["cost", "usage", "model", "compact", "clear"]) {
		queue.push({ id: `k-${name}`, kind: "command", command: name, args: "" });
		await wait(
			() =>
				log.polls.some((p) => (p.acks ?? []).some((a) => a.id === `k-${name}`)),
			40000,
		);
	}
}
result.exited = exited;
child.kill("SIGTERM");
await new Promise((r) => setTimeout(r, 500));
if (!exited) child.kill("SIGKILL");
neo.close();
api.close();
result.acks = log.polls
	.flatMap((p) => p.acks ?? [])
	.map((a) => ({
		id: a.id,
		outcome: a.outcome,
		text: a.text ? a.text.slice(0, 160) : undefined,
	}));
result.states = [...new Set(log.polls.map((p) => p.state))];
result.pollCount = log.polls.length;
result.apiRequests = log.api.map((a) => ({
	url: a.url,
	hasPing: a.hasPing,
	bareUser: a.bareUser,
	plugin: a.plugin,
}));
result.stderrHead = log.stderr.slice(0, 3);
result.stdoutHead = log.stdout.slice(0, 3);
console.log(JSON.stringify(result, null, 1));
