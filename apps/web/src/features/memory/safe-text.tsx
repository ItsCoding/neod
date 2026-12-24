import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

// Text of a conversation is data a stranger may have written: it is only ever a text node. No HTML, no Markdown, no picture
// and no link is made of it. A web address can be opened, but only after a question that shows all of it.

/** A range of the text to mark, as string indexes, end excluded. */
export type Mark = readonly [number, number];

/** How many places of one text are marked by words, and how many addresses of it can be opened. */
const MARKS_MAX = 500;
const LINKS_MAX = 200;

/** A terminal's colour or cursor code (ESC is written as an escape of the pattern, not as the character). */
const ANSI = "\\u{1b}\\[[0-9;?]{0,32}[ -/]{0,4}[@-~]";
const UNSEEN = new RegExp(
	`${ANSI}|\\r\\n|[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\p{Zl}\\p{Zp}]`,
	"gu",
);
const beyondAscii = (char: string | undefined) =>
	char !== undefined && char.charCodeAt(0) > 127;

/**
 * The text as it can be shown: characters that draw nothing or turn the writing around stand there as `⟨U+202E⟩`, and the
 * colour codes of a terminal are left out. Joiners between letters of other scripts and between emoji stay.
 */
export function visible(text: string): string {
	return text.replace(UNSEEN, (found, at: number, all: string) => {
		if (found === "\n" || found === "\t") return found;
		if (found === "\r\n") return "\n";
		if (found.length > 2 && found.startsWith("\u{1b}")) return "";
		if (
			(found === "\u200c" || found === "\u200d") &&
			beyondAscii(all[at - 1]) &&
			beyondAscii(all[at + 1])
		)
			return found;
		const code = (found.codePointAt(0) ?? 0).toString(16).toUpperCase();
		return `⟨U+${code.padStart(4, "0")}⟩`;
	});
}

const escaped = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Where the typed words stand in a text. One word also finds itself inside a longer one (caddy in Caddyfile); of several words
 * each must stand on its own, so that "time zone" does not light up every "timer".
 */
export function wordMarks(text: string, words: readonly string[]): Mark[] {
	const wanted = words.filter((w) => w !== "");
	if (wanted.length === 0) return [];
	const whole = wanted.length > 1;
	const pattern = new RegExp(
		wanted
			.map((w) => (whole ? `(?<!\\p{L})${escaped(w)}(?!\\p{L})` : escaped(w)))
			.join("|"),
		"giu",
	);
	const marks: Mark[] = [];
	for (const found of text.matchAll(pattern)) {
		marks.push([found.index, found.index + found[0].length]);
		if (marks.length >= MARKS_MAX) break;
	}
	return marks;
}

const SECRET =
	/\[(secret removed: (?:private key|token|password|connection|cookie|secret file))\]/g;
// Ends before anything that is not part of an address, and before characters that would not be seen.
const ADDRESS = /https?:\/\/[^\s<>"'`\p{Cc}\p{Cf}]+/giu;
const TRAILING = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}", "*"]);

/** The address as the browser would open it, or null. */
export function openable(raw: string): { href: string; host: string } | null {
	try {
		const url = new URL(raw);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		return { href: url.href, host: url.host };
	} catch {
		return null;
	}
}

type Span = { start: number; end: number };

function addresses(text: string) {
	const found: (Span & { href: string; host: string })[] = [];
	for (const match of text.matchAll(ADDRESS)) {
		let raw = match[0];
		// by hand: a pattern anchored at the end would look at a long run of dots over and over
		let end = raw.length;
		while (end > 0 && TRAILING.has(raw[end - 1] as string)) end--;
		raw = raw.slice(0, end);
		const target = openable(raw);
		if (!target) continue;
		found.push({
			start: match.index,
			end: match.index + raw.length,
			...target,
		});
		if (found.length >= LINKS_MAX) break;
	}
	return found;
}

function AddressLink({
	href,
	host,
	children,
}: {
	href: string;
	host: string;
	children: ReactNode;
}) {
	const [asking, setAsking] = useState(false);
	return (
		<>
			<button type="button" className="mm-url" onClick={() => setAsking(true)}>
				{children}
			</button>
			{asking ? (
				<Dialog
					open
					onOpenChange={(open) => !open && setAsking(false)}
					title="Open this address?"
					icon="external-link"
					size="sm"
					footer={
						<>
							<Button onClick={() => setAsking(false)}>Cancel</Button>
							<Button
								variant="primary"
								onClick={() => {
									window.open(href, "_blank", "noopener,noreferrer");
									setAsking(false);
								}}
							>
								Open
							</Button>
						</>
					}
				>
					<p className="mm-address">{href}</p>
					<p className="mm-p">
						Leads to <b className="mono">{host}</b>. It comes from a stored
						conversation: open it only if you trust it.
					</p>
				</Dialog>
			) : null}
		</>
	);
}

export function SafeText({
	text,
	marks = [],
	flat,
	links = true,
}: {
	text: string;
	marks?: readonly Mark[];
	/** For a passage: every line break with the space around it becomes this. */
	flat?: string;
	/** False where the text stands inside a link or a button. */
	links?: boolean;
}) {
	const secrets = [...text.matchAll(SECRET)].map((m) => ({
		start: m.index,
		end: m.index + m[0].length,
		label: m[1] as string,
	}));
	const urls = links ? addresses(text) : [];
	// cut the text where something begins or ends
	const cuts = [
		...new Set(
			[
				0,
				text.length,
				...secrets.flatMap((s) => [s.start, s.end]),
				...urls.flatMap((s) => [s.start, s.end]),
				...marks.flat(),
			].filter((n) => n >= 0 && n <= text.length),
		),
	].sort((a, b) => a - b);

	const sorted = [...marks].sort((a, b) => a[0] - b[0]);
	let nextMark = 0;
	const piece = (start: number, end: number): ReactNode => {
		let part = visible(text.slice(start, end));
		if (flat !== undefined)
			part = part.replace(/[^\S\n]*\n\s*/g, flat).replace(/\t/g, " ");
		while (nextMark < sorted.length && (sorted[nextMark]?.[1] ?? 0) <= start)
			nextMark++;
		const mark = sorted[nextMark];
		return mark && mark[0] <= start ? <mark key={start}>{part}</mark> : part;
	};

	const out: ReactNode[] = [];
	let secretAt = 0;
	let urlAt = 0;
	let link: { url: (typeof urls)[number]; inside: ReactNode[] } | null = null;
	for (let i = 0; i + 1 < cuts.length; i++) {
		const start = cuts[i] as number;
		const end = cuts[i + 1] as number;
		while ((secrets[secretAt]?.end ?? Number.POSITIVE_INFINITY) <= start)
			secretAt++;
		const secret = secrets[secretAt];
		if (secret && secret.start <= start) {
			if (secret.start === start)
				out.push(
					<span
						key={start}
						className="mm-secret"
						title="Removed on the computer before sending"
					>
						<Icon name="lock" size="xs" />
						{secret.label}
					</span>,
				);
			continue;
		}
		while ((urls[urlAt]?.end ?? Number.POSITIVE_INFINITY) <= start) urlAt++;
		const url = urls[urlAt];
		if (url && url.start <= start) {
			link ??= { url, inside: [] };
			link.inside.push(piece(start, end));
			if (end >= url.end) {
				out.push(
					<AddressLink key={url.start} href={url.href} host={url.host}>
						{link.inside}
					</AddressLink>,
				);
				link = null;
			}
			continue;
		}
		out.push(piece(start, end));
	}
	return <>{out}</>;
}
