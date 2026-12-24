// What a text shows of a secret file, whatever command or message brought it: the hunks of a diff, the lines a search found
// there, the block under a heading. The computer cuts it before sending and neod cuts again. Where it is not clear where such a
// part ends, more is cut.
//
// This file is copied as it is into the Claude Code mod; it imports memory-secrets only. One pass over the lines.

import { isSecretFile } from "./memory-secrets.js";

const MARK = "[secret removed: secret file]";

/** Terminal colours. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape that starts a colour code
const ANSI = /\u001b\[[0-9;]{0,20}[A-Za-z]/g;

/** What may stand before a diff's lines: indentation, the lines of `git log --graph`, line numbers. */
const DIFF_HEAD =
	/^((?:[|*\\/] ?){1,20}| {1,8}| {0,8}\d{1,6}[\t|] ?)?(diff|---|\*\*\*|rename|copy|Index:) (.*)$/;
const COMMIT = /^(?:[|*\\/] ?){0,20}commit [0-9a-f]{7,64}\b/;
const HUNK = /^(@{2,8} [-+0-9, ]{3,120} @{2,8})/;
/** Lines of a diff that name things but hold nothing of a file. */
const PLAIN =
	/^(?:index |new file mode|deleted file mode|old mode|new mode|similarity |dissimilarity |rename |copy |Binary files|GIT binary patch|--- |\+\+\+ )/;
/** Lines that may still be a diff's, after its counted hunks. */
const BODY = /^(?:[-+<>!\\ ]|\d{1,9}(?:,\d{1,9})?[acd]\d|\*\*\*)/;

/** The names a diff's header line gives, as the diff writes them. */
function namesIn(rest: string): string[] {
	const out = [rest.split("\t")[0] ?? ""];
	for (const word of rest.split(/\s+/))
		if (!word.startsWith("-")) out.push(word);
	return out;
}

const namesSecret = (rest: string) => namesIn(rest).some(isSecretFile);

/** Whether `path`, the start of a search's line, names a secret file; `rest` is what follows it. */
function secretPath(path: string, rest: string): boolean {
	const spaced = /\s/.test(path);
	const slashed = /[\\/]/.test(path);
	// prose ("see .env: …") has spaces and no folder
	if (spaced && (!slashed || /^\s/.test(rest) || /^\s/.test(path)))
		return false;
	if (!/[./\\]/.test(path) && /^\s/.test(rest)) return false;
	return isSecretFile(path);
}

/** How far into a line a file's name is looked for. */
const NAME_AREA = 600;
const DASHED = /-\d{1,9}-/g;

/** A line of `grep`, `rg`, `git grep`, `findstr` or `Select-String` from a secret file. */
function found(line: string): boolean {
	let text = line.startsWith("> ") ? line.slice(2) : line;
	const indented = /^\s/.test(text);
	text = text.trimStart();
	const area = text.slice(0, NAME_AREA);
	const drive = /^[A-Za-z]:[\\/]/.test(area) ? 2 : 0;
	const at = (path: string, rest: string) =>
		(!indented || /[\\/]/.test(path) || path.startsWith(".")) &&
		secretPath(path, rest);
	// `path:line`, and `rev:path:line`
	let start = 0;
	let colon = area.indexOf(":", drive);
	for (let n = 0; n < 3 && colon >= 0; n++) {
		const rest = text.slice(colon + 1, colon + 40);
		if (at(area.slice(start, colon), rest)) return true;
		if (start > 0 && at(area.slice(0, colon), rest)) return true;
		start = colon + 1;
		colon = area.indexOf(":", start);
	}
	// `path-line-` of the lines around a match
	DASHED.lastIndex = 0;
	for (let n = 0; n < 8; n++) {
		const dash = DASHED.exec(area);
		if (!dash) break;
		const path = area.slice(0, dash.index);
		if (/[./\\]/.test(path) && at(path, "")) return true;
	}
	return false;
}

/** A name on a line of its own, as a listing has it. */
const LISTED = /^[\w.@+~*?![\]/-]{0,200}$/;
const NUMBERED = /^\d{1,9}[:-]/;
/** A line that may be the heading of the next file of a search. */
const HEADING = /^[\w.@+~/\\-]{0,200}[./\\][\w.@+~/\\-]{0,200}$/;

export function withoutSecretOutputs(text: string): string {
	const lines = text.split("\n");
	const bare = lines.map((line) =>
		line.includes("\u001b") ? line.replace(ANSI, "") : line,
	);
	const out: string[] = [];
	let cutting = false;
	const keep = (i: number) => {
		out.push(lines[i] as string);
		cutting = false;
	};
	const drop = () => {
		if (!cutting) out.push(MARK);
		cutting = true;
	};

	/** Inside the diff of a secret file: what stands before its lines, and what its hunk still counts. */
	let diff: { prefix: string; old: number; new: number } | null = null;

	for (let i = 0; i < lines.length; i++) {
		const line = bare[i] as string;
		const head = DIFF_HEAD.exec(line);
		if (head) {
			const [, prefix = "", word, rest = ""] = head;
			const next = bare[i + 1] ?? "";
			const pair =
				(word === "---" && next.startsWith(`${prefix}+++ `)) ||
				(word === "***" && next.startsWith(`${prefix}--- `));
			const header =
				word === "diff" ||
				word === "rename" ||
				word === "copy" ||
				word === "Index:" ||
				pair;
			if (header) {
				const secret =
					namesSecret(rest) ||
					(pair && namesSecret(next.slice(prefix.length + 4)));
				if (secret) {
					diff = { prefix, old: 0, new: 0 };
					keep(i);
					if (pair) keep(++i);
					continue;
				}
				// a new file's part ends the one before; a rename or copy line may belong to it
				if (word !== "rename" && word !== "copy") diff = null;
			}
		}
		if (diff && COMMIT.test(line)) diff = null;
		if (diff) {
			const { prefix } = diff;
			const body = line.startsWith(prefix) ? line.slice(prefix.length) : line;
			const hunk = HUNK.exec(body);
			if (hunk) {
				const counts = [...(hunk[1] as string).matchAll(/[-+]\d+(?:,(\d+))?/g)];
				const combined = (hunk[1] as string).startsWith("@@@");
				diff.old = combined ? 0 : Number(counts[0]?.[1] ?? 1);
				diff.new = combined ? 0 : Number(counts[1]?.[1] ?? 1);
				// git puts a line of the file behind the second `@@`
				out.push(`${prefix}${hunk[1]}`);
				cutting = false;
				continue;
			}
			if (body === MARK) {
				diff.old = 0;
				diff.new = 0;
				drop();
				continue;
			}
			if (diff.old > 0 || diff.new > 0) {
				const sign = body[0] ?? " ";
				if (sign === " " || sign === "-") diff.old--;
				if (sign === " " || sign === "+") diff.new--;
				drop();
				continue;
			}
			if (body === "" || PLAIN.test(body)) keep(i);
			else if (BODY.test(body)) drop();
			else diff = null;
			if (diff) continue;
		}

		// `head` and `tail` of several files
		const several = /^==> (.{1,500}) <==$/.exec(line);
		if (several && isSecretFile(several[1] as string)) {
			keep(i);
			while (
				i + 1 < lines.length &&
				!/^==> .* <==$/.test(bare[i + 1] as string)
			)
				if (bare[++i] !== "") drop();
			continue;
		}

		// the heading of `rg --heading`, `git grep --heading` and `ack`
		if (
			HEADING.test(line) &&
			isSecretFile(line) &&
			(bare[i + 1] ?? "") !== ""
		) {
			const first = i === 0 || bare[i - 1] === "";
			if (first || NUMBERED.test(bare[i + 1] as string)) {
				// up to the next heading after an empty line, or the end
				let end = i + 1;
				let listing = true;
				while (
					end < lines.length &&
					!(bare[end - 1] === "" && HEADING.test(bare[end] as string))
				) {
					if (!LISTED.test(bare[end] as string)) listing = false;
					end++;
				}
				if (!listing) {
					keep(i);
					drop();
					if (bare[end - 1] === "") out.push("");
					cutting = false;
					i = end - 1;
					continue;
				}
			}
		}

		if (found(line)) drop();
		else keep(i);
	}
	return out.join("\n");
}
