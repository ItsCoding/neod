// Throwaway helper for claude-bridge.test.ts and claude-mod-send.real-claude.test.ts. It is not shipped. It runs INSIDE the dev
// target, as the neo user, with the installed app's own code: the real terminal driver from @neo/host over ssh to localhost as
// the login user (the identity setup of terminal-driver-scenario.mjs), the claude-view modules of the release, and the mod
// sender's own parts (createClaudeBridge) on a database file of its own, so the machine's token outlives one step.
//
//   node claude-bridge-scenario.mjs install <db>                  installPlugin, then the bridge config (BridgeSetup.configure)
//                                                                 [--owner a,b: the owner's command list is set first]
//   node claude-bridge-scenario.mjs link <terminal id> <db>      the link, the bridge forward, one viewer of the terminal session;
//                                                                 reads one JSON command per line from stdin after `linked`:
//                                                                 {"send": {kind, text|command|args, clientId}} {"arm": true}
//                                                                 {"stop": true} {"inspect": "<claude session id>"} {"end": true}
//   node claude-bridge-scenario.mjs remove <db>                  removePlugin (and the machine's token), then pluginStatus
//
// Prints `CHECKPOINT <name>` and waits for a line on stdin there, `EVENT <json>` for every `sends` and `status` message the
// viewer gets and for every answer to a command, and a last line `RESULT <json>`. The scenario arms in-process
// (arms.arm("scenario", id)): the confirmation itself is covered by the router tests.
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
const { ClaudeViewService } = await import(
	`${app}/dist/claude-view/service.js`
);
const { createClaudeBridge } = await import(
	`${app}/dist/claude-view/bridge/services.js`
);
const { openDb } = await import(`${app}/dist/db/open.js`);
const { runMigrations } = await import(`${app}/dist/db/migrate.js`);

const loginUser = /^NEO_LOGIN_USER=(.*)$/m.exec(
	readFileSync("/etc/neo/neo.env", "utf8"),
)?.[1];
if (!loginUser) throw new Error("no NEO_LOGIN_USER in /etc/neo/neo.env");

const keyDb = new Database("/var/lib/neo/neo.db", { readonly: true });
const row = keyDb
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
async function nextLine() {
	const next = await lines.next();
	return next.done ? undefined : String(next.value);
}
async function checkpoint(name, detail = "") {
	console.log(`CHECKPOINT ${name} ${detail}`.trim());
	await nextLine();
}
const result = (value) => console.log(`RESULT ${JSON.stringify(value)}`);
const event = (value) => console.log(`EVENT ${JSON.stringify(value)}`);

async function until(test, ms) {
	const end = Date.now() + ms;
	for (;;) {
		if (test()) return true;
		if (Date.now() > end) return false;
		await sleep(50);
	}
}

const argv = process.argv.slice(2);
const owner = (() => {
	const at = argv.indexOf("--owner");
	if (at < 0) return null;
	const list = argv[at + 1] ?? "";
	argv.splice(at, 2);
	return list === "" ? [] : list.split(",");
})();
const [step, arg, arg2] = argv;
const dbPath = step === "link" ? arg2 : arg;
if (!dbPath) throw new Error("no database path");

const db = openDb(dbPath);
runMigrations(db);
const bridge = createClaudeBridge({
	db,
	now: Date.now,
	run: (options) => terminal.runScript(options),
});

if (step === "install") {
	if (owner) {
		const { writeOwnerCommands } = await import(
			`${app}/dist/claude-view/bridge/tokens.js`
		);
		writeOwnerCommands(db, owner, Date.now());
	}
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
	const configured = failure ? null : await bridge.setup.configure("host");
	const status = await pluginStatus(run, undefined, new Set());
	result({ failure, bridge: configured, ...status });
	process.exit(0);
}

if (step === "remove") {
	await removePlugin(run, undefined);
	bridge.setup.forget("host");
	const status = await pluginStatus(run, undefined, new Set());
	result(status);
	process.exit(0);
}

if (step === "link") {
	const hub = new EventHub({
		driver: () => terminal,
		forwards: async (target) => [
			{ name: "bridge", localSocket: await bridge.server.listen(target) },
		],
	});
	const service = new ClaudeViewService({
		driver: () => terminal,
		events: hub,
		bridge: bridge.inbox,
		limits: { probeMs: 1_000 },
	});
	const handle = await service.open("host", arg ?? "");
	const brief = (message) => {
		if (message.type === "sends")
			return {
				type: "sends",
				sessionId: message.sessionId,
				sends: message.sends.map((s) => ({
					id: s.id,
					kind: s.kind,
					state: s.state,
					preview: s.preview,
					...(s.command ? { command: s.command } : {}),
					...(s.heldFor ? { heldFor: s.heldFor } : {}),
					...(s.refusedFor ? { refusedFor: s.refusedFor } : {}),
					...(s.output !== undefined ? { output: s.output } : {}),
				})),
			};
		if (message.type === "status" || message.type === "snapshot")
			return {
				type: message.type,
				sessionId: message.sessionId ?? null,
				state: message.status.state,
				sender: message.status.sender,
			};
		return null;
	};
	const show = () => {
		for (const message of handle.drain()) {
			const out = brief(message);
			if (out) event({ at: Date.now(), ...out });
		}
	};
	handle.onChange(show);
	show();
	const linked = await until(() => hub.transport("host") === "socket", 30_000);
	await checkpoint(linked ? "linked" : "not-linked");

	const sessionId = () => handle.sessionId;
	const target = () => ({
		target: "host",
		terminalId: arg,
		claudeSession: sessionId() ? sessionId().toLowerCase() : null,
	});
	for (;;) {
		const line = await nextLine();
		if (line === undefined) break;
		let command;
		try {
			command = JSON.parse(line);
		} catch {
			continue;
		}
		if (command.end) break;
		if (command.arm) {
			bridge.arms.arm("scenario", arg);
			event({ at: Date.now(), answered: "arm" });
		} else if (command.inspect) {
			// ids and states of what the inbox holds for one Claude session, even one the chat has moved away from
			event({
				at: Date.now(),
				answered: "inspect",
				sends: bridge.inbox
					.sends({
						target: "host",
						claudeSession: String(command.inspect).toLowerCase(),
					})
					.map((s) => ({ id: s.id, kind: s.kind, state: s.state })),
			});
		} else if (command.send || command.stop) {
			try {
				const input = command.stop
					? { kind: "stop", clientId: command.clientId ?? crypto.randomUUID() }
					: command.send;
				const sent = bridge.sender.send("scenario", target(), input, {});
				event({ at: Date.now(), answered: "send", id: sent.view.id });
			} catch (error) {
				event({
					at: Date.now(),
					answered: "send",
					refused: error?.reason ?? String(error?.message ?? error),
				});
			}
		}
	}
	handle.close();
	service.stop();
	await hub.stop();
	await bridge.server.stop();
	result({
		transport: hub.transport("host"),
		sends: bridge.inbox
			.sends({
				target: "host",
				claudeSession: (sessionId() ?? "").toLowerCase(),
			})
			.map((s) => ({ id: s.id, kind: s.kind, state: s.state })),
	});
	process.exit(0);
}

throw new Error(`unknown step ${step}`);
