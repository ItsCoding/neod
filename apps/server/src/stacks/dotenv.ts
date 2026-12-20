import { EnvKey, EnvValue } from "@neo/shared";
import { isWellFormedText } from "./envfile.js";

export interface DotenvResult {
	entries: { key: string; value: string }[];
	skipped: { line: number; reason: string }[];
}

const ESCAPES: Record<string, string> = {
	n: "\n",
	r: "\r",
	t: "\t",
	'"': '"',
	"\\": "\\",
	$: "$",
};

/** `$$` is Compose's escaped dollar outside single quotes; any other `$name` is kept as written (it cannot be resolved here). */
const dollars = (text: string): string => text.replaceAll("$$", "$");

/**
 * Reads a `.env` text the way Compose does for the cases that matter: `KEY=value`, an `export ` prefix, `#` comments
 * (a whole line, or after whitespace behind an unquoted value), single quotes (literal), double quotes (escapes
 * `\n \r \t \" \\ \$`, `$$` is `$`) and quoted values that run over several lines. Nothing is interpolated. A line that
 * cannot be read is skipped with its number and the reason; the rest still counts.
 */
export function parseDotenv(text: string): DotenvResult {
	const entries: DotenvResult["entries"] = [];
	const skipped: DotenvResult["skipped"] = [];
	const lines = text.replace(/^﻿/, "").split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const number = i + 1;
		const raw = lines[i] ?? "";
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		const match = /^(?:export\s+)?([^=\s]+)\s*=([\s\S]*)$/.exec(line);
		if (!match) {
			skipped.push({ line: number, reason: "not KEY=value" });
			continue;
		}
		const key = match[1] as string;
		if (!EnvKey.safeParse(key).success) {
			skipped.push({
				line: number,
				reason: `${key.slice(0, 40)} is not a valid variable name`,
			});
			continue;
		}
		let rest = (match[2] as string).replace(/^\s+/, "");
		let value: string;
		const quote = rest[0];
		if (quote === "'" || quote === '"') {
			// A quoted value may continue on the next lines until its closing quote.
			let body = rest.slice(1);
			let closed = -1;
			let j = i;
			for (;;) {
				closed = closingQuote(body, quote);
				if (closed !== -1 || j + 1 >= lines.length) break;
				j++;
				body += `\n${lines[j] ?? ""}`;
			}
			if (closed === -1) {
				skipped.push({ line: number, reason: "the quote is not closed" });
				continue;
			}
			const after = body.slice(closed + 1).trim();
			if (after !== "" && !after.startsWith("#")) {
				skipped.push({ line: number, reason: "text after the closing quote" });
				i = j;
				continue;
			}
			const inner = body.slice(0, closed);
			value = quote === "'" ? inner : undoEscapes(inner);
			i = j;
		} else {
			rest = rest.replace(/\s+#[\s\S]*$/, "").trim();
			value = dollars(rest);
		}
		const ok = EnvValue.safeParse(value);
		if (!ok.success || !isWellFormedText(value)) {
			skipped.push({
				line: number,
				reason: "the value is too long or not valid text",
			});
			continue;
		}
		entries.push({ key, value });
	}
	return { entries, skipped };
}

/** The index of the quote that closes a value opened with `quote` (a backslash escapes in double quotes only). */
function closingQuote(body: string, quote: string): number {
	for (let k = 0; k < body.length; k++) {
		if (quote === '"' && body[k] === "\\") {
			k++;
			continue;
		}
		if (body[k] === quote) return k;
	}
	return -1;
}

function undoEscapes(inner: string): string {
	let out = "";
	for (let k = 0; k < inner.length; k++) {
		const c = inner[k] as string;
		if (c === "\\" && k + 1 < inner.length) {
			const next = inner[k + 1] as string;
			const mapped = ESCAPES[next];
			if (mapped !== undefined) {
				out += mapped;
				k++;
				continue;
			}
		}
		// An unescaped `$$` is one dollar; the dollar of `\$` is already final.
		if (c === "$" && inner[k + 1] === "$") {
			out += "$";
			k++;
			continue;
		}
		out += c;
	}
	return out;
}
