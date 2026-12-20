import { spawn } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockTerminal, type TerminalDriver } from "@neo/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit as auditTable } from "../db/schema.js";
import { ClaudeSendRefused } from "./bridge/sender.js";
import { createClaudeBridge } from "./bridge/services.js";
import { writeOwnerCommands } from "./bridge/tokens.js";
import { PROBE_SCRIPT, type RunScript } from "./probe.js";
import { ClaudeViewService } from "./service.js";
import { TmuxSender } from "./tmux-sender.js";
import type { SendView, ViewMessage } from "./wire.js";

// The automated end-to-end test of the tmux fallback: the chat view's service, the inbox, the sender and the tmux worker, wired as the app wires them, over
// the mock driver. The fixed programs of tmux-scripts.ts run for real under /bin/sh with the stub `tmux` of fixtures/stub-tmux.sh on
// PATH (it logs what is typed and answers from files; a paste lands in the prompt line and Enter appends the user record to the
// transcript). The probe is a canned answer and the Claude process of the registry is a `sleep`. Whether the real Claude Code does
// what the stub does is in tests/integration-real/claude-tmux*.test.ts (the fake TUI) and claude-tmux.real-claude.test.ts (opt-in).

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const here = dirname(fileURLToPath(import.meta.url));
const A = "11111111-1111-4111-8111-111111111111";
const ID = "abcdefghij";
const OWNER = "owner-session";
const RULE = "-".repeat(30);
const IDLE = ["fake", RULE, "❯ ", RULE].join("\n");
const DRAFT = ["fake", RULE, "❯ half typed", RULE].join("\n");
const BUSY = ["fake", "✻ Working… (esc to interrupt)", RULE, "❯ ", RULE].join(
	"\n",
);
const VIM = ["fake", RULE, "❯ ", RULE, "  -- NORMAL --"].join("\n");
const DIALOG = [
	"Bash command",
	"  echo hi",
	"Do you want to proceed?",
	"❯ 1. Yes",
	"  2. No",
	"Esc to cancel",
].join("\n");
const PATH_A = `.claude/projects/-work-demo/${A}.jsonl`;

type Registry = "idle" | "busy" | "waiting";

let home: string;
let stub: string;
let sleeper: ReturnType<typeof spawn>;
let registry: Registry;
let mock: TerminalDriver;
const stops: (() => void)[] = [];

const setScreen = (text: string) => writeFileSync(join(stub, "screen"), text);
const setMode = (mode: string) => writeFileSync(join(stub, "mode"), mode);
function setRegistry(status: Registry) {
	registry = status;
	writeFileSync(
		join(home, ".claude/sessions", `${sleeper.pid}.json`),
		JSON.stringify({
			pid: sleeper.pid,
			sessionId: A,
			cwd: "/work/demo",
			startedAt: 1_000,
			status,
			...(status === "waiting" ? { waitingFor: "permission prompt" } : {}),
			version: "2.1.349",
		}),
	);
}
const tmuxLog = () =>
	readFileSync(join(stub, "log"), "utf8").split("\n").filter(Boolean);
/** The calls that type, paste or press something (not the looks). */
const typing = () =>
	tmuxLog().filter((l) => /load-buffer|paste-buffer|send-keys/.test(l));

const probeAnswer = () =>
	[
		"pane 100 %3 777",
		`reg ${JSON.stringify({ pid: sleeper.pid, sessionId: A, cwd: "/work/demo", startedAt: 1_000, status: registry, ...(registry === "waiting" ? { waitingFor: "permission prompt" } : {}), version: "2.1.349" })}`,
		"ps 100 1",
		`ps ${sleeper.pid} 100`,
		"end",
		"",
	].join("\n");

const run: RunScript = (options) => {
	if (options.script === PROBE_SCRIPT)
		return Promise.resolve({ code: 0, stdout: probeAnswer(), stderr: "" });
	if (!mock.runScript) throw new Error("the mock has no runScript");
	return mock.runScript(options);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test: () => boolean, ms: number, what: string) {
	const end = Date.now() + ms;
	while (!test()) {
		if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
		await sleep(20);
	}
}

beforeEach(() => {
	home = mkdtempSync("/tmp/cv-");
	const bin = join(home, "bin");
	stub = join(home, "stub");
	mkdirSync(bin);
	mkdirSync(stub);
	copyFileSync(join(here, "fixtures/stub-tmux.sh"), join(bin, "tmux"));
	copyFileSync(join(here, "fixtures/stub-ps.sh"), join(bin, "ps"));
	chmodSync(join(bin, "ps"), 0o755);
	chmodSync(join(bin, "tmux"), 0o755);
	writeFileSync(join(stub, "log"), "");
	// the stub's Enter appends the user record to this transcript
	mkdirSync(join(home, dirname(PATH_A)), { recursive: true });
	copyFileSync(join(here, "fixtures/session-basic.jsonl"), join(home, PATH_A));
	writeFileSync(join(stub, "transcript-path"), join(home, PATH_A));
	writeFileSync(join(stub, "session-id"), A);
	mkdirSync(join(home, ".claude/sessions"), { recursive: true });
	sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
	mock = createMockTerminal(undefined, {
		env: {
			PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			HOME: home,
			STUB_DIR: stub,
			STUB_ID: ID,
			STUB_PANE_PID: String(sleeper.pid),
		},
	});
	setMode("0");
	setScreen(IDLE);
	setRegistry("idle");
});

afterEach(() => {
	for (const stop of stops.splice(0).reverse()) stop();
	sleeper.kill();
	rmSync(home, { recursive: true, force: true });
});

async function makeRig() {
	const db = openDb(":memory:");
	runMigrations(db);
	const now = () => Date.now();
	writeOwnerCommands(db, [], now());
	const bridge = createClaudeBridge({ db, now, run });
	const driver = {
		runScript: run,
		readClaudeTranscript: (
			o: Parameters<NonNullable<TerminalDriver["readClaudeTranscript"]>>[0],
		) => {
			if (!mock.readClaudeTranscript) throw new Error("no reader");
			return mock.readClaudeTranscript(o);
		},
	};
	const svc = new ClaudeViewService({
		driver: () => driver,
		limits: { pollMs: 60, probeMs: 100 },
		bridge: bridge.inbox,
	});
	const tmux = new TmuxSender({
		inbox: bridge.inbox,
		service: svc,
		driver: () => driver,
	});
	svc.enableTmuxRoute();
	bridge.sender.setTmux(tmux);
	const handle = await svc.open("host", ID);
	stops.push(() => {
		handle.close();
		tmux.stop();
		svc.stop();
		db.$client.close();
	});
	bridge.arms.arm(OWNER, ID);
	await until(() => svc.live("host", ID) !== null, 10_000, "the view follows");
	const seen: ViewMessage[] = [];
	const to = { target: "host", terminalId: ID, claudeSession: A };
	let n = 0;
	const send = (
		body:
			| { kind: "prompt"; text: string }
			| { kind: "command"; command: string; args?: string }
			| { kind: "stop" },
		owner = OWNER,
	): SendView => {
		n += 1;
		return bridge.sender.send(
			owner,
			to,
			{ ...body, clientId: `c-${n}-${Math.random().toString(36).slice(2)}` },
			{ actor: owner, ip: "127.0.0.1", terminalId: ID, machine: "host" },
		).view;
	};
	const view = (id: string) => {
		const found = bridge.inbox
			.sends({ target: "host", claudeSession: A })
			.find((v) => v.id === id);
		if (!found) throw new Error(`no send ${id}`);
		return found;
	};
	const untilState = async (id: string, states: string[], ms = 15_000) => {
		await until(
			() => {
				seen.push(...handle.drain());
				return states.includes(view(id).state);
			},
			ms,
			`send ${id} to ${states.join("|")}`,
		);
		return view(id);
	};
	return { db, bridge, svc, send, view, untilState, seen, handle };
}

describe("the tmux fallback, end to end over stubs", () => {
	it("plain message: typed through tmux and submitted", async () => {
		const rig = await makeRig();
		const sent = rig.send({ kind: "prompt", text: "hello" });
		expect(sent).toMatchObject({ kind: "prompt", source: "tmux" });
		const done = await rig.untilState(sent.id, ["submitted"]);
		expect(done.source).toBe("tmux");
		const log = tmuxLog();
		expect(typing().length).toBeGreaterThan(0);
		expect(log.some((l) => l.includes("<<hello"))).toBe(true);
		expect(log.filter((l) => l.includes("paste-buffer -p -d"))).toHaveLength(1);
		expect(
			log.filter((l) => /send-keys .*Enter/.test(l) && !l.includes("-l")),
		).toHaveLength(1);
		// the viewer was told, with the tmux source
		expect(
			rig.seen.some(
				(m) =>
					m.type === "sends" &&
					m.sends.some((s) => s.id === sent.id && s.state === "submitted"),
			),
		).toBe(true);
	});

	it("multi-line: one paste, one Enter", async () => {
		const rig = await makeRig();
		const sent = rig.send({
			kind: "prompt",
			text: "line one\nline two\nline three",
		});
		await rig.untilState(sent.id, ["submitted"]);
		const log = tmuxLog();
		expect(log.filter((l) => l.includes("paste-buffer"))).toHaveLength(1);
		expect(log.filter((l) => /send-keys .*Enter/.test(l))).toHaveLength(1);
		expect(log.some((l) => l.includes("<<line one"))).toBe(true);
		expect(readFileSync(join(stub, "log"), "utf8")).toContain("line three");
	});

	it("/command: allowlisted names go, blocked ones never reach tmux", async () => {
		const rig = await makeRig();
		const ran = rig.send({ kind: "command", command: "context" });
		const done = await rig.untilState(ran.id, ["ran"]);
		expect(done.command).toBe("context");
		expect(tmuxLog().some((l) => l.includes("<</context"))).toBe(true);
		const before = tmuxLog().length;
		expect(() => rig.send({ kind: "command", command: "logout" })).toThrow(
			ClaudeSendRefused,
		);
		await sleep(300);
		expect(tmuxLog().length).toBe(before);
		expect(tmuxLog().join("\n")).not.toContain("logout");
	});

	it("while busy: held, then sent when free", async () => {
		setRegistry("busy");
		setScreen(BUSY);
		const rig = await makeRig();
		const sent = rig.send({ kind: "prompt", text: "next" });
		const held = await rig.untilState(sent.id, ["held"]);
		expect(held.heldFor).toBe("busy");
		await sleep(400);
		expect(typing()).toEqual([]);
		setRegistry("idle");
		setScreen(IDLE);
		await rig.untilState(sent.id, ["submitted"], 20_000);
		expect(tmuxLog().some((l) => l.includes("<<next"))).toBe(true);
	});

	it("dialog open: held, nothing typed", async () => {
		setRegistry("waiting");
		setScreen(DIALOG);
		const rig = await makeRig();
		const sent = rig.send({ kind: "prompt", text: "hello" });
		const held = await rig.untilState(sent.id, ["held"]);
		expect(held.heldFor).toBe("waiting");
		await sleep(400);
		// only looks: display-message and capture-pane, never a buffer or a key
		expect(typing()).toEqual([]);
		expect(tmuxLog().length).toBeGreaterThan(0);
	});

	it("draft present and vim mode: held, nothing typed", async () => {
		setScreen(DRAFT);
		const rig = await makeRig();
		const draft = rig.send({ kind: "prompt", text: "hello" });
		const heldDraft = await rig.untilState(draft.id, ["held"]);
		expect(heldDraft.heldFor).toBe("draft");
		await sleep(300);
		expect(typing()).toEqual([]);
		// the owner clears it; vim NORMAL mode holds the same message as "terminal"
		setScreen(VIM);
		await until(
			() => rig.view(draft.id).heldFor === "terminal",
			15_000,
			"held for the terminal",
		);
		expect(typing()).toEqual([]);
		setScreen(IDLE);
		await rig.untilState(draft.id, ["submitted"], 20_000);
	});

	it("Stop: Escape only while busy, only unlocked", async () => {
		const rig = await makeRig();
		const idle = rig.send({ kind: "stop" });
		const refused = await rig.untilState(idle.id, ["refused"]);
		expect(refused.refusedFor).toBe("not-busy");
		expect(tmuxLog().some((l) => l.includes("Escape"))).toBe(false);

		setRegistry("busy");
		setScreen(BUSY);
		await sleep(400);
		const busy = rig.send({ kind: "stop" });
		await rig.untilState(busy.id, ["stopped"]);
		expect(tmuxLog().filter((l) => l.includes("Escape"))).toHaveLength(1);

		// an owner session that did not unlock the terminal is refused before anything is queued
		expect(() => rig.send({ kind: "stop" }, "somebody-else")).toThrow(
			ClaudeSendRefused,
		);
		expect(tmuxLog().filter((l) => l.includes("Escape"))).toHaveLength(1);
	});

	it("no audit row carries the text, a path or the screen", async () => {
		const rig = await makeRig();
		const sent = rig.send({ kind: "prompt", text: "SECRET-TEXT" });
		await rig.untilState(sent.id, ["submitted"]);
		const rows = rig.db.select().from(auditTable).all();
		const settled = rows.filter((r) => r.action === "claude.send.settled");
		expect(settled).toHaveLength(1);
		expect(settled[0]?.detail).toMatchObject({
			kind: "prompt",
			source: "tmux",
			outcome: "submitted",
			machine: "host",
			claudeSession: A,
		});
		const text = JSON.stringify(rows);
		expect(text).not.toContain("SECRET");
		expect(text).not.toContain(home);
		expect(text).not.toContain("Working");
		expect(text).not.toContain("fake");
	});
});
