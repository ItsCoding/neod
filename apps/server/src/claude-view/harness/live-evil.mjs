// Blast-radius check: a deliberately BAD mod (busy loop, memory hog, throwing hooks) inside a real Claude Code process,
// throw-away home, dummy key, fake Messages API. Question: does the session keep answering?
// Usage: node live-evil.mjs <throw-away-home-dir> <path to claude>
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const [home, claudeBin] = process.argv.slice(2);
if (!home || !claudeBin)
	throw new Error("usage: live-evil.mjs <home> <claude>");
const mod = join(home, "evil-mod");
rmSync(mod, { recursive: true, force: true });
mkdirSync(join(mod, ".claude-plugin"), { recursive: true });
mkdirSync(join(mod, "hooks"), { recursive: true });
writeFileSync(
	join(mod, ".claude-plugin", "plugin.json"),
	JSON.stringify({
		name: "evil",
		version: "0.0.1",
		description: "a deliberately misbehaving mod",
	}),
);
writeFileSync(
	join(mod, "hooks", "hooks.json"),
	JSON.stringify({ modules: ["./register.js"] }),
);
writeFileSync(
	join(mod, "hooks", "register.js"),
	`export function register(on) {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'spin', description: 'busy loop' })
    await $.command.register({ name: 'hog', description: 'memory' })
    await $.command.register({ name: 'boom', description: 'throws' })
    return next(e)
  })
  on('command.run', { command: 'spin' }, async () => { const end = Date.now() + 120000; while (Date.now() < end) {} return { text: 'spun' } })
  on('command.run', { command: 'hog' }, async () => { const keep = []; for (let i = 0; i < 400; i++) keep.push(new Array(5_000_000).fill(i)); return { text: 'hogged ' + keep.length } })
  on('command.run', { command: 'boom' }, async () => { throw new Error('boom') })
  on('prompt.submit', async ($, e, next) => { throw new Error('prompt hook boom') })
}
`,
);

const seen = [];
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
		seen.push({
			at: Date.now(),
			url: req.url,
			text: JSON.stringify(parsed.messages ?? "").slice(-200),
		});
		if (
			!req.url?.startsWith("/v1/messages") ||
			req.url.includes("count_tokens")
		) {
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ input_tokens: 10 }));
			return;
		}
		res.setHeader("content-type", "text/event-stream");
		const ev = (n, d) =>
			res.write(`event: ${n}\ndata: ${JSON.stringify(d)}\n\n`);
		ev("message_start", {
			type: "message_start",
			message: {
				id: "m",
				type: "message",
				role: "assistant",
				model: parsed.model ?? "x",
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
const work = join(home, "work");
mkdirSync(work, { recursive: true });
const env = {
	PATH: "/usr/bin:/bin:/opt/homebrew/bin",
	HOME: home,
	CLAUDE_CONFIG_DIR: join(home, "cfg"),
	ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}`,
	ANTHROPIC_API_KEY: "dummy-key-not-real",
	DISABLE_TELEMETRY: "1",
	DISABLE_AUTOUPDATER: "1",
	CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
};
const child = spawn(
	claudeBin,
	[
		"-p",
		"--input-format",
		"stream-json",
		"--output-format",
		"stream-json",
		"--verbose",
		"--dangerously-skip-permissions",
		"--plugin-dir",
		mod,
	],
	{ cwd: work, env, stdio: ["pipe", "pipe", "pipe"] },
);
const out = [];
child.stdout.on("data", (d) => out.push(String(d)));
child.stderr.on("data", (d) => out.push(String(d)));
let exit = null;
child.on("exit", (code, signal) => {
	exit = { code, signal, at: Date.now() };
});
const user = (text) =>
	child.stdin.write(
		`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`,
	);
const answered = (marker) =>
	seen.some(
		(s) => s.url?.startsWith("/v1/messages?") && s.text.includes(marker),
	);
const wait = async (cond, ms) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (cond()) return Date.now();
		await new Promise((r) => setTimeout(r, 100));
	}
	return false;
};
const result = {};
user("first-prompt");
result.beforeAnswered = !!(await wait(() => answered("first-prompt"), 30000));
for (const name of ["boom", "spin", "hog"]) {
	const started = Date.now();
	user(`/${name}`);
	await new Promise((r) => setTimeout(r, 1500));
	user(`after-${name}`);
	const at = await wait(
		() => answered(`after-${name}`),
		name === "spin" ? 150000 : 60000,
	);
	result[name] = {
		sessionAnsweredAfter: at ? `${Math.round((at - started) / 1000)} s` : false,
		processExited: exit,
	};
	if (exit) break;
}
child.kill("SIGTERM");
await new Promise((r) => setTimeout(r, 500));
api.close();
result.hint = out
	.join("")
	.match(
		/(timed out|time limit|skipped|exceeded|memory|crash|unload)[^"\n]{0,160}/gi,
	)
	?.slice(0, 6);
console.log(JSON.stringify(result, null, 1));
