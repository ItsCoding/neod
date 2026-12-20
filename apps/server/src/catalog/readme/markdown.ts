// What neo does with a README's text before the owner sees it: it finds the images (they are fetched by the server and shown in a
// gallery) and takes the markup out that the renderer would show as text (the renderer draws no HTML at all). The text stays
// untrusted: this makes it readable, it does not make it safe; the renderer and the allow-lists do that.

// The text is untrusted and may be written to be slow: a pattern that looks ahead to a closing mark that never comes (an
// unclosed `![`, `<video`, `[`) is quadratic when it is tried at every start. So: only the first `MAX_TEXT` characters are
// used, every pattern below has bounded parts (no `*` or lazy `[\s\S]*?` over the text), and the blocks that need a closing
// mark (comments, `<picture>`) are found with `indexOf`, which looks once.

/** How much of a README is used; the rest is cut (the README is read to 512 KB, the page does not need so much). */
export const MAX_TEXT = 128 * 1024;
export const clipText = (text: string): string =>
	text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;

/** An image the README names, as an absolute address. */
export interface FoundImage {
	url: string;
	alt: string;
}

/** The parts of a text that are code (fenced blocks, inline spans): left alone by everything below. */
const CODE =
	/(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(\n\2[^\n]*(?=\n|$)|$)|`[^`\n]{1,300}`/g;

/** Runs `fn` over the text between code parts and keeps the code as it is. */
function outsideCode(text: string, fn: (part: string) => string): string {
	let out = "";
	let last = 0;
	for (const m of text.matchAll(CODE)) {
		out += fn(text.slice(last, m.index));
		out += m[0];
		last = (m.index ?? 0) + m[0].length;
	}
	return out + fn(text.slice(last));
}

/** `url` made absolute against `base`; null for an address that is not http(s) or does not parse. */
export function resolveRef(ref: string, base: string): string | null {
	const text = ref.trim();
	if (!text || text.length > 2000) return null;
	try {
		const url = new URL(text, base);
		return url.protocol === "https:" || url.protocol === "http:"
			? url.href
			: null;
	} catch {
		return null;
	}
}

const MD_IMAGE =
	/!\[([^\][\n]{0,200})\]\(\s{0,20}(<[^<>\n]{0,500}>|[^)\s[<]{0,500})(?:\s{1,20}(?:"[^"\n]{0,300}"|'[^'\n]{0,300}'))?\s{0,20}\)/g;
const AUTOLINK = /^<(?:[A-Za-z][A-Za-z0-9+.-]*:|[^\s@>]+@[^\s@>]+\.[^\s@>]+>)/;
const HTML_IMG = /<img\b[^<>]{0,500}>/gi;
const attr = (tag: string, name: string): string | null => {
	const m = new RegExp(
		`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
		"i",
	).exec(tag);
	return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
};

/** The images of a README in the order they come, without those that repeat; relative ones are resolved against `base`. */
export function findImages(markdown: string, base: string): FoundImage[] {
	const ordered: FoundImage[] = [];
	const seen = new Set<string>();
	outsideCode(clipText(markdown), (part) => {
		const both = new RegExp(`${MD_IMAGE.source}|${HTML_IMG.source}`, "gi");
		for (const m of part.matchAll(both)) {
			let ref: string;
			let alt: string;
			if (m[0].startsWith("<")) {
				ref = attr(m[0], "src") ?? "";
				alt = attr(m[0], "alt") ?? "";
			} else {
				ref = (m[2] ?? "").replace(/^<|>$/g, "");
				alt = m[1] ?? "";
			}
			const url = resolveRef(ref, base);
			if (!url || seen.has(url)) continue;
			seen.add(url);
			ordered.push({ url, alt: alt.replace(/\s+/g, " ").trim().slice(0, 200) });
		}
		return part;
	});
	return ordered;
}

/**
 * The text the renderer gets: images and raw HTML taken out (the page draws neither), links and text kept. `<br>` and block tags
 * become line breaks, other tags vanish with their attributes but not their content. Code is left as it is.
 */
export function readableMarkdown(markdown: string): string {
	const cleaned = outsideCode(
		clipText(markdown).replace(/\r\n?/g, "\n").replace(/\0/g, ""),
		(part) =>
			removeBlocks(removeComments(part))
				.replace(MD_IMAGE, "")
				.replace(HTML_IMG, "")
				.replace(/<\s{0,20}br\s{0,20}\/?>/gi, "\n")
				.replace(
					/<\/\s{0,20}(p|div|h[1-6]|li|tr|details|summary|table|ul|ol|blockquote)\s{0,20}>/gi,
					"\n\n",
				)
				.replace(/<\/?[A-Za-z][^<>\n]{0,500}>/g, (tag) =>
					// `<https://example.org>` and `<me@example.org>` are links, not tags
					AUTOLINK.test(tag) ? tag : "",
				),
	);
	// what the removals left behind: empty links (`[](x)` of a badge) and runs of blank lines
	return (
		cleaned
			.replace(/\[\s{0,20}\]\([^)\n[]{0,500}\)/g, "")
			// trailing blanks of each line (a regex for them is quadratic on a long run of blanks)
			.split("\n")
			.map((line) => line.trimEnd())
			.join("\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim()
	);
}

/** `<!-- ... -->` taken out; a comment that is never closed loses only its opening mark. */
function removeComments(text: string): string {
	let out = "";
	let at = 0;
	for (;;) {
		const open = text.indexOf("<!--", at);
		if (open < 0) return out + text.slice(at);
		const close = text.indexOf("-->", open + 4);
		if (close < 0) return out + text.slice(at).split("<!--").join("");
		out += text.slice(at, open);
		at = close + 3;
	}
}

const BLOCKS =
	/<(picture|video|audio|svg|script|style|iframe|object|embed)\b/gi;

/** A `<picture>` or `<video>` holds nothing the page shows as text: from its opening to its closing tag, taken out. */
function removeBlocks(text: string): string {
	const lower = text.toLowerCase();
	// a tag name whose closing tag is not found after some place is not found after any later place either
	const missing = new Set<string>();
	let out = "";
	let at = 0;
	BLOCKS.lastIndex = 0;
	for (;;) {
		BLOCKS.lastIndex = at;
		const m = BLOCKS.exec(text);
		if (!m) return out + text.slice(at);
		const tag = (m[1] ?? "").toLowerCase();
		if (missing.has(tag)) {
			out += text.slice(at, m.index + m[0].length);
			at = m.index + m[0].length;
			continue;
		}
		let from = m.index + m[0].length;
		let end = -1;
		for (;;) {
			const close = lower.indexOf(`</${tag}`, from);
			if (close < 0) break;
			const rest = /^\s{0,20}>/.exec(
				lower.slice(close + tag.length + 2, close + tag.length + 24),
			);
			if (rest) {
				end = close + tag.length + 2 + rest[0].length;
				break;
			}
			from = close + 1;
		}
		if (end < 0) {
			missing.add(tag);
			out += text.slice(at, m.index + m[0].length);
			at = m.index + m[0].length;
			continue;
		}
		out += text.slice(at, m.index);
		at = end;
	}
}
