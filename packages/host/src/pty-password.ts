import type { SpawnTextPty } from "./pty-text.js";

// One password typed into a program's own prompt under a pseudo-terminal, once. The password is never in argv or the environment,
// and no text that leaves this module carries it. Shared by the key setup of a machine (apps/server vault/enrol.ts) and of a saved
// server (remote/server-key-install.ts).

// A prompt leaves its line open. A finished line that talks of a password is somebody else's text (a server's disconnect message).
const PASSWORD_PROMPT = /[Pp]assword[^\r\n]*:[ \t]*$/;
/** Enough to find the markers and ssh's error texts; a program cannot make neod keep more. */
const KEEP_CHARS = 32_768;

export interface PasswordRun {
	/** The exit code; null when the program was ended (time out, or asked for the password a second time). */
	code: number | null;
	/** What the program printed after the answer (or all of it, when it never asked), without `\r` and without the password. */
	text: string;
	/** The program asked for the password and got it. */
	sawPrompt: boolean;
	/** The program asked again after the answer: the password was wrong. It was not sent twice. */
	rejected: boolean;
	/** Whether the program printed `marker`. Asked here because a password that is part of a marker is cut out of `text`. */
	said(marker: string): boolean;
}

export function runWithPassword(options: {
	spawnPty: SpawnTextPty;
	file: string;
	args: string[];
	password: string;
	timeoutMs: number;
}): Promise<PasswordRun> {
	let secret: string | null = options.password;
	let output = "";
	let sawPrompt = false;
	let rejected = false;
	const pty = options.spawnPty(options.file, options.args, {
		// No SSH_ASKPASS, no secret: the password goes in through the terminal, once.
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		TERM: "dumb",
		LANG: "C",
	});
	return new Promise<number | null>((resolve) => {
		const timer = setTimeout(() => {
			pty.kill();
			resolve(null);
		}, options.timeoutMs);
		pty.onData((chunk) => {
			output = (output + chunk).slice(-KEEP_CHARS);
			// Asked again after the one answer (ssh falls back to keyboard-interactive): the password was wrong. Never answer twice.
			if (secret === null && sawPrompt && PASSWORD_PROMPT.test(output)) {
				rejected = true;
				pty.kill();
				return;
			}
			if (secret !== null && PASSWORD_PROMPT.test(output)) {
				pty.write(`${secret}\n`);
				secret = null;
				sawPrompt = true;
				output = "";
			}
		});
		pty.onExit((exit) => {
			clearTimeout(timer);
			resolve(exit);
		});
	}).then((code) => {
		secret = null;
		// Should the terminal have echoed the password, nothing that leaves here may carry it.
		const text = (
			options.password === "" ? output : output.split(options.password).join("")
		).replaceAll("\r", "");
		const said = (marker: string) => output.includes(marker);
		return { code, text, sawPrompt, rejected, said };
	});
}
