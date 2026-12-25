import { StringDecoder } from "node:string_decoder";
import { checkNewPassword, newPasswordProblemText } from "./new-password.js";
import type { OpenerMode, OpenResult, OpenState } from "./opener.js";

// The console prompt of the unlock environment, and the line reader the ssh menu shares. A typed secret is never echoed and never
// printed; it goes from here to the opener and nowhere else. Node built-ins only (imports.test.ts).

/** What the console and the ssh menu use to reach the opener (client.ts connects to its socket; tests give a fake). */
export interface OpenerClient {
	open(
		secret: string,
		source: string,
	): Promise<{ result: OpenResult; retryAfterS?: number }>;
	status(): Promise<OpenState>;
	/**
	 * set-password mode (in-place encryption): the new password, once, with the request's one-time code (everyone but the console needs it).
	 * `reason` names the rule a refused password broke; `wrong`: the code was not right.
	 */
	setPassword?(
		secret: string,
		source: string,
		code?: string,
	): Promise<{
		result: OpenResult;
		reason?: string;
		retryAfterS?: number;
		/** the encryption was interrupted: the program starts again */
		restart?: true;
	}>;
	/** What the opener of this boot asks for. */
	mode?(): Promise<OpenerMode>;
}

export type ReadResult =
	| { kind: "line"; text: string }
	| { kind: "interrupt" }
	| { kind: "eof" }
	| { kind: "aborted" };

type Tty = NodeJS.ReadableStream &
	NodeJS.WritableStream & {
		isTTY?: boolean;
		setRawMode?: (mode: boolean) => unknown;
	};

const MAX_LINE = 4096;

export interface LineReader {
	ask(
		prompt: string,
		opts: { echo: boolean; signal?: AbortSignal },
	): Promise<ReadResult>;
	close(): void;
}

/**
 * Reads lines from a terminal (raw mode when it has one: no echo by the line discipline, backspace and ^C handled here) or from a
 * plain stream (a pipe). Input that comes before the next `ask` is kept for it. A line is cut at 4096 characters.
 *
 * Raw mode starts before the first prompt and ends with `close()`: in between, the terminal's own echo would show a password that is
 * typed while the last one is still checked, or in the moment a new prompt is on its way out.
 */
export function createLineReader(tty: Tty): LineReader {
	const decoder = new StringDecoder("utf8");
	let pending = "";
	let ended = false;
	let cur = "";
	let escState = 0;
	let swallowLF = false;
	let current: {
		echo: boolean;
		resolve: (r: ReadResult) => void;
		signal?: AbortSignal;
		onAbort?: () => void;
	} | null = null;

	const setRaw = (on: boolean) => {
		if (tty.isTTY && tty.setRawMode) tty.setRawMode(on);
	};

	const finish = (r: ReadResult) => {
		const c = current;
		if (!c) return;
		current = null;
		cur = "";
		escState = 0;
		if (c.signal && c.onAbort) c.signal.removeEventListener("abort", c.onAbort);
		c.resolve(r);
	};

	const pump = () => {
		while (current && pending.length > 0) {
			const ch = pending[0] as string;
			pending = pending.slice(1);
			if (escState === 1) {
				escState = ch === "[" || ch === "O" ? 2 : 0;
				continue;
			}
			if (escState === 2) {
				if (!/[0-9;]/.test(ch)) escState = 0;
				continue;
			}
			if (ch === "\n" && swallowLF) {
				swallowLF = false;
				continue;
			}
			swallowLF = false;
			if (ch === "\r" || ch === "\n") {
				swallowLF = ch === "\r";
				tty.write("\r\n");
				const text = cur;
				finish({ kind: "line", text });
				return;
			}
			if (ch === "\x03" || ch === "\x04") {
				tty.write("\r\n");
				finish({ kind: "interrupt" });
				return;
			}
			if (ch === "\x1b") {
				escState = 1;
				continue;
			}
			if (ch === "\x7f" || ch === "\b") {
				const chars = [...cur];
				const last = chars.pop();
				cur = chars.join("");
				if (last !== undefined && current.echo) tty.write("\b \b");
				continue;
			}
			if (ch < " ") continue;
			if (cur.length < MAX_LINE) {
				cur += ch;
				if (current.echo) tty.write(ch);
			}
		}
		if (current && ended && pending.length === 0) {
			if (cur.length > 0) {
				const text = cur;
				finish({ kind: "line", text });
			} else finish({ kind: "eof" });
		}
	};

	const onData = (chunk: Buffer | string) => {
		pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
		pump();
	};
	const onEnd = () => {
		ended = true;
		pump();
	};
	tty.on("data", onData);
	tty.on("end", onEnd);
	tty.on("close", onEnd);

	return {
		ask(prompt, opts) {
			return new Promise<ReadResult>((resolve) => {
				if (opts.signal?.aborted) return resolve({ kind: "aborted" });
				setRaw(true);
				tty.write(prompt);
				current = { echo: opts.echo, resolve };
				if (opts.signal) {
					current.signal = opts.signal;
					current.onAbort = () => {
						tty.write("\r\n");
						finish({ kind: "aborted" });
					};
					opts.signal.addEventListener("abort", current.onAbort, {
						once: true,
					});
				}
				pump();
			});
		},
		close() {
			tty.removeListener("data", onData);
			tty.removeListener("end", onEnd);
			tty.removeListener("close", onEnd);
			if (current) finish({ kind: "aborted" });
			setRaw(false);
		},
	};
}

/** The reader of a prompt that something else can end: the terminal is given back then too, also while an answer is being checked. */
function createPromptReader(tty: Tty, signal?: AbortSignal): LineReader {
	const reader = createLineReader(tty);
	// after the reader's own handler of a running `ask`
	signal?.addEventListener("abort", () => queueMicrotask(reader.close), {
		once: true,
	});
	return reader;
}

export const CONSOLE_PROMPT = "neod is locked. Password or recovery key: ";

/** What the person at the keyboard is told for one answer of the opener. Never more than the answer's name and a wait time. */
export function answerText(a: {
	result: OpenResult;
	retryAfterS?: number;
}): string {
	switch (a.result) {
		case "opened":
		case "already-open":
			return "Opened. Starting the system...";
		case "wrong":
			return "Wrong password or recovery key.";
		case "busy":
			return "Another try is running. Wait a moment.";
		case "rate-limited":
			return `Too many wrong tries from the network. Wait ${a.retryAfterS ?? 900} seconds.`;
		default:
			return "The disk could not be opened. Try again.";
	}
}

/**
 * Asks for the password (or the recovery key) on a terminal until the volume is open. `source` is "console" for the keyboard and
 * "ssh:<address>" for the ssh menu. Resolves "opened" after an open, "aborted" when the signal fires (something else opened it),
 * "eof" when the terminal is gone.
 */
export async function runConsolePrompt(
	tty: Tty,
	client: OpenerClient,
	opts: { source?: string; signal?: AbortSignal } = {},
): Promise<"opened" | "aborted" | "eof"> {
	const reader = createPromptReader(tty, opts.signal);
	const source = opts.source ?? "console";
	try {
		for (;;) {
			const r = await reader.ask(CONSOLE_PROMPT, {
				echo: false,
				...(opts.signal && { signal: opts.signal }),
			});
			if (r.kind === "aborted") return "aborted";
			if (r.kind === "eof") return "eof";
			if (r.kind === "interrupt" || r.text === "") continue;
			let answer: Awaited<ReturnType<OpenerClient["open"]>>;
			try {
				answer = await client.open(r.text, source);
			} catch {
				answer = { result: "error" };
			}
			tty.write(`${answerText(answer)}\r\n`);
			if (answer.result === "opened" || answer.result === "already-open")
				return "opened";
		}
	} finally {
		reader.close();
	}
}

export const SET_PASSWORD_PROMPT =
	"Choose the disk password (12 to 512 characters): ";
export const SET_PASSWORD_AGAIN = "Again: ";
export const SET_PASSWORD_CODE_PROMPT = "One-time code of the request: ";

/**
 * The encryption script ended without an answer of its own (killed, or an exit code it does not use): the disk may be changed already, so this is
 * not "nothing changed". The program starts again and decides from the disk.
 */
export const ENCRYPTION_INTERRUPTED =
	"The encryption was interrupted and the disk may already be changed. This program starts again in a few seconds and asks again: for the new password, or for the disk password if the disk is encrypted by then. Do not switch the host off in between.";

/** What the person is told for the answer of a set-password request. Never the password and never the code. */
export function setPasswordAnswerText(a: {
	result: OpenResult;
	reason?: string;
	retryAfterS?: number;
	restart?: boolean;
}): string {
	if (a.restart) return ENCRYPTION_INTERRUPTED;
	switch (a.result) {
		case "opened":
			return "Done. The disk is encrypted from here on; the rest of it is encrypted in the background after the start. Starting the system...";
		case "busy":
			return "A password was chosen already in this start. Restart the host to choose again.";
		case "wrong":
			return "That code is not right. Use the one-time code that  neo-preboot inplace encrypt  showed when it armed this request.";
		case "rate-limited":
			return `Too many wrong tries from the network. Wait ${a.retryAfterS ?? 900} seconds, or use the console at the machine.`;
		default:
			return a.reason
				? "That password was not accepted. Choose another one."
				: "The encryption was not started and nothing on the disk changed. The host goes on starting as it was; the reason is in  neo-preboot inplace status  once it runs.";
	}
}

/**
 * Asks for the new password twice on a terminal (the in-place encryption's set-password mode), checks it, and sends it once. Resolves "done" after the
 * opener accepted it, "failed" when the opener could not start the encryption (the program ends: with a refusal the boot goes on plain), "aborted" when
 * the signal fires, "eof" when the terminal is gone. A password that breaks a rule, or a pair that differs, is asked again without sending anything.
 *
 * `askCode`: the one-time code of the request is asked first and sent with the password (the ssh menu: a network session is not the owner at the
 * machine). A wrong code asks for the code again, the password pair is kept in memory for that.
 */
export async function runSetPasswordPrompt(
	tty: Tty,
	client: OpenerClient,
	opts: { source?: string; signal?: AbortSignal; askCode?: boolean } = {},
): Promise<"done" | "failed" | "aborted" | "eof"> {
	const reader = createPromptReader(tty, opts.signal);
	const source = opts.source ?? "console";
	const ask = (prompt: string) =>
		reader.ask(prompt, {
			echo: false,
			...(opts.signal && { signal: opts.signal }),
		});
	let code: string | undefined;
	let password: string | undefined;
	try {
		for (;;) {
			if (opts.askCode && code === undefined) {
				const c = await ask(SET_PASSWORD_CODE_PROMPT);
				if (c.kind === "aborted") return "aborted";
				if (c.kind === "eof") return "eof";
				if (c.kind === "interrupt" || c.text.trim() === "") continue;
				code = c.text.trim();
			}
			if (password === undefined) {
				const first = await ask(SET_PASSWORD_PROMPT);
				if (first.kind === "aborted") return "aborted";
				if (first.kind === "eof") return "eof";
				if (first.kind === "interrupt" || first.text === "") continue;
				const problem = checkNewPassword(first.text);
				if (problem) {
					tty.write(`${newPasswordProblemText(problem)}\r\n`);
					continue;
				}
				const second = await ask(SET_PASSWORD_AGAIN);
				if (second.kind === "aborted") return "aborted";
				if (second.kind === "eof") return "eof";
				if (second.kind === "interrupt") continue;
				if (second.text !== first.text) {
					tty.write("The two entries differ. Try again.\r\n");
					continue;
				}
				password = first.text;
			}
			if (!client.setPassword) return "failed";
			let answer: Awaited<ReturnType<NonNullable<OpenerClient["setPassword"]>>>;
			try {
				answer = await client.setPassword(password, source, code);
			} catch {
				answer = { result: "error" };
			}
			tty.write(`${setPasswordAnswerText(answer)}\r\n`);
			if (answer.result === "opened") return "done";
			if (answer.result === "wrong") {
				code = undefined;
				continue;
			}
			if (
				answer.result === "busy" ||
				answer.result === "rate-limited" ||
				!answer.reason
			)
				return "failed";
			password = undefined;
		}
	} finally {
		reader.close();
	}
}
