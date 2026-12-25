// What of a note's code block may be typed at a terminal's prompt ("To terminal"). Nothing here may make anything run: a
// shell without bracketed paste (and a tmux in between, which drops the brackets for it) runs a line at every line break,
// and control characters and escape sequences are keys. So one line is typed at a time, with no character that is not
// plain text, and never a line break.

/** A longer line is not typed: a terminal line has its own limit (4096 bytes without a line editor). */
export const TERMINAL_TEXT_MAX = 4000;

/** Every control character but tab, line feed and carriage return, which are dealt with below. */
const CONTROL = /[^\P{Cc}\t\n\r]/u;
/** Characters that show as nothing or change the order of what is shown; the two joiners are part of emoji and scripts. */
const HIDDEN = /[^\P{Cf}\u200c\u200d]|[\u034f\u115f\u1160\u2800\u3164\uffa0]/u;
const BREAK = /\r\n|\r|\n|\u2028|\u2029/;

export type TerminalLines = { lines: string[] } | { refused: string };

/** The command lines of a code block, each ready to be typed as it is; or why nothing of it is typed. */
export function terminalLines(code: string): TerminalLines {
	if (CONTROL.test(code)) return { refused: "It holds a control character." };
	if (HIDDEN.test(code))
		return { refused: "It holds a character that cannot be seen." };
	const lines: string[] = [];
	let joined = "";
	const end = () => {
		let line = joined.trim();
		// A space behind a backslash is part of the command: without it the backslash would ask for one more line.
		if ((/\\*$/.exec(line)?.[0].length ?? 0) % 2 === 1 && /\s$/.test(joined))
			line += " ";
		joined = "";
		if (line !== "" && !line.startsWith("#")) lines.push(line);
	};
	for (const raw of code.split(BREAK)) {
		const line = raw.replaceAll("\t", " ");
		// An odd number of backslashes at the end continues the line: the shell takes backslash and break away.
		if ((/\\*$/.exec(line)?.[0].length ?? 0) % 2 === 1) {
			joined += line.slice(0, -1);
			continue;
		}
		joined += line;
		end();
	}
	end();
	if (lines.length === 0) return { refused: "There is no command in it." };
	if (lines.some((line) => line.length > TERMINAL_TEXT_MAX))
		return { refused: "A line of it is too long." };
	return { lines };
}
