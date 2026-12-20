import { parseSlash } from "./commands.js";
import type { LiveSession } from "./locate.js";
import { stripAnsi } from "./parse.js";
import type { ViewEvent } from "./types.js";

// Sending a message into a running Claude Code TUI through its tmux pane, and deciding whether that is safe right now.
// Pure: the go/no-go decision for one message and the screen reading it rests on. The tmux programs that look, paste and press
// keys are in tmux-scripts.ts and run by tmux-send.ts. The screen heuristics below are modeled on the TUI's look and calibrated
// by the real-Claude test (tests/integration-real/claude-tmux.real-claude.test.ts): the registry `status` / `waitingFor`
// (and the plugin's hook state) is the primary signal; the screen can only veto.

/** The largest message sent through the composer. A bigger text is a file attachment, not a paste. */
export const MAX_MESSAGE_CHARS = 64 * 1024;
/** Time between the paste and Enter, so the TUI has taken the paste before it sees the Enter (no "paste burst" merge). */
export const PASTE_SETTLE_MS = 150;

export type Sanitized =
	{ ok: true; text: string } | { ok: false; reason: "empty" | "too-long" };

/**
 * Text that goes into the pane is made of plain characters only. The dangerous one is ESC: inside a bracketed paste the
 * sequence `ESC [ 2 0 1 ~` ENDS the paste, and what follows is typed as keystrokes (a pasted `y`, Enter, Esc... into a dialog).
 * Every C0 control except newline and tab, DEL and the C1 range are dropped; CRLF and CR become LF.
 */
export function sanitizeMessage(input: string): Sanitized {
	const cleaned = input
		.replace(/\r\n?/g, "\n")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
	// leading newlines and trailing whitespace go; no `\s+$` pattern: on a long run of spaces followed by a letter it is quadratic
	let from = 0;
	while (cleaned[from] === "\n") from += 1;
	const text = cleaned.slice(from).trimEnd();
	if (text.trim() === "") return { ok: false, reason: "empty" };
	if (text.length > MAX_MESSAGE_CHARS) return { ok: false, reason: "too-long" };
	return { ok: true, text };
}

export type ScreenState =
	| { kind: "dialog"; question: string }
	/** A prompt box was found; `busy`: a working line ("esc to interrupt") sits above it. */
	| { kind: "prompt"; draft: string; busy: boolean }
	/** A working line, no readable prompt box. */
	| { kind: "busy" }
	/**
	 * A slash menu is open. Claude Code 2.1.353 draws it ABOVE the prompt box (the older prototype below it); `draft` is the box's
	 * text and `selected` the names (command and alias) of the highlighted row, which Enter would run.
	 */
	| { kind: "menu"; draft: string; selected: string[] }
	| { kind: "vim-normal" }
	| { kind: "unknown" };

const DIM_ON = "\u001b[2m";
const DIM_OFF = ["\u001b[22m", "\u001b[0m", "\u001b[m"] as const;

/**
 * The text without its dim runs: dim text (SGR 2) is the prompt's placeholder suggestion, not a draft. Each run goes from `ESC[2m` to
 * the nearest `ESC[22m`, `ESC[0m` or `ESC[m`; a run that never ends stays. One pass (the pattern `ESC[2m[\s\S]*?(...)` tries every
 * unclosed start against the whole rest of the text, and a screen is written by whatever runs in the pane): each ending is looked
 * up again only once the scan has passed its last position, so the time is linear.
 */
export function withoutDim(text: string): string {
	let out = "";
	let at = 0;
	const next = DIM_OFF.map(() => -2);
	for (;;) {
		const open = text.indexOf(DIM_ON, at);
		if (open < 0) break;
		const from = open + DIM_ON.length;
		let end = -1;
		let endLength = 0;
		DIM_OFF.forEach((off, i) => {
			if ((next[i] as number) !== -1 && (next[i] as number) < from)
				next[i] = text.indexOf(off, from);
			const found = next[i] as number;
			if (found >= 0 && (end < 0 || found < end)) {
				end = found;
				endLength = off.length;
			}
		});
		if (end < 0) break;
		out += text.slice(at, open);
		at = end + endLength;
	}
	return out + text.slice(at);
}

/** The line without the spaces and tabs at its end (a loop: `/[ \t]+$/` is quadratic on a long run of blanks followed by a letter). */
export function trimBlanksEnd(line: string): string {
	let end = line.length;
	while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end -= 1;
	return end === line.length ? line : line.slice(0, end);
}

/**
 * A line shaped like a row of the slash menu, however much of it parses: an optional pointer, then `/` and something. Under a `/`
 * draft any such line directly above or below the box makes the screen a menu (fail closed): a row with no description,
 * a cut name, a `>` pointer or a single row all count, and Enter is pressed only when the highlighted row is read and is the command.
 */
const MENU_ROW = /^\s*(?:[❯>]\s*)?\/\S/;
/**
 * Below the box only a row with a pointer, or one of the full row shape (name, two spaces, description), is a menu row: a status line
 * under the box may well start with a path (`/home/user/proj · main`), and that is no menu.
 */
const BELOW_ROW =
	/^\s*(?:[❯>]\s*\/|(?:[❯>]\s*)?\/[A-Za-z][\w:.-]*(?:\s\([^)]*\))?\s{2,}\S)/;
/** A row that carries the pointer (the highlighted one). */
const POINTER_ROW = /^\s*[❯>]\s*\//;
/** How far above the prompt box a slash menu may reach (its rows and their wrapped lines). */
const MENU_LINES_ABOVE = 14;

/**
 * The command and alias names of a highlighted row (`❯ /usage (cost)   Show ...`), or null when the row does not read cleanly: the
 * name must end at white space or the end of the line (a name cut with an ellipsis, or with a character outside the name set, is
 * not the command it looks like).
 */
function highlighted(row: string): string[] | null {
	const m = /^\s*[❯>]\s*\/([A-Za-z][\w:.-]*)(?:\s\(([^)]*)\))?(?=\s|$)/.exec(
		row,
	);
	return m ? [m[1] as string, ...(m[2] ? [m[2]] : [])] : null;
}

interface MenuScan {
	rows: number;
	/** The names of the highlighted row nearest the box; empty when there is none or it does not read cleanly. */
	selected: string[];
}

/** Takes the rows of `ordered` (nearest to the box first) up to the first line that is neither a row nor a wrapped continuation. */
function scanRows(
	ordered: Iterable<string>,
	isRow: (line: string) => boolean = (l) => MENU_ROW.test(l),
): MenuScan {
	let rows = 0;
	let selected: string[] = [];
	let pointer = false;
	for (const line of ordered) {
		if (isRow(line)) {
			rows += 1;
			// the nearest pointer row decides, read or not: a row that does not read must not hand the choice to one further away
			if (!pointer && POINTER_ROW.test(line)) {
				pointer = true;
				selected = highlighted(line) ?? [];
			}
			continue;
		}
		if (/^\s{6,}\S/.test(line)) continue; // a wrapped description
		break;
	}
	return { rows, selected };
}

/**
 * The slash menu directly above the prompt box: the block of lines that end at the box's top rule and are menu rows or their wrapped
 * continuation lines (deeply indented). Rows further up (old prompts echoed in the conversation, answers) are not part of it.
 */
function menuAbove(lines: string[], top: number): MenuScan {
	const above: string[] = [];
	for (let i = top - 1; i >= 0 && i >= top - MENU_LINES_ABOVE; i--)
		above.push(lines[i] as string);
	return scanRows(above);
}

/** The most non-menu lines that may sit below the prompt box (its footer line, a hint or two). */
const BELOW_BOX_LINES = 4;

/**
 * Classifies a `capture-pane -p` (or `-p -e`) screen of the Claude Code TUI. Heuristic; see the header comment. The order matters:
 * vim NORMAL, then the prompt box (read before the spinner, so a draft typed while Claude works is seen, and before any dialog
 * look-alike, so Claude's own numbered prose above an empty box is not taken for a dialog), then the menu below it, then a dialog
 * (only when no prompt box is at the bottom), then a working line, then unknown.
 */
export function classifyScreen(
	captured: string,
	options: { vim?: boolean } = {},
): ScreenState {
	const lines = stripAnsi(withoutDim(captured))
		.split("\n")
		.map((l) => l.trimEnd());
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	const tail = lines.slice(-14);
	const tailText = tail.join("\n");

	if (/--\s*NORMAL\s*--/.test(tail.slice(-3).join("\n")))
		return { kind: "vim-normal" };

	// The prompt box: the last two horizontal rules with the input between them, and not much below.
	const rules: number[] = [];
	lines.forEach((l, i) => {
		if (/^[─━-]{10,}$/.test(l.trim())) rules.push(i);
	});
	const bottom = rules[rules.length - 1];
	const top = rules[rules.length - 2];
	if (bottom !== undefined && top !== undefined && bottom - top >= 2) {
		const box = lines.slice(top + 1, bottom);
		const marker = /^\s*([❯>])\s?(.*)$/.exec(box[0] ?? "");
		const below = lines.slice(bottom + 1);
		const isMenuRow = (l: string) => BELOW_ROW.test(l);
		const belowRows = below.filter(isMenuRow).length;
		// 2.1.353 draws the menu directly above the box; the box's text then starts with a slash
		const above = menuAbove(lines, top);
		const draft = [
			marker?.[2] ?? "",
			...box.slice(1).map((l) => l.replace(/^\s{2}/, "")),
		]
			.join("\n")
			.trim();
		if (
			marker &&
			below.filter((l) => !isMenuRow(l)).length <= BELOW_BOX_LINES
		) {
			const slash = draft.startsWith("/");
			if (belowRows >= 2 || (slash && belowRows >= 1)) {
				// a menu below the box (the older prototype); when one is drawn above as well, which row Enter runs is not known
				return {
					kind: "menu",
					draft,
					selected: above.rows > 0 ? [] : scanRows(below, isMenuRow).selected,
				};
			}
			if (slash && above.rows >= 1)
				return { kind: "menu", draft, selected: above.selected };
			// vim mode: Claude Code shows `-- INSERT --` in the footer in insert mode and nothing in normal mode (2.1.353)
			if (options.vim === true && !/--\s*INSERT\s*--/.test(below.join("\n")))
				return { kind: "vim-normal" };
			// the working footer sits under the box ("esc to interrupt"), the spinner line above it
			const busy =
				lines
					.slice(Math.max(0, top - 8), top)
					.some((l) => /esc to interrupt/i.test(l)) ||
				below.some((l) => /esc to interrupt/i.test(l));
			return { kind: "prompt", draft, busy };
		}
	}

	// the question is at most 500 characters: with no limit every `Do you want to ` of a long line reads to the end of the line
	const question =
		/(Do you want to [^\n?]{0,500}\?|Would you like to [^\n?]{0,500}\?)/.exec(
			tailText,
		);
	const numbered =
		/^\s*(?:[❯>]\s*)?1\.\s+\S/m.test(tailText) &&
		/^\s*(?:[❯>]\s*)?2\.\s+\S/m.test(tailText);
	if (
		(question && numbered) ||
		(numbered && /esc to cancel/i.test(tailText)) ||
		/Enter to confirm\s*[·.-]\s*Esc to cancel/i.test(tailText)
	) {
		return { kind: "dialog", question: question?.[1] ?? "dialog" };
	}
	if (/esc to interrupt/i.test(tail.slice(-8).join("\n")))
		return { kind: "busy" };
	return { kind: "unknown" };
}

export type GuardRefusal =
	| "waiting-for-answer" // a permission prompt / question / dialog is open (registry, hook or screen)
	| "copy-mode" // tmux copy mode: keys would go to tmux, not Claude
	| "composer-not-empty" // the owner (or another device) has a draft in the TUI prompt
	| "menu-open"
	/** A panel of Claude Code's own (usage, model picker, status) is open: the registry says `waiting` for "dialog open". */
	| "panel-open"
	| "vim-normal"
	| "not-live" // no live Claude process for the pane
	| "busy-command"; // a slash or ! command while a turn runs: held until the turn ends

/** What the registry says in `waitingFor` while one of Claude Code's own panels is open (2.1.353; a permission prompt says "permission prompt", a question "input needed"). */
export const PANEL_WAIT = "dialog open";

export type SendDecision =
	| {
			ok: true /** The TUI will queue it (a turn is running); the transcript shows enqueue then the message. */;
			willQueue: boolean;
	  }
	| { ok: false; reason: GuardRefusal; hint: string };

export interface SendContext {
	/** From the registry file / `claude agents --json` (null: no live process found). */
	live: Pick<LiveSession, "status" | "waitingFor"> | null;
	/** From capture-pane of the pane, or null when it could not be read. */
	screen: ScreenState | null;
	/** `#{pane_in_mode}` of tmux: 1 in copy mode. */
	paneInMode: boolean;
	text: string;
}

/**
 * Go / no-go for one message. The registry status is the primary signal because it is Claude Code's own (documented through
 * `claude agents --json`: busy | idle | waiting, with `waitingFor`: permission prompt, input needed, sandbox request, worker
 * request, dialog open). The screen can only VETO (a dialog the registry has not caught up with, a draft, a menu, vim NORMAL).
 * Nothing here ever answers a dialog: answering is a separate, explicit action of the owner (arrow keys / 1 / 2 / Esc).
 * Which command names may be sent at all is decided before any sender runs (bridge/commands.ts `commandVerdict`).
 */
export function decideSend(ctx: SendContext): SendDecision {
	if (!ctx.live)
		return {
			ok: false,
			reason: "not-live",
			hint: "No Claude Code process runs in this terminal.",
		};
	if (ctx.live.status === "waiting" && ctx.live.waitingFor === PANEL_WAIT)
		return {
			ok: false,
			reason: "panel-open",
			hint: "A panel is open in the terminal.",
		};
	if (ctx.live.status === "waiting")
		return {
			ok: false,
			reason: "waiting-for-answer",
			hint: `Claude is waiting: ${ctx.live.waitingFor ?? "a dialog is open"}. Answer it in the terminal view.`,
		};
	if (ctx.screen?.kind === "dialog")
		return {
			ok: false,
			reason: "waiting-for-answer",
			hint: `A dialog is open: ${ctx.screen.question}`,
		};
	if (ctx.paneInMode)
		return {
			ok: false,
			reason: "copy-mode",
			hint: "The terminal is in scroll/copy mode.",
		};
	if (ctx.screen?.kind === "menu")
		return {
			ok: false,
			reason: "menu-open",
			hint: "A menu is open in the terminal prompt.",
		};
	if (ctx.screen?.kind === "vim-normal")
		return {
			ok: false,
			reason: "vim-normal",
			hint: "The prompt is in vim NORMAL mode.",
		};
	if (ctx.screen?.kind === "prompt" && ctx.screen.draft !== "")
		return {
			ok: false,
			reason: "composer-not-empty",
			hint: "The terminal prompt already holds text.",
		};

	const busy =
		ctx.live.status === "busy" ||
		ctx.screen?.kind === "busy" ||
		(ctx.screen?.kind === "prompt" && ctx.screen.busy);
	if (busy && (parseSlash(ctx.text) || ctx.text.startsWith("!")))
		// Per the docs commands and ! commands are held until the turn ends (messages are passed on within the turn).
		return {
			ok: false,
			reason: "busy-command",
			hint: "Claude is working: a command is held until the turn ends.",
		};
	return { ok: true, willQueue: busy };
}

const strip = (s: string) => s.replace(/\s+/g, "");

/**
 * Claude Code 2.1.353 turns a paste that is nothing but the path of an image file (bare, quoted or with backslash-escaped spaces,
 * one or several) into `[Image #n]` markers; any other paste, a path in a sentence or the path of a text file included, stays
 * text. Measured on the real TUI. The markers show the sent text only when the sent text IS that many image paths.
 */
function imagePathsOnly(sent: string, markers: number): boolean {
	const tokens = sent.trim().match(/'[^'\n]+'|"[^"\n]+"|(?:\\.|\S)+/g) ?? [];
	if (tokens.length === 0 || tokens.length !== markers) return false;
	return tokens.every((token) => {
		const path =
			/^(['"])(.*)\1$/.exec(token)?.[2] ?? token.replace(/\\(.)/g, "$1");
		return /^\/.+\.(?:png|jpe?g|gif|webp)$/i.test(path);
	});
}

/**
 * Does the prompt box show what was pasted? Claude Code collapses a long paste to `[Pasted text #1 +N lines]` and may wrap or
 * re-space the rest, so the check is on the characters without any white space: the first 40 of the draft must be inside the sent
 * text. A box of nothing but `[Image #n]` markers shows a sent text of nothing but that many image paths. An empty draft never
 * shows anything. Enter is pressed only after this is true.
 */
export function draftShowsSent(draft: string, sent: string): boolean {
	const seen = strip(draft);
	if (seen === "") return false;
	if (/\[Pasted text #\d+/.test(draft)) return true;
	const marks = draft.replace(/\s+/g, " ").trim();
	if (
		/^(?:\[Image #\d+\] ?)+$/.test(marks) &&
		imagePathsOnly(sent, (marks.match(/\[Image #\d+\]/g) ?? []).length)
	)
		return true;
	return strip(sent).includes(seen.slice(0, 40));
}

/** Would Enter on the highlighted menu row run the command that was pasted? (`/cost` highlights `/usage (cost)`.) */
export function menuSelectionIs(selected: string[], sent: string): boolean {
	const word = /^\/([A-Za-z][\w:.-]*)/.exec(sent.trim())?.[1];
	return word !== undefined && selected.includes(word);
}

export type Delivery = "delivered" | "queued" | "pending";

/**
 * What Claude Code records of a message, compared with what was sent: CRLF and CR become LF, invisible format characters (zero
 * width space, joiners, bidi marks) and the trailing spaces of each line are dropped, then the ends are trimmed.
 */
export function deliveryText(text: string): string {
	return text
		.replace(/\r\n?/g, "\n")
		.replace(/\p{Cf}/gu, "")
		.split("\n")
		.map(trimBlanksEnd)
		.join("\n")
		.trim();
}

/**
 * Did the sent text reach Claude? Look at the transcript events after the send: the user message with the same text (delivered),
 * an enqueue with it (queued while a turn runs), or for a slash command its `local-command`. "pending" means nothing yet: the UI
 * shows "sent" and keeps looking for a few seconds, then "not confirmed": it must NOT send again on its own (a double send is
 * worse than an unconfirmed one).
 */
export function matchDelivery(
	sent: string,
	events: readonly ViewEvent[],
): Delivery {
	const want = deliveryText(sent);
	const slash = parseSlash(want);
	let queued = false;
	for (const event of events) {
		if (event.kind === "user-message" && deliveryText(event.text) === want)
			return "delivered";
		if (slash && event.kind === "local-command" && event.command === slash.name)
			return "delivered";
		if (
			event.kind === "queue" &&
			event.operation === "enqueue" &&
			deliveryText(event.text) === want
		)
			queued = true;
	}
	return queued ? "queued" : "pending";
}

/** A token bucket for sends per session (pure: the caller passes the time). */
export function createSendLimiter(max: number, perMs: number) {
	const stamps: number[] = [];
	return {
		take(now: number): boolean {
			while (stamps.length > 0 && now - (stamps[0] as number) >= perMs)
				stamps.shift();
			if (stamps.length >= max) return false;
			stamps.push(now);
			return true;
		},
	};
}
