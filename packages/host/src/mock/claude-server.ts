import { createHash, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { NeoError } from "@neo/shared/errors";
import type { ClaudeReadOptions, ClaudeReadResult } from "../claude-read.js";
import type { RemoteExit, RemoteProcess } from "../ports.js";
import type { RunScriptOptions, RunScriptResult } from "../script.js";
import { createMockServerApprovals } from "./claude-server-approvals.js";

// The pretend saved servers answering neod's scripts for the "Claude Code" switch and the chat view: nothing runs, the
// answers are made from what was "installed" and "typed" here. Told apart by words of the scripts themselves. Once the plugin is
// on a pretend server, a pretend Claude Code waits in every session neod keeps in tmux there.
//
// A message `mock: sleep` puts the computer to sleep for `SLEEP_MS`: everything asked of it then fails, as of a computer that
// does not answer, and it wakes by itself.

/** db-01 of `mock/ssh-servers.ts`: it has no tmux. */
const NO_TMUX = "192.168.1.51";
const HOME = "/home/user";
const PROJECT = ".claude/projects/-home-user";
const VERSION = "2.1.353";
const RULE = "─".repeat(40);
export const SLEEP_MS = 8_000;

interface Installed {
	version: string;
	/** Path inside the plugin -> sha256. */
	files: Map<string, string>;
}

interface Chat {
	sessionId: string;
	startedAt: number;
	/** What is typed in the prompt box and not sent. */
	draft: string;
	/** The transcript, one JSON record a line. */
	lines: string[];
}

const uuidOf = (text: string): string => {
	const h = createHash("sha256").update(text).digest("hex");
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export function createMockClaudeServers(
	options: {
		/** The ids of the sessions neod keeps in tmux on the server at `address`. */
		sessions?: (address: string) => string[];
		now?: () => number;
	} = {},
) {
	const now = options.now ?? Date.now;
	const installed = new Map<string, Installed>();
	const chats = new Map<string, Chat>();
	const asleep = new Map<string, number>();
	const approvals = createMockServerApprovals();

	const install = (address: string, stdin: string) => {
		const files = new Map<string, string>();
		let version = "";
		for (const line of stdin.split("\n")) {
			const [kind, , path = "", data = ""] = line.split(" ");
			if (kind !== "f" || !path.startsWith("neo/")) continue;
			const content = Buffer.from(data, "base64");
			files.set(
				path.slice(4),
				createHash("sha256").update(content).digest("hex"),
			);
			if (path === "neo/.claude-plugin/plugin.json")
				version = String(JSON.parse(content.toString("utf8")).version);
		}
		installed.set(address, { version, files });
	};

	const status = (address: string): string => {
		const plugin = installed.get(address);
		const path = `${HOME}/.claude/plugins/cache/neo-os/neo/mock`;
		return [
			`tmux ${address === NO_TMUX ? "no" : "yes"}`,
			"cli yes",
			"jq yes",
			"perl yes",
			"homecheck ok",
			...(plugin
				? [
						`entry "neo@neo-os": [${JSON.stringify({ version: plugin.version, installPath: path })}]`,
						"enabled true",
						...[...plugin.files].map(([file, sha]) => `file ${sha} ${file}`),
					]
				: []),
			"end",
			"",
		].join("\n");
	};

	const awake = (address: string) => {
		if ((asleep.get(address) ?? 0) > now())
			throw new NeoError("UNAVAILABLE", "The server does not answer");
	};

	const record = (chat: Chat, type: "user" | "assistant", text: string) => {
		chat.lines.push(
			JSON.stringify({
				type,
				uuid: randomUUID(),
				timestamp: new Date(now()).toISOString(),
				sessionId: chat.sessionId,
				cwd: HOME,
				version: VERSION,
				...(type === "user" ? { origin: { kind: "human" } } : {}),
				message:
					type === "user"
						? { role: "user", content: text }
						: {
								role: "assistant",
								model: "claude-sonnet-5-6",
								stop_reason: "end_turn",
								content: [{ type: "text", text }],
							},
			}),
		);
	};

	const chatOf = (address: string, terminalId: string): Chat => {
		const key = `${address}\0${terminalId}`;
		let chat = chats.get(key);
		if (!chat) {
			chat = {
				sessionId: uuidOf(key),
				startedAt: now(),
				draft: "",
				lines: [],
			};
			record(chat, "user", "Is the disk of this computer nearly full?");
			record(
				chat,
				"assistant",
				"No. The disk is 41 % used, with about 560 GB free. Nothing needs to be removed now.",
			);
			chats.set(key, chat);
		}
		return chat;
	};

	/** The Claude processes of a server: one in each session, once the plugin is there. */
	const running = (address: string) =>
		installed.has(address)
			? (options.sessions?.(address) ?? []).map((id, at) => ({
					id,
					pane: at + 1,
					panePid: 1000 + at * 2,
					pid: 1001 + at * 2,
					chat: chatOf(address, id),
				}))
			: [];

	type Running = ReturnType<typeof running>[number];

	const registry = ({ chat, pid }: Running) =>
		JSON.stringify({
			pid,
			sessionId: chat.sessionId,
			cwd: HOME,
			startedAt: chat.startedAt,
			status: "idle",
			version: VERSION,
		});

	const processes = (found: Running[]) =>
		found.flatMap((r) => [
			`reg ${registry(r)}`,
			`ps ${r.panePid} 1`,
			`ps ${r.pid} ${r.panePid}`,
		]);

	const screen = (draft: string) =>
		["● Ready.", "", RULE, `❯ ${draft}`, RULE, "  ? for shortcuts"].join("\n");

	/** One script neod runs on the server at `address` for the chat view. */
	function answer(address: string, run: RunScriptOptions): string {
		const { script, args = [], stdin = "" } = run;
		const found = running(address);
		const mine = found.find((r) => r.id === args[0]);
		const ok = (lines: string[]) => `${[...lines, ""].join("\n")}`;
		if (script.includes("tpane #{session_name}"))
			return ok([
				...found.map((r) => `tpane neo-${r.id} ${r.panePid} %${r.pane} 200`),
				...processes(found),
				"end",
			]);
		if (script.includes('list-panes -s -t "=neo-$id:"'))
			return ok([
				...(mine ? [`pane ${mine.panePid} %${mine.pane} 200`] : []),
				...processes(mine ? [mine] : []),
				"end",
			]);
		if (!mine) return ok(["end"]);
		if (script.includes("capture-pane -p -e"))
			return ok([
				`mode 0 ${mine.panePid}`,
				"alive 1",
				`reg ${registry(mine)}`,
				"vim 0",
				"screen",
				screen(mine.chat.draft),
			]);
		if (script.includes("paste-buffer")) {
			mine.chat.draft = stdin;
			return "";
		}
		if (script.includes('send-keys -t "$t" Enter')) {
			const text = mine.chat.draft;
			mine.chat.draft = "";
			record(mine.chat, "user", text);
			if (text.trim() === "mock: sleep") asleep.set(address, now() + SLEEP_MS);
			record(
				mine.chat,
				"assistant",
				`This is the mock host: no Claude Code runs on the computer. You wrote ${text.length} characters.`,
			);
			return "";
		}
		if (script.includes("printf 'sum %s"))
			return ok(["sum 1 1", "screen", screen(mine.chat.draft)]);
		return ok(["end"]);
	}

	return {
		/** `runScript` with `savedServer`. */
		script(address: string, run: RunScriptOptions): RunScriptResult {
			awake(address);
			approvals.script(address, run.script, run.args);
			const stdout = answer(address, run);
			for (const line of stdout.split("\n")) if (line) run.onLine?.(line);
			return { code: 0, stdout, stderr: "" };
		},

		/** `readClaudeTranscript` with `savedServer`. */
		read(address: string, read: ClaudeReadOptions): ClaudeReadResult | null {
			awake(address);
			const chat = running(address).find(
				(r) => read.path === `${PROJECT}/${r.chat.sessionId}.jsonl`,
			)?.chat;
			if (!chat) return null;
			const all = Buffer.from(chat.lines.map((l) => `${l}\n`).join(""));
			const start = read.fromEnd
				? Math.max(0, all.length - read.maxBytes)
				: read.from;
			return {
				ino: "1",
				size: all.length,
				start,
				bytes: all.subarray(start, start + read.maxBytes),
			};
		},

		/** One script "on" the server at `address`. The listener stays until its input ends or it is killed. */
		spawn(address: string, script: string, args?: string[]): RemoteProcess {
			awake(address);
			approvals.script(address, script, args);
			const stdin = new PassThrough();
			const stdout = new PassThrough();
			let done: (exit: RemoteExit) => void = () => {};
			const exited = new Promise<RemoteExit>((resolve) => {
				done = resolve;
			});
			let over = false;
			let gone: (() => void) | undefined;
			const finish = (code: number | null, out = "") => {
				if (over) return;
				over = true;
				gone?.();
				stdout.end(out);
				done({ code, stderr: "" });
			};
			const listening = script.includes("# neo-server:listen");
			let input = "";
			stdin.on("data", (chunk: Buffer) => {
				if (!listening) input += chunk.toString("utf8");
			});
			stdin.on("end", () => {
				if (listening) return finish(0);
				if (script.includes("plugin install neo@neo-os")) {
					install(address, input);
					return finish(0, "neo-cv:ok\n");
				}
				if (script.includes("plugin uninstall neo@neo-os")) {
					installed.delete(address);
					return finish(0, "neo-cv:ok\n");
				}
				if (script.includes("# neo-server:check"))
					return finish(0, status(address));
				finish(0, answer(address, { script }));
			});
			if (listening) {
				stdout.write("ready\n");
				gone = approvals.listener(address, (line) => stdout.write(`${line}\n`));
			}
			return { stdin, stdout, exited, kill: () => finish(null) };
		},
	};
}
