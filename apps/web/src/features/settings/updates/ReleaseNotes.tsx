import { Fragment, useState } from "react";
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

/** Drops raw HTML: whole script and style elements with their content, comments, and every tag. */
export function stripHtml(text: string): string {
	return text
		.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
		.replace(/<(script|style)\b[^>]*>[\s\S]*$/gi, "")
		.replace(/<!--[\s\S]*?(-->|$)/g, "")
		.replace(/<\/?[A-Za-z!?][^>]*>/g, "");
}

const INLINE = /!?\[([^\]]*)\]\(\s*([^)\s]*)[^)]*\)|\*\*([^*]+)\*\*|`([^`]+)`/g;

/** The inline marks of one line. A link `[text](address)` becomes "text" and the address as plain text. */
export function parseInline(line: string): NotePart[] {
	const parts: NotePart[] = [];
	let at = 0;
	for (const match of line.matchAll(INLINE)) {
		const start = match.index ?? 0;
		if (start > at) parts.push({ kind: "text", text: line.slice(at, start) });
		if (match[2] !== undefined) {
			const label = match[1] ?? "";
			if (label !== "") parts.push({ kind: "text", text: `${label} ` });
			if (match[2] !== "") parts.push({ kind: "url", text: `(${match[2]})` });
		} else if (match[3] !== undefined)
			parts.push({ kind: "bold", text: match[3] });
		else if (match[4] !== undefined)
			parts.push({ kind: "code", text: match[4] });
		at = start + match[0].length;
	}
	if (at < line.length) parts.push({ kind: "text", text: line.slice(at) });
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

export function ReleaseNotes({ notes }: { notes: string }) {
	const phone = useMediaQuery("(max-width: 719.98px)", false);
	const [open, setOpen] = useState(false);
	const blocks = parseNotes(notes);
	if (blocks.length === 0) return null;
	const limit = phone ? NOTES_LINES.phone : NOTES_LINES.desktop;
	const folded = blocks.length > limit && !open;
	const shown = folded ? blocks.slice(0, limit) : blocks;
	return (
		<fieldset className="upd-notes" aria-label="Release notes">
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
		</fieldset>
	);
}
