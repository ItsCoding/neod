import { Fragment, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { useMediaQuery } from "@/lib/hooks";

// The notes of a release come from a signed manifest, but they are still text somebody else wrote. They are shown through a fixed
// subset of Markdown (headings, bullets, bold, code) built from React text nodes only: no HTML is ever put into the page, markup
// that looks like HTML is dropped, and a link is shown as its text with the address next to it, not as something to click.

export type NotePart =
	| { kind: "text"; text: string }
	| { kind: "bold"; text: string }
	| { kind: "code"; text: string }
	| { kind: "url"; text: string };

export type NoteBlock = {
	kind: "heading" | "bullet" | "line";
	parts: NotePart[];
};

/**
 * Drops every tag (`<` or `</`, a letter, `!` or `?`, and up to the next `>`). A scan, not a pattern: a line of `<a<a<a` with no
 * `>` must not make every `<` read to the end. When no `>` is left, no later tag can close either, and the rest stays as it is.
 */
function dropTags(text: string): string {
	let out = "";
	let kept = 0;
	let from = 0;
	let gt = -2;
	while (true) {
		const lt = text.indexOf("<", from);
		if (lt < 0) break;
		const first = text[lt + 1] === "/" ? text[lt + 2] : text[lt + 1];
		if (first !== undefined && /[A-Za-z!?]/.test(first)) {
			if (gt < lt) gt = text.indexOf(">", lt + 1);
			if (gt < 0) break;
			out += text.slice(kept, lt);
			kept = gt + 1;
			from = gt + 1;
		} else from = lt + 1;
	}
	return out + text.slice(kept);
}

const ELEMENT_NAMES = ["script", "style"] as const;
const WORD_CHAR = /[A-Za-z0-9_]/;

/** The index just after `</name` plus spaces and `>`, when a closing tag of that name starts at `at`; otherwise -1. */
function closingTagEnd(text: string, at: number, name: string): number {
	if (text.slice(at, at + 2 + name.length).toLowerCase() !== `</${name}`)
		return -1;
	let i = at + 2 + name.length;
	while (i < text.length && /\s/.test(text[i] ?? "")) i += 1;
	return text[i] === ">" ? i + 1 : -1;
}

/**
 * Drops whole script and style elements with their content: from the opening tag to the matching closing tag, or to the end of the
 * text when there is none. A scan, not a pattern (the same reason as `dropTags`): every `<` is looked at once, and the search for
 * an opening tag's `>` and for a closing tag only ever moves forward, so a hostile text costs time in proportion to its length.
 */
function dropElements(text: string): string {
	let out = "";
	let kept = 0;
	let from = 0;
	let gt = -2;
	while (true) {
		const lt = text.indexOf("<", from);
		if (lt < 0) break;
		from = lt + 1;
		const name = ELEMENT_NAMES.find(
			(n) => text.slice(lt + 1, lt + 1 + n.length).toLowerCase() === n,
		);
		if (name === undefined) continue;
		if (WORD_CHAR.test(text[lt + 1 + name.length] ?? "")) continue;
		// The opening tag ends at the next `>`. When no `>` is left, no later opening tag can end either.
		if (gt < lt) gt = text.indexOf(">", lt + 1);
		if (gt < 0) break;
		let end = text.length;
		let close = text.indexOf("</", gt + 1);
		while (close >= 0) {
			const after = closingTagEnd(text, close, name);
			if (after >= 0) {
				end = after;
				break;
			}
			close = text.indexOf("</", close + 2);
		}
		out += text.slice(kept, lt);
		kept = end;
		from = end;
	}
	return out + text.slice(kept);
}

/** Drops raw HTML: whole script and style elements with their content, comments, and every tag. */
export function stripHtml(text: string): string {
	return dropTags(dropElements(text).replace(/<!--[\s\S]*?(-->|$)/g, ""));
}

/**
 * The inline marks of one line, found by one pass over it (no regular expression with a lazy or nested quantifier: a hostile line
 * of up to 16 KiB must cost time in proportion to its length). A link `[text](address)` becomes "text" and the address as plain
 * text; `**bold**` and `` `code` `` are kept. A mark that is never closed stays plain text.
 */
export function parseInline(line: string): NotePart[] {
	const parts: NotePart[] = [];
	let text = "";
	const flush = () => {
		if (text !== "") parts.push({ kind: "text", text });
		text = "";
	};
	// The next place of a character at or after `from`. The starts only move forward, so a hit that is still ahead is still the
	// first one, and a miss stays a miss: every character of the line is looked at once per search, however many starts there are.
	const finder = (find: string) => {
		let at = -2;
		return (from: number): number => {
			if (at === -1) return -1;
			if (at < from) at = line.indexOf(find, from);
			return at;
		};
	};
	const nextBracket = finder("]");
	const nextParen = finder(")");
	const nextStar = finder("*");
	const nextTick = finder("`");
	let i = 0;
	while (i < line.length) {
		const ch = line[i];
		const open = ch === "!" ? i + 1 : i;
		if (line[open] === "[") {
			const closeBracket = nextBracket(open + 1);
			const closeParen =
				closeBracket >= 0 && line[closeBracket + 1] === "("
					? nextParen(closeBracket + 2)
					: -1;
			if (closeParen >= 0) {
				const label = line.slice(open + 1, closeBracket);
				const address = line
					.slice(closeBracket + 2, closeParen)
					.trimStart()
					.split(/\s/, 1)[0];
				flush();
				if (label !== "") parts.push({ kind: "text", text: `${label} ` });
				if (address) parts.push({ kind: "url", text: `(${address})` });
				i = closeParen + 1;
				continue;
			}
		} else if (ch === "*" && line[i + 1] === "*") {
			const star = nextStar(i + 2);
			if (star > i + 2 && line[star + 1] === "*") {
				flush();
				parts.push({ kind: "bold", text: line.slice(i + 2, star) });
				i = star + 2;
				continue;
			}
		} else if (ch === "`") {
			const tick = nextTick(i + 1);
			if (tick > i + 1) {
				flush();
				parts.push({ kind: "code", text: line.slice(i + 1, tick) });
				i = tick + 1;
				continue;
			}
		}
		text += ch;
		i += 1;
	}
	flush();
	return parts;
}

/** The blocks of the notes, one per non-empty line. */
export function parseNotes(notes: string): NoteBlock[] {
	const blocks: NoteBlock[] = [];
	for (const raw of stripHtml(notes).split(/\r?\n/)) {
		const line = raw.trimEnd();
		if (line.trim() === "") continue;
		const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
		if (heading) {
			blocks.push({ kind: "heading", parts: parseInline(heading[1] ?? "") });
			continue;
		}
		const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
		if (bullet) {
			blocks.push({ kind: "bullet", parts: parseInline(bullet[1] ?? "") });
			continue;
		}
		blocks.push({ kind: "line", parts: parseInline(line.trim()) });
	}
	return blocks;
}

/**
 * The first one or two sentences of the notes as plain text, for a folded release: of the first line that is not a heading
 * (of the first heading when there is nothing else).
 */
export function noteLead(notes: string): string {
	const blocks = parseNotes(notes);
	const block = blocks.find((b) => b.kind !== "heading") ?? blocks[0];
	const text = (block?.parts ?? [])
		.filter((part) => part.kind !== "url")
		.map((part) => part.text)
		.join("")
		.replace(/\s+/g, " ")
		.trim();
	return text.split(/(?<=[.!?]) /, 2).join(" ");
}

const PART_KEY = (index: number) => `p${index}`;

function Parts({ parts }: { parts: NotePart[] }) {
	return (
		<>
			{parts.map((part, index) => {
				const key = PART_KEY(index);
				if (part.kind === "bold") return <b key={key}>{part.text}</b>;
				if (part.kind === "code")
					return (
						<code key={key} className="mono">
							{part.text}
						</code>
					);
				if (part.kind === "url")
					return (
						<span key={key} className="mono muted">
							{part.text}
						</span>
					);
				return <Fragment key={key}>{part.text}</Fragment>;
			})}
		</>
	);
}

/** Lines shown before the rest is folded: 12 on a desktop, 8 on a phone. */
export const NOTES_LINES = { desktop: 12, phone: 8 } as const;

export function ReleaseNotes({
	notes,
	label = "Release notes",
}: {
	notes: string;
	/** The name of the region; each on a page needs its own. */
	label?: string;
}) {
	const phone = useMediaQuery("(max-width: 719.98px)", false);
	const [open, setOpen] = useState(false);
	const blocks = useMemo(() => parseNotes(notes), [notes]);
	if (blocks.length === 0) return null;
	const limit = phone ? NOTES_LINES.phone : NOTES_LINES.desktop;
	const folded = blocks.length > limit && !open;
	const shown = folded ? blocks.slice(0, limit) : blocks;
	return (
		<section className="upd-notes" aria-label={label}>
			{shown.map((block, index) => {
				const key = `b${index}`;
				if (block.kind === "heading")
					return (
						<p key={key} className="upd-notes-h">
							<Parts parts={block.parts} />
						</p>
					);
				if (block.kind === "bullet")
					return (
						<p key={key} className="upd-notes-li">
							<span aria-hidden="true">•</span>
							<span>
								<Parts parts={block.parts} />
							</span>
						</p>
					);
				return (
					<p key={key}>
						<Parts parts={block.parts} />
					</p>
				);
			})}
			{blocks.length > limit ? (
				<Button
					size="sm"
					variant="ghost"
					aria-expanded={!folded}
					onClick={() => setOpen(!open)}
				>
					{folded ? `Show all ${blocks.length} lines` : "Show less"}
				</Button>
			) : null}
		</section>
	);
}
