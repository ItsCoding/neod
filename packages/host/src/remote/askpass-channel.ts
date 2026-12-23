import { readFileSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NeoError, type PasswordRefusal } from "@neo/shared";
import { classifyPrompt, type PromptHop, questionOf } from "./prompts.js";

// The one-time channel over which a saved password reaches ssh (design D5b): a unix socket in the private folder of one ssh
// process. It answers the askpass of that ssh (the destination) and of its child (the jump), told apart by the process tree and
// never by the prompt, each with its own password, once. Everything else is refused, and the askpass then ends the ssh that
// asked before anything, even an empty answer, is sent.

/**
 * The askpass program of the release, the same way from `src/` and from `dist/`. Never copied into the private folder: `/run` is
 * mounted `noexec`.
 */
export const ASKPASS_PROGRAM = fileURLToPath(
	new URL("../../bin/neo-ssh-askpass", import.meta.url),
);
const ASKPASS_MAIN = fileURLToPath(
	new URL(`./askpass${extname(import.meta.url)}`, import.meta.url),
);

/** The parent of a process: the second field after the last `)` of `/proc/<pid>/stat` (a program name may hold brackets). */
export function parentFromStat(stat: string): number | null {
	const ppid = Number(
		stat
			.slice(stat.lastIndexOf(")") + 1)
			.trim()
			.split(" ")[1],
	);
	return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
}

export function procParentOf(pid: number): number | null {
	try {
		return parentFromStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return null;
	}
}

/** What ssh's environment needs for the askpass of the channel at `socketPath`: paths only, no secret. */
export function askpassEnv(socketPath: string): Record<string, string> {
	return {
		SSH_ASKPASS: ASKPASS_PROGRAM,
		// "regardless of whether DISPLAY is set" (ssh(1))
		SSH_ASKPASS_REQUIRE: "force",
		NEO_ASKPASS_NODE: process.execPath,
		NEO_ASKPASS_MAIN: ASKPASS_MAIN,
		NEO_ASKPASS_SOCKET: socketPath,
	};
}

/** A hop that has a saved password. */
export interface Asked {
	place: PromptHop;
	password: () => string | null;
}

export type HopOutcome =
	| "not-asked"
	| "answered"
	/** The password is not there any more (the sign-in was changed or removed): nothing was sent. */
	| "sign-in-changed"
	| { refused: PasswordRefusal; question?: string };

export interface ChannelOutcome {
	dest: HopOutcome;
	jump: HopOutcome;
}

export interface AskpassChannel {
	socketPath: string;
	outcome(): ChannelOutcome;
	/**
	 * `text` as it may be shown or kept: a server can send a password back in what it prints. Untouched unless one is found in
	 * it; then without it, and without the escape sequences and control characters that would hide one.
	 */
	scrub(text: string): string;
	/** Ends the channel; an askpass that still waits ends the ssh that asked. */
	close(): void;
}

/** A longer socket path is cut by some systems without a word (104 bytes on macOS, 108 on Linux). */
const SOCKET_PATH_MAX = 103;
/** ssh reads this much of an answer and cuts it at a line break. */
const PASSWORD_MAX_BYTES = 1023;
const REQUEST_MAX_CHARS = 64 * 1024;
const REQUEST_WAIT_MS = 10_000;

const isPid = (value: unknown): value is number =>
	Number.isInteger(value) && (value as number) > 1;

function read(password: () => string | null): string | null {
	try {
		return password();
	} catch {
		// a secret store that cannot be read: nothing is sent, and nothing of the error is repeated
		return null;
	}
}

// escape sequences, control and format characters: what can stand between the characters of a password without being seen
// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC starts the sequence
const UNSEEN = /\x1b\[[0-9;?]*[ -/]*[@-~]|(?![\n\t])[\p{Cc}\p{Cf}]/gu;
const plain = (text: string): string => text.replace(UNSEEN, "");

export async function openAskpassChannel(options: {
	dir: string;
	hops: { dest?: Asked; jump?: Asked };
	/** The ssh neod started; undefined before it has. */
	sshPid: () => number | undefined;
	parentOf: (pid: number) => number | null;
	/** Ends the ssh neod started (after a refusal). */
	kill(): void;
}): Promise<AskpassChannel> {
	const state: ChannelOutcome = { dest: "not-asked", jump: "not-asked" };
	const answered: string[] = [];
	/** The passwords of this ssh, handed out or not: a server knows one from an earlier sign-in and can print it first. */
	const secrets = (): string[] =>
		[
			...answered,
			...[options.hops.dest, options.hops.jump].map(
				(asked) => asked && read(asked.password),
			),
		].flatMap((secret) => (secret ? [plain(secret) || secret] : []));
	const holds = (text: string): boolean => {
		const seen = plain(text);
		return secrets().some((secret) => seen.includes(secret));
	};

	/** The answer to one question of a hop, or null for a refusal (noted in `state`). */
	function answerFor(hop: "dest" | "jump", prompt: string): string | null {
		const before = state[hop];
		// refused once is refused for this ssh
		if (before !== "not-asked" && before !== "answered") return null;
		const asked = options.hops[hop];
		if (!asked) {
			state[hop] = { refused: "other" };
			return null;
		}
		const kind = classifyPrompt(prompt, asked.place);
		// after the answer a plain password question means the server refused the password
		if (before === "answered" || kind !== "password") {
			const secret = kind === "other" ? read(asked.password) : null;
			state[hop] = {
				refused: kind,
				// the server's words, unless they hold a password (or that cannot be checked), as sent or as shown
				...(secret && !holds(prompt) && !holds(questionOf(prompt, asked.place))
					? { question: questionOf(prompt, asked.place) }
					: {}),
			};
			return null;
		}
		const secret = read(asked.password);
		if (
			!secret ||
			Buffer.byteLength(secret) > PASSWORD_MAX_BYTES ||
			/[\r\n\0]/.test(secret)
		) {
			state[hop] = "sign-in-changed";
			return null;
		}
		state[hop] = "answered";
		answered.push(secret);
		return secret;
	}

	/** Which hop asks is what the process tree says: the askpass's parent is ssh (the destination) or ssh's child (the jump). */
	function decide(line: string): string | null {
		let request: { prompt?: unknown; pid?: unknown; ppid?: unknown };
		try {
			request = JSON.parse(line) ?? {};
		} catch {
			return null;
		}
		const { prompt, pid, ppid } = request;
		const ssh = options.sshPid();
		if (typeof prompt !== "string" || !isPid(pid) || !isPid(ppid)) return null;
		if (ssh === undefined || options.parentOf(pid) !== ppid) return null;
		if (ppid === ssh) return answerFor("dest", prompt);
		if (options.parentOf(ppid) === ssh) return answerFor("jump", prompt);
		return null;
	}

	const clients = new Set<Socket>();
	const server = createServer((client) => {
		clients.add(client);
		client.once("close", () => clients.delete(client));
		client.on("error", () => {});
		client.setTimeout(REQUEST_WAIT_MS, () => client.destroy());
		client.setEncoding("utf8");
		let received = "";
		let done = false;
		client.on("data", (chunk: string) => {
			if (done) return;
			received += chunk;
			const end = received.indexOf("\n");
			if (end < 0 && received.length <= REQUEST_MAX_CHARS) return;
			done = true;
			const answer = end < 0 ? null : decide(received.slice(0, end));
			if (answer !== null) {
				client.end(`${JSON.stringify({ answer })}\n`);
				return;
			}
			// the askpass ends the ssh that asked; once it is gone, the ssh neod started is ended too
			client.once("close", () => options.kill());
			client.end(`${JSON.stringify({ refused: true })}\n`);
		});
	});
	const socketPath = join(options.dir, "askpass.sock");
	const unavailable = () =>
		new NeoError("UNAVAILABLE", "The password sign-in could not be prepared");
	if (Buffer.byteLength(socketPath) > SOCKET_PATH_MAX) throw unavailable();
	await new Promise<void>((resolve, reject) => {
		server.once("error", () => reject(unavailable()));
		server.listen(socketPath, () => resolve());
	});
	// a socket is made with execute bits, and nothing in the private folder has any
	await chmod(socketPath, 0o600).catch(() => {
		server.close();
		throw unavailable();
	});

	return {
		socketPath,
		outcome: () => ({ ...state }),
		scrub: (text) =>
			holds(text)
				? secrets().reduce(
						(out, secret) => out.split(secret).join("***"),
						plain(text),
					)
				: text,
		close() {
			server.close();
			for (const client of clients) client.destroy();
		},
	};
}
