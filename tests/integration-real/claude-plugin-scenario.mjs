// Throwaway helper for claude-plugin.test.ts and claude-plugin.real-claude.test.ts. It is not shipped. It runs INSIDE the dev
// target, as the neo user, with the installed app's own code: the real terminal driver from @neo/host over ssh to localhost as
// the login user (the identity setup of terminal-driver-scenario.mjs), and the claude-view modules of the release.
//
//   node claude-plugin-scenario.mjs install              installPlugin, then pluginStatus
//   node claude-plugin-scenario.mjs events               an EventHub on the host: the link, the first event, a killed forward
//   node claude-plugin-scenario.mjs reload <session id>  reloadSession of one neo terminal session
//   node claude-plugin-scenario.mjs status              pluginStatus only
//   node claude-plugin-scenario.mjs remove               removePlugin, then pluginStatus
//   node claude-plugin-scenario.mjs watch <session id> [probe ms]   a ClaudeViewService on the host: prints MSG lines
//
// Prints `CHECKPOINT <name>` and waits for a line on stdin there (the test works on the machine meanwhile), `EVENT <json>` and
// `MSG <json>` lines as things arrive (times are Date.now() of this container, the same clock as the test's `date`), and a
// last line `RESULT <json>`.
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
const { installPlugin, pluginStatus, removePlugin } = await import(
	`${app}/dist/claude-view/install.js`
);
const { EventHub } = await import(`${app}/dist/claude-view/events.js`);
const { reloadSession } = await import(`${app}/dist/claude-view/reload.js`);
const { ClaudeViewService } = await import(
	`${app}/dist/claude-view/service.js`
);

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

const [step, arg, arg2] = process.argv.slice(2);

if (step === "install") {
	let failure = null;
	try {
		await installPlugin(run, undefined, "this machine");
	} catch (error) {
		failure = {
			code: error?.code ?? null,
			step: error?.step ?? null,
			message: String(error?.message ?? error),
		};
	}
	const status = await pluginStatus(run, undefined, new Set());
	result({ failure, ...status });
	process.exit(0);
}

if (step === "status") {
	result(await pluginStatus(run, undefined, new Set()));
	process.exit(0);
}

if (step === "remove") {
	await removePlugin(run, undefined);
	const status = await pluginStatus(run, undefined, new Set());
	result(status);
	process.exit(0);
}

if (step === "reload") {
	const reloaded = await reloadSession(run, undefined, arg ?? "");
	result(reloaded);
	process.exit(0);
}

if (step === "events") {
	const hub = new EventHub({ driver: () => terminal });
	const events = [];
	const transports = [];
	let last = "";
	const sample = setInterval(() => {
		const now = hub.transport("host");
		if (now !== last) {
			last = now;
			transports.push({ at: Date.now(), transport: now });
		}
	}, 50);
	hub.subscribe("host", (event) => {
		const seen = {
			at: Date.now(),
			event: event.event,
			session: event.session,
			pane: event.pane ?? null,
		};
		events.push(seen);
		console.log(`EVENT ${JSON.stringify(seen)}`);
	});
	const release = hub.acquire("host");
	const linked = await until(() => hub.transport("host") === "socket", 30_000);
	await checkpoint(linked ? "linked" : "not-linked");
	const first = await until(() => events.length >= 1, 10_000);
	// The test kills the forward here, and fires a hook while it is down.
	const firstAt = Date.now();
	await checkpoint(first ? "first" : "no-first");
	const second = await until(
		() => events.some((e) => e.session.endsWith("0002")),
		45_000,
	);
	const wentDown = await until(
		() => transports.some((t) => t.at >= firstAt && t.transport !== "socket"),
		20_000,
	);
	const relinked = await until(
		() => hub.transport("host") === "socket",
		45_000,
	);
	// The test fires one more hook here: it has to reach neo through the new forward, not through the spool.
	await checkpoint(relinked ? "relinked" : "not-relinked");
	const third = await until(
		() => events.some((e) => e.session.endsWith("0003")),
		10_000,
	);
	clearInterval(sample);
	result({
		linked,
		first,
		second,
		wentDown,
		relinked,
		third,
		transportAfter: hub.transport("host"),
		events,
		transports,
	});
	release();
	await hub.stop();
	process.exit(0);
}

if (step === "watch") {
	const hub = new EventHub({ driver: () => terminal });
	hub.subscribe("host", (event) =>
		console.log(
			`EVENT ${JSON.stringify({ at: Date.now(), event: event.event, session: event.session, pane: event.pane ?? null, tmux: event.tmux ?? null })}`,
		),
	);
	const service = new ClaudeViewService({
		driver: () => terminal,
		events: hub,
		...(arg2 ? { limits: { probeMs: Number(arg2) } } : {}),
	});
	const handle = await service.open("host", arg ?? "");
	const stop = handle.onChange(() => {
		for (const message of handle.drain()) {
			const at = Date.now();
			const brief =
				message.type === "snapshot"
					? {
							type: "snapshot",
							sessionId: message.sessionId,
							state: message.status.state,
						}
					: message.type === "status"
						? {
								type: "status",
								state: message.status.state,
								waitingFor: message.status.waitingFor ?? null,
							}
						: { type: message.type };
			console.log(`MSG ${JSON.stringify({ at, ...brief })}`);
		}
	});
	// the first message of a handle is the snapshot
	for (const message of handle.drain())
		console.log(
			`MSG ${JSON.stringify({ at: Date.now(), type: message.type, state: message.status?.state ?? null, sessionId: message.sessionId ?? null })}`,
		);
	// The test works on the pane while MSG lines keep coming; its `go` ends the step.
	await checkpoint("watching");
	stop();
	handle.close();
	service.stop();
	await hub.stop();
	result({ transport: hub.transport("host") });
	process.exit(0);
}

throw new Error(`unknown step ${step}`);
