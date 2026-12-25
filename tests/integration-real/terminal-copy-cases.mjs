// What a mouse selection in a neo terminal must copy (terminal-copy.test.ts): a screen, what is done on it with a real
// mouse (SGR reports, as xterm.js sends them) and the exact text that has to arrive as OSC 52. Plain JavaScript without
// imports: it runs inside the dev target, next to terminal-driver-scenario.mjs.

export const COLS = 40;
export const ROWS = 16;

const FULL = "0123456789".repeat(4);
const LONG = "abcdefghij".repeat(5); // two rows
const SPACED = `${"x".repeat(39)} yz`; // two rows; the first one ends in the space
const WIDE = "ab中文cd 😀z"; // cells: a0 b1 中2,3 文4,5 c6 d7 space8 😀9,10 z11
const TWO = "alpha bravo charlie\ndelta echo";

// rows:      0          1                      2             3   4     5     6,7   8,9     10        11       12       13
const LINES = [
	"top line",
	"alpha bravo charlie",
	"delta echo",
	"",
	WIDE,
	FULL,
	LONG,
	SPACED,
	"end 中",
	"go 😀",
	"a b c",
	"last line",
	"",
	"",
];
export const SCREEN = `\x1b[2J\x1b[H${LINES.join("\r\n")}`;

/** What a program in the session copies itself (`tmux load-buffer -w -`, as Claude Code does): it arrives unchanged. */
export const LOADED = [
	"a",
	"ab",
	"abc",
	"abcd",
	"endé",
	"end€",
	"end😀",
	"xx😀",
	"ends in a space ",
	"ends in a newline\n",
];

const quoted = (text) => `'${text.replaceAll("\n", "'\"$nl\"'")}'`;

/**
 * The pane's program: shows the screen in `screenFile`, then copies one of `LOADED` for every Enter. It waits for the size
 * the client gives the pane: text printed at another width would be wrapped anew, and every row would move.
 */
export const paneScript = (screenFile) =>
	[
		"stty -echo",
		"nl='",
		"'",
		`until [ "$(stty size)" = "${ROWS} ${COLS}" ]; do sleep 0.1; done`,
		"sleep 0.3",
		`cat '${screenFile}'`,
		...LOADED.flatMap((text) => [
			"read -r x",
			`printf '%s' ${quoted(text)} | tmux load-buffer -w -`,
		]),
		"exec sleep 100000",
		"",
	].join("\n");

/** Press at the first cell, move through the others with the button held, release at the last: `[column, row]`. */
const drag = (expected, ...cells) => ({ cells, expected });

export const DRAGS = {
	"forward in a line": drag("alpha", [0, 1], [4, 1]),
	"backward in a line": drag("alpha", [4, 1], [0, 1]),
	"to the last character": drag("bravo charlie", [6, 1], [18, 1]),
	"to the first blank behind the text": drag("bravo charlie", [6, 1], [19, 1]),
	"far past the end of the line": drag("bravo charlie", [6, 1], [39, 1]),
	"backward from past the end": drag("bravo charlie", [30, 1], [6, 1]),
	"one cell there and back": drag("a", [0, 1], [1, 1], [0, 1]),
	"lines, top to bottom": drag("bravo charlie\ndelta", [6, 1], [4, 2]),
	"lines, bottom to top": drag("bravo charlie\ndelta", [4, 2], [6, 1]),
	"lines, ending past the end": drag(TWO, [0, 1], [30, 2]),
	"lines, backward from past the end": drag(TWO, [30, 2], [0, 1]),
	"starting past the end of a line": drag("\ndelta", [30, 1], [4, 2]),
	"ending on an empty line": drag(TWO, [0, 1], [0, 3]),
	"ending far right on an empty line": drag(TWO, [0, 1], [25, 3]),
	"starting on an empty line": drag("\nab", [0, 3], [1, 4]),
	"upward to an empty line": drag("\nab", [1, 4], [0, 3]),
	"a line as wide as the pane": drag(FULL, [0, 5], [39, 5]),
	"a full line backward": drag(FULL, [39, 5], [0, 5]),
	"a wrapped line": drag(LONG, [0, 6], [9, 7]),
	"a wrapped line backward": drag(LONG, [9, 7], [0, 6]),
	"across the wrap": drag("fghijabcde", [35, 6], [4, 7]),
	"to the last cell of a wrapped row": drag(LONG.slice(0, 40), [0, 6], [39, 6]),
	"wrapped at a space, to the last letter": drag(
		"x".repeat(39),
		[0, 8],
		[38, 8],
	),
	"wrapped at a space, onto the space": drag(
		`${"x".repeat(39)} `,
		[0, 8],
		[39, 8],
	),
	"wrapped at a space, back from the space": drag(
		`${"x".repeat(39)} `,
		[39, 8],
		[0, 8],
	),
	"wrapped at a space, both rows": drag(SPACED, [0, 8], [1, 9]),
	"up to a wide character": drag("ab中", [0, 4], [2, 4]),
	"up to the right half of a wide character": drag("ab中", [0, 4], [3, 4]),
	"from the right half of a wide character": drag("中文c", [3, 4], [6, 4]),
	"back to the right half of a wide character": drag("中文c", [6, 4], [3, 4]),
	"from an emoji": drag("😀z", [9, 4], [11, 4]),
	"from the right half of an emoji": drag("😀z", [10, 4], [11, 4]),
	"back onto the right half of an emoji": drag("😀z", [11, 4], [10, 4]),
	"ending on an emoji": drag("d 😀", [7, 4], [10, 4]),
	"a line with wide characters, past the end": drag(WIDE, [0, 4], [39, 4]),
	"a line ending in a wide character": drag("end 中", [0, 10], [5, 10]),
	"a line ending in an emoji": drag("go 😀", [0, 11], [3, 11]),
	"backward from a line's last wide character": drag(
		"end 中",
		[5, 10],
		[0, 10],
	),
	"the last line, ending below it": drag("last line", [0, 13], [10, 14]),
};

const click = (times, expected, at) => ({ times, expected, at });

export const CLICKS = {
	"double click a word": click(2, "bravo", [7, 1]),
	"double click the first word": click(2, "alpha", [0, 1]),
	"double click the last word of a line": click(2, "charlie", [15, 1]),
	"double click a word of one character": click(2, "b", [2, 12]),
	"double click a last word of one character": click(2, "c", [4, 12]),
	"double click a word with wide characters": click(2, "ab中文cd", [2, 4]),
	"double click the right half of a wide character": click(
		2,
		"ab中文cd",
		[3, 4],
	),
	"double click a wrapped word": click(2, LONG, [0, 6]),
	"double click a word before a wrapping space": click(
		2,
		"x".repeat(39),
		[0, 8],
	),
	"triple click a line": click(3, "alpha bravo charlie", [3, 1]),
	"triple click a wrapped line": click(3, LONG, [2, 7]),
	"triple click a line wrapped at a space": click(3, SPACED, [2, 8]),
	"triple click a line with wide characters": click(3, WIDE, [1, 4]),
};

/** Done once more in scroll mode, entered with the wheel. */
export const SCROLLED = [
	"forward in a line",
	"backward in a line",
	"far past the end of the line",
	"backward from past the end",
	"from the right half of a wide character",
	"ending on an empty line",
	"double click a word",
	"triple click a line",
];

const ESC = "\x1b";
const report = (button, [column, row], release = false) =>
	`${ESC}[<${button};${column + 1};${row + 1}${release ? "m" : "M"}`;
/** Longer than tmux's click timer (500 ms), so that one case is never the second click of the one before. */
const BETWEEN_MS = 650;

/**
 * What the mouse tests do. `write` types into the attached client, `copies()` is every OSC 52 text so far, `held(name)` is
 * called while the button is still down (the test looks at what is marked), `mode(name)` after keys that enter or leave
 * scroll mode.
 */
export function copyDriver({ write, copies, sleep, held, mode }) {
	const copied = async (action) => {
		const before = copies().length;
		await action();
		for (let i = 0; i < 100 && copies().length === before; i += 1)
			await sleep(50);
		await sleep(BETWEEN_MS);
		return copies().slice(before);
	};
	const wheel = async () => {
		write(report(64, [0, 1]));
		await sleep(150);
	};
	const dragged = (name, { cells }, scrolled) =>
		copied(async () => {
			if (scrolled) await wheel();
			const [first, ...rest] = cells;
			write(report(0, first));
			// a move over one cell first, as a real mouse makes it
			const [to] = rest;
			const step = [
				first[0] + Math.sign(to[0] - first[0] || (first[0] === 0 ? 1 : -1)),
				first[1],
			];
			for (const cell of [step, ...rest]) {
				write(report(32, cell));
				await sleep(40);
			}
			// the highlight is drawn before anyone looks at it
			await sleep(350);
			await held(name);
			write(report(0, cells.at(-1), true));
		});
	const clicked = ({ times, at }, scrolled) =>
		copied(async () => {
			if (scrolled) await wheel();
			for (let i = 0; i < times; i += 1) {
				write(report(0, at));
				await sleep(20);
				write(report(0, at, true));
				await sleep(60);
			}
		});

	return {
		/** `{ name: [every text that one gesture copied] }`; `only` picks cases, `scrolled` does them in scroll mode. */
		async cases(only, scrolled = false) {
			const result = {};
			for (const [name, one] of Object.entries(DRAGS))
				if (!only || only.includes(name))
					result[name] = await dragged(name, one, scrolled);
			for (const [name, one] of Object.entries(CLICKS))
				if (!only || only.includes(name))
					result[name] = await clicked(one, scrolled);
			return result;
		},

		/** Scroll mode with the keyboard: a selection made there, and the keys that leave it. */
		async keyboard() {
			const type = async (...keys) => {
				for (const key of keys) {
					write(key);
					await sleep(60);
				}
			};
			// from the pane's cursor in the last row up to row 1, its start, mark, four to the right
			const selection = await copied(async () => {
				await wheel();
				await type(...Array(14).fill(`${ESC}[A`), "\x01", "\x00");
				await type("\x06", "\x06", "\x06", "\x06");
				await held("keyboard selection");
				await type(`${ESC}w`);
			});
			for (const [name, key] of [
				["escape", ESC],
				["q", "q"],
			]) {
				await wheel();
				await mode(`before ${name}`);
				await type(key);
				await sleep(200);
				await mode(`after ${name}`);
			}
			// prefix, PageUp
			await type("\x02", `${ESC}[5~`);
			await sleep(200);
			await mode("after page up");
			await type("q");
			await sleep(BETWEEN_MS);
			return selection;
		},

		/**
		 * A double click whose copy mode the test ends before the delayed copy: nothing is copied, and no `mode-keys` is left
		 * on the window.
		 */
		left: () => clicked(CLICKS["double click a word"]),

		/** One Enter for each of `LOADED`. */
		async loads() {
			const result = [];
			for (const _ of LOADED) result.push(...(await copied(() => write("\r"))));
			return result;
		},
	};
}

/**
 * The text of the highlighted cells (tmux's `mode-style`, yellow) in a `capture-pane -e` of a client; row 0 has the position.
 * The screen has no colours of its own, so any other background (tmux's red mark line) is named behind the text.
 */
export function marked(captured) {
	let on = false;
	let out = "";
	const others = new Set();
	for (const [row, line] of captured.split("\n").entries()) {
		// the captured group makes every second part an SGR sequence
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape that begins one
		for (const [i, part] of line.split(/(\x1b\[[0-9;]*m)/).entries()) {
			if (i % 2 === 1) {
				for (const code of part.slice(2, -1).split(";").map(Number)) {
					if (code === 43) on = true;
					else if (code === 0 || code === 49 || (code >= 40 && code <= 47))
						on = false;
					if (code !== 43 && code >= 40 && code <= 48) others.add(code);
				}
			} else if (on && row > 0) out += part;
		}
	}
	return others.size ? `${out} [background ${[...others].join()}]` : out;
}
