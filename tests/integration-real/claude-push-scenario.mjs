// Throwaway helper for the push and roster real-host tests (claude-roster.test.ts, claude-push.real-claude.test.ts). It is not shipped. It runs
// INSIDE the dev target, as the neo user, with the installed app's own code: the real terminal driver from @neo/host over ssh to
// localhost as the login user (the identity setup of claude-plugin-scenario.mjs), and the claude-view modules of the release.
//
//   node claude-push-scenario.mjs probe <terminal id>      probeSession against the host: the Resolved
//   node claude-push-scenario.mjs notify <plugin|plain> <terminal id>...  a NotifyLoop on the host over those neo tmux sessions: MSG lines
//   node claude-push-scenario.mjs read <home-relative path>  a transcript (`.claude/projects/<folder>/<uuid>.jsonl`) as text: {ok, text}
//
// Protocol as in claude-plugin-scenario.mjs: `CHECKPOINT <name>` waits for a line on stdin, the last line is `RESULT <json>`.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const app = "/opt/neo/current/app";
const Database = createRequire(`${app}/package.json`)("better-sqlite3");
const { loadKeyFile } = await import(`${app}/dist/secrets/keyfile.js`);
const { decrypt } = await import(`${app}/dist/secrets/cipher.js`);
const { createHost } = await import(
	`${app}/node_modules/@neo/host/dist/index.js`
);
const { probeSession } = await import(`${app}/dist/claude-view/probe.js`);
const { ClaudeNotifier } = await import(`${app}/dist/claude-view/notifier.js`);
const { NotifyLoop } = await import(`${app}/dist/claude-view/notify-loop.js`);
const { Roster } = await import(`${app}/dist/claude-view/roster.js`);
const { EventHub } = await import(`${app}/dist/claude-view/events.js`);

const loginUser = /^NEO_LOGIN_USER=(.*)$/m.exec(
	readFileSync("/etc/neo/neo.env", "utf8"),
)?.[1];
if (!loginUser) throw new Error("no NEO_LOGIN_USER in /etc/neo/neo.env");

const db = new Database("/var/lib/neo/neo.db", { readonly: true });
const row = db
	.prepare("select name, private_key_enc from ssh_key where is_default = 1")
	.get();
if (!row) throw new Error("no default ssh key");
const privateKey = decrypt(
	loadKeyFile("/var/lib/neo/secret.key"),
	row.private_key_enc,
	row.name,
);

const identity = {
	async open(target) {
		if (
			target.host !== "localhost" ||
			target.port !== 22 ||
			target.user !== loginUser
		) {
			throw new Error(`unexpected target ${JSON.stringify(target)}`);
		}
		const dir = mkdtempSync("/tmp/neo-test-ssh-");
		const keyFile = join(dir, "key");
		const knownHostsFile = join(dir, "known_hosts");
		writeFileSync(keyFile, privateKey, { mode: 0o600 });
		writeFileSync(knownHostsFile, "", { mode: 0o600 });
		return {
			keyFile,
			knownHostsFile,
			async dispose() {
				rmSync(dir, { recursive: true, force: true });
			},
		};
	},
};

const { terminal } = createHost(
	{ NEO_HOST: "real" },
	{ terminal: { loginUser, identity } },
);
const run = (options) => terminal.runScript(options);

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
async function checkpoint(name, detail = "") {
	console.log(`CHECKPOINT ${name} ${detail}`.trim());
	await lines.next();
}
const result = (value) => console.log(`RESULT ${JSON.stringify(value)}`);

async function until(test, ms) {
	const end = Date.now() + ms;
	for (;;) {
		if (test()) return true;
		if (Date.now() > end) return false;
		await sleep(50);
	}
}

const [step, arg] = process.argv.slice(2);

if (step === "probe") {
	const resolved = await probeSession(run, undefined, arg ?? "");
	result(resolved);
	process.exit(0);
}

if (step === "notify") {
	// The real loop and notifier against the host, with a notify that only prints what it was asked to send: `MSG {"push": ...}`.
	// `plugin`: an EventHub holds the plugin link and its events are printed too (`EVENT`, event name and error code only).
	const ids = process.argv.slice(4);
	const hub =
		arg === "plugin" ? new EventHub({ driver: () => terminal }) : undefined;
	hub?.subscribe("host", (event) =>
		console.log(
			`EVENT ${JSON.stringify({ at: Date.now(), event: event.event, error: event.error ?? null, session: event.session })}`,
		),
	);
	const notifier = new ClaudeNotifier({
		notify: {
			send: async (event, options) => {
				console.log(
					`MSG ${JSON.stringify({ at: Date.now(), push: { key: event.key, kind: event.kind, title: event.title, body: event.body, href: event.href }, only: options?.only ?? null })}`,
				);
				return { idle: false, delivered: 1, failed: 0, held: 0 };
			},
			eventOn: () => true,
			deviceCount: () => 1,
		},
		watched: () => false,
		limits: { waitGraceMs: 2_000, minTurnMs: 0, cooldownMs: 0, perHour: 100 },
	});
	const loop = new NotifyLoop({
		notifier,
		roster: new Roster({ run: () => run }),
		...(hub ? { events: hub } : {}),
		sessions: () =>
			ids.map((id) => ({
				id,
				name: `session ${id}`,
				target: "host",
				state: "running",
			})),
		isMachine: async () => false,
		enabled: () => true,
		read: (options) => terminal.readClaudeTranscript(options),
		limits: { pollMs: 2_000 },
	});
	loop.start();
	await checkpoint("watching");
	loop.stop();
	await hub?.stop();
	result({ transport: hub ? hub.transport("host") : "off" });
	process.exit(0);
}

if (step === "read") {
	// only a session transcript of the login user, by the path the probe gave: nothing else of the home is read
	if (
		!/^\.claude\/projects\/[A-Za-z0-9-]{1,255}\/[0-9a-f-]{36}\.jsonl$/.test(
			arg ?? "",
		)
	)
		throw new Error("not a transcript path");
	const out = await run({
		script: 'cat -- "$HOME/$1"',
		args: [arg],
		timeoutMs: 20_000,
	});
	// a transcript is larger than a pipe: exit only after stdout has taken the whole line
	await new Promise((done) =>
		process.stdout.write(
			`RESULT ${JSON.stringify({ ok: true, text: out.stdout })}\n`,
			done,
		),
	);
	process.exit(0);
}

throw new Error(`unknown step ${step}`);
