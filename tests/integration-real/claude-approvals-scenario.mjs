// Throwaway helper for claude-approvals.test.ts. It is not shipped. It runs INSIDE the dev target, as the neo user, with the
// installed app's own code: the real terminal driver from @neo/host over ssh to localhost as the login user (the identity setup
// of claude-bridge-scenario.mjs), the event hub with the approve forward, and an ApprovalService. The send window is a stand-in
// that is always open and the confirmation a no-op (the factor rules are the router's and the exit test's); the probe is canned:
// each terminal id names a Claude session.
//
//   node claude-approvals-scenario.mjs install                       installPlugin (the hook script lands in the login user's marketplace)
//   node claude-approvals-scenario.mjs link <terminal>:<claude session>...
//                                                                    the service, the hub; prints `CHECKPOINT linked`, then reads one
//                                                                    JSON command per line:
//                                                                    {"arm": "all"|"read-only", "terminal": id?} {"answer": AnswerInput, "terminal": id?}
//                                                                    {"disarm": true, "terminal": id?} {"stop": true} {"end": true}
//
// Prints `EVENT <json>` for every ApprovalsMessage of every terminal and for every answer to a command, `CHECKPOINT <name>`, and a
// last line `RESULT <json>`. No claude CLI is involved.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";

const app = "/opt/neo/current/app";
const Database = createRequire(`${app}/package.json`)("better-sqlite3");
const { loadKeyFile } = await import(`${app}/dist/secrets/keyfile.js`);
const { decrypt } = await import(`${app}/dist/secrets/cipher.js`);
const { createHost } = await import(
	`${app}/node_modules/@neo/host/dist/index.js`
);
const { installPlugin, pluginStatus } = await import(
	`${app}/dist/claude-view/install.js`
);
const { EventHub } = await import(`${app}/dist/claude-view/events.js`);
const { PROBE_SCRIPT } = await import(`${app}/dist/claude-view/probe.js`);
const { ApprovalService } = await import(
	`${app}/dist/claude-view/approval/service.js`
);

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

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
async function nextLine() {
	const next = await lines.next();
	return next.done ? undefined : String(next.value);
}
const result = (value) => console.log(`RESULT ${JSON.stringify(value)}`);
const event = (value) => console.log(`EVENT ${JSON.stringify(value)}`);

const [step, ...rest] = process.argv.slice(2);
const runReal = (options) => terminal.runScript(options);

if (step === "install") {
	let failure = null;
	try {
		await installPlugin(runReal, undefined, "this machine");
	} catch (error) {
		failure = {
			code: error?.code ?? null,
			step: error?.step ?? null,
			message: String(error?.message ?? error),
		};
	}
	const status = await pluginStatus(runReal, undefined, new Set());
	result({ failure, ...status });
	process.exit(0);
}

if (step === "link") {
	const claude = new Map(
		rest.map((pair) => {
			const [id, session] = pair.split(":");
			return [id, session];
		}),
	);
	const probe = (id) => {
		const session = claude.get(id);
		return session === undefined
			? "pane 100\nps 100 1\nend\n"
			: [
					"pane 100",
					`reg ${JSON.stringify({ pid: 102, sessionId: session, cwd: "/home/user/cv-scratch", startedAt: 1, status: "busy", version: "2.1.349" })}`,
					"ps 100 1",
					"ps 102 100",
					"end",
					"",
				].join("\n");
	};
	const run = async (options) => {
		if (options.script === PROBE_SCRIPT)
			return {
				code: 0,
				stdout: probe(String(options.args?.[0] ?? "")),
				stderr: "",
			};
		return terminal.runScript(options);
	};
	let hub;
	const service = new ApprovalService({
		run,
		driverTarget: (target) => (target === "host" ? undefined : target),
		link: {
			acquire: (target) => hub.acquire(target),
			transport: (target) => hub.transport(target),
			pluginTrusted: (target) => hub.pluginTrusted(target),
		},
		hookEvents: (target, cb) => hub.subscribe(target, cb),
		sendWindow: {
			isOpen: () => true,
			open: () => {},
			until: () => Date.now() + 600_000,
		},
		sessionName: () => "scenario",
		terminalEnded: () => false,
		audit: () => {},
		auditKey: () => Buffer.alloc(32, 7),
		clock: Date.now,
	});
	hub = new EventHub({
		driver: () => terminal,
		forwards: async (target) => [
			{ name: "approve", localSocket: await service.listen(target) },
		],
	});
	const watchers = [];
	for (const id of claude.keys()) {
		watchers.push(
			service.onChange(id, () =>
				event({
					at: Date.now(),
					terminal: id,
					message: service.message(id, "scenario"),
				}),
			),
		);
	}
	const first = claude.keys().next().value;
	console.log("CHECKPOINT linked");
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
		const id = command.terminal ?? first;
		try {
			if (command.arm) {
				const plan = await service.prepareArm("host", id);
				await service.commitArm(plan, command.arm);
				event({ at: Date.now(), answered: "arm", terminal: id });
			} else if (command.answer) {
				const outcome = service.answer(
					id,
					"scenario",
					command.answer,
					() => {},
				);
				event({ at: Date.now(), answered: "answer", outcome });
			} else if (command.disarm) {
				await service.disarm(id, "owner");
				event({ at: Date.now(), answered: "disarm", terminal: id });
			} else if (command.stop) {
				await service.stop();
				event({ at: Date.now(), answered: "stop" });
			} else if (command.transport) {
				event({
					at: Date.now(),
					answered: "transport",
					transport: hub.transport("host"),
				});
			}
		} catch (error) {
			event({
				at: Date.now(),
				answered: Object.keys(command)[0],
				refused: String(error?.message ?? error),
			});
		}
	}
	for (const off of watchers) off();
	await service.stop().catch(() => {});
	await hub.stop();
	result({ transport: hub.transport("host") });
	process.exit(0);
}

throw new Error(`unknown step ${step}`);
