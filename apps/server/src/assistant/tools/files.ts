import { posix } from "node:path";
import { FILES, type FilesStatus, StackFilePath } from "@neo/shared";
import { z } from "zod";
import { confinedTo } from "../../files/confinement.js";
import { isEnvFileName } from "../../files/ops.js";
import { redact } from "../../jobs/redact.js";
import {
	type ToolCtx,
	ToolFailure,
	type ToolModule,
	type ToolRegistry,
	type ToolResult,
} from "../registry.js";
import { tabled, tableRow } from "../views/list.js";
import { assertNothingMasked, failureOf, maskAssignments } from "./docker.js";
import {
	checkWrite,
	FilesScope,
	isLiveData,
	isNotFound,
	neoCode,
	type ResolvedScope,
	resolveScope,
	ScopePath,
	toAbsolute,
	UNREAD_FILES,
} from "./files-scope.js";

// The Assistant's file tools for the folders of stacks and image projects (spec 3.8; docs/assistant-runbook.md, "Stack and
// image-project files"). Like the Docker tools they never reach a service or the file system: every call goes through the
// owner's session (`ctx.caller`), so the Files gate (a signed-in session, the transport rule), the helpers' confinement and
// the audit (actor `assistant`) are the ones of the Files tab. This module adds the scope rules of `files-scope.ts`.
//
// Rules this file keeps:
//  - A path is relative to the scope's folder and is checked by the input schema before anything is called.
//  - File text only ever travels in a result (the harness fences it as data), never in a `ToolFailure` message.
//  - The values of a `.env` file are never shown, a compose file and every other text go through the same scrubbing as the Docker
//    tools (a secret by name, a private key, a password in a URL).

const READ_BYTES_MAX = 256 * 1024;
const READ_LIMIT_DEFAULT = 2000;
const READ_LIMIT_MAX = 5000;
const LIST_DEPTH_DEFAULT = 2;
const STATUS_PATHS_SHOWN = 50;
const MASK = "[redacted]";
/** What a result may hold at most (a 256 KiB page with its numbers, and some). */
const RESULT_CHARS_MAX = 400_000;

// ---- helpers ----

/** Control characters (C0, DEL, C1) and the Unicode line and paragraph separators. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
/** A file name as a line of a result: it cannot start a line of its own. */
const plain = (name: string) => name.replace(CONTROL, "?");

function bytes(count: number): string {
	if (count < 1024) return `${count} B`;
	if (count < 1024 * 1024) return `${(count / 1024).toFixed(1)} KiB`;
	return `${(count / (1024 * 1024)).toFixed(1)} MiB`;
}

const when = (at: number) =>
	new Date(at).toISOString().slice(0, 16).replace("T", " ");

const plural = (count: number, one: string, many = `${one}s`) =>
	`${count} ${count === 1 ? one : many}`;

const joinPath = (base: string, rest: string) =>
	base === "" ? rest : rest === "" ? base : `${base}/${rest}`;

const where = (path: string) => (path === "" ? "/" : path);

/** The helper's rule (`skipEnv` of a search), so what is not searched and what is hidden are the same names. */
const isEnvFile = (path: string) => isEnvFileName(posix.basename(path));

/**
 * I-5: what is hidden of an env file goes by its name, so the write tools never give one another name, never answer questions
 * about its text (an edit says "not found" or how often a text occurs) and never replace it: the owner changes it in the Files tab.
 */
function refuseEnv(paths: string[]): void {
	const found = paths.find(isEnvFile);
	if (found !== undefined) {
		throw new ToolFailure(
			`${plain(posix.basename(found))} is an env file: the file tools do not change it, rename it or answer questions about its text; the owner edits it in the Files tab`,
		);
	}
}
/** What to do instead of writing a file whose text held `[redacted]`. */
const OTHER_PARTS =
	"Change the other parts of the file with files_edit, or ask the owner to make this change.";
/** The same for a file that is new: there is nothing in it to edit. */
const ANOTHER_WAY =
	"If the file is meant to hold it, write the word another way.";
const isComposeFile = (path: string) =>
	/^(?:docker-)?compose(?:\.[\w.-]+)?\.ya?ml$/.test(posix.basename(path));

/** A line of an env file that starts with a key: `KEY=value`, `export KEY=value` or `KEY: value` (Compose's dotenv takes all). */
const ENV_ASSIGNMENT =
	/^([ \t]*(?:export[ \t]+)?[A-Za-z_][\w.-]*[ \t]*(?:=|:)[ \t]*)(.*)$/;

/** The quote a value opens and does not close on its line (it goes on over the next lines), or null. */
function openQuote(value: string): '"' | "'" | null {
	const quote = value[0];
	if (quote !== '"' && quote !== "'") return null;
	return closes(value.slice(1), quote) ? null : quote;
}

/** True when `rest` holds the closing `quote` (a `\"` does not close a double-quoted value). */
function closes(rest: string, quote: '"' | "'"): boolean {
	for (let i = 0; i < rest.length; i++) {
		if (quote === '"' && rest[i] === "\\") i++;
		else if (rest[i] === quote) return true;
	}
	return false;
}

/**
 * An env file as the model may see it (final review M-1): keys only. Blank lines and comments stay; a line that starts with a key
 * keeps the key; every value is hidden, and so is every other line: the continuation lines of a quoted value over several lines
 * (even one that looks like a comment) and anything the parser here does not understand.
 */
function maskEnv(text: string): string {
	let open: '"' | "'" | null = null;
	return text
		.split("\n")
		.map((line) => {
			if (open !== null) {
				if (closes(line, open)) open = null;
				return MASK;
			}
			const trimmed = line.trim();
			if (trimmed === "" || trimmed.startsWith("#")) return line;
			const match = ENV_ASSIGNMENT.exec(line);
			if (match === null) return MASK;
			const key = match[1] ?? "";
			const value = (match[2] ?? "").replace(/\r$/, "");
			if (value.trim() === "") return line;
			open = openQuote(value.trimStart());
			return `${key}${MASK}`;
		})
		.join("\n");
}

/** The text of a file as the model may read it: no env values, no secret by name in a compose file, no key material. */
function hideSecrets(path: string, text: string): string {
	if (isEnvFile(path)) return maskEnv(text);
	return isComposeFile(path) ? maskAssignments(text) : text;
}

const scrub = (text: string) => {
	const out = redact(text);
	return out.length > RESULT_CHARS_MAX
		? `${out.slice(0, RESULT_CHARS_MAX)}\n... (cut: the result was too long)`
		: out;
};

/**
 * The file before and after a change, for its view, with the masking `files_read` has for a file of that name. The view
 * masks both as one (`views/mask.ts`), so that it holds nothing a read of either hides.
 */
export const changeFacts = (path: string, before: string, after: string) => ({
	change: {
		path,
		before,
		after,
		hide: (text: string) => hideSecrets(path, text),
	},
});

/**
 * Runs the router calls of a tool. A refusal of a router (a missing file, a folder where a file was expected, the helper's
 * message) becomes a `ToolFailure` that says where it happened; a login that is too old goes up unchanged (the run waits for the
 * re-auth dialog), and so does everything that is not an expected refusal (the harness says "The tool failed." and logs it).
 */
async function inScope<T>(
	scope: ResolvedScope,
	what: string,
	body: () => Promise<T>,
): Promise<T> {
	try {
		// A scope the login user's helper would serve without confining its links (a directory stack outside the Stacks place):
		// every call of the body names the folder, and the helper stays inside it (files/confinement.ts).
		return await (scope.confineTo === null
			? body()
			: confinedTo(scope.confineTo, body));
	} catch (error) {
		if (error instanceof ToolFailure) throw error;
		const mapped = failureOf(error, scrub);
		if (mapped instanceof ToolFailure)
			throw new ToolFailure(`${what}: ${mapped.message}`);
		throw mapped;
	}
}

/** The sentence of a call that loaded an offloaded app back, until the tool's answer takes it. */
const loadedBack = new WeakMap<ToolCtx, string>();

/** The scope of a call; a stack or project that is not there is a short failure, other errors are `failureOf`'s. */
async function scopeOf(
	ctx: ToolCtx,
	scope: FilesScope,
): Promise<ResolvedScope> {
	try {
		const resolved = await resolveScope(ctx.caller, scope);
		if (resolved.loadedBack) loadedBack.set(ctx, resolved.loadedBack);
		return resolved;
	} catch (error) {
		if (error instanceof ToolFailure) throw error;
		throw failureOf(error, scrub);
	}
}

const text = (lines: string[]): ToolResult => ({
	text: scrub(lines.join("\n")),
});

// ---- reading a file ----

/** Lines of a text, a final line break not starting another one. */
function linesOf(content: string): string[] {
	const lines = content.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/** The numbered lines from `offset` on: at most `limit` of them and `READ_BYTES_MAX` bytes of text. */
function page(
	lines: string[],
	offset: number,
	limit: number,
): { shown: string[]; last: number; cutLine: boolean } {
	const shown: string[] = [];
	let used = 0;
	let cutLine = false;
	let last = offset - 1;
	for (let n = offset; n <= lines.length && n < offset + limit; n++) {
		let line = lines[n - 1] as string;
		const size = Buffer.byteLength(line) + 1;
		if (used + size > READ_BYTES_MAX) {
			if (shown.length > 0) break;
			// A first line that alone is more than a page.
			line = Buffer.from(line).subarray(0, READ_BYTES_MAX).toString("utf8");
			cutLine = true;
		}
		used += size;
		shown.push(`${n}\t${line}`);
		last = n;
	}
	return { shown, last, cutLine };
}

const KIND_TEXT = {
	binary: "a binary file",
	encoding: "a text file that is not UTF-8",
	toolarge: "larger than 2 MiB",
} as const;

// ---- the status of a scope ----

function statusText(
	scope: ResolvedScope,
	kind: "stack" | "image",
	status: FilesStatus,
): string[] {
	const since =
		kind === "image"
			? `build #${status.deployedRev}`
			: `r${status.deployedRev} was deployed`;
	const head = `${scope.label}:`;
	switch (status.state) {
		case "none":
			return [
				kind === "image"
					? `${head} no build yet, so there is nothing to compare the files with.${status.note ? ` ${status.note}` : ""}`
					: `${head} nothing to compare the files with: the stack has no saved files for its deployed revision.${status.note ? ` ${status.note}` : ""}`,
			];
		case "unavailable":
			return [
				`${head} the files could not be compared${status.note ? `: ${status.note}` : "."}`,
			];
		case "clean":
			return [`${head} No files changed since ${since}.`];
		default: {
			const shown = status.paths.slice(0, STATUS_PATHS_SHOWN).map(plain);
			const more = status.changed - shown.length;
			return [
				`${head} ${plural(status.changed, "file")} changed since ${since}:`,
				...shown.map((path) => `- ${path}`),
				...(more > 0 ? [`... and ${more} more`] : []),
			];
		}
	}
}

/** The search folder's skip list from the scope's live data, relative to it; "all" when the folder is live data itself. */
function skipFor(scope: ResolvedScope, base: string): string[] | "all" {
	const skip = new Set<string>();
	for (const live of scope.liveData) {
		const l = live === "." ? "" : live;
		if (base === l || (l === "" ? true : base.startsWith(`${l}/`)))
			return "all";
		if (base === "" || l.startsWith(`${base}/`)) {
			skip.add(base === "" ? l : l.slice(base.length + 1));
		}
	}
	return [...skip].sort();
}

// ---- the module ----

export const filesTools: ToolModule = (base: ToolRegistry) => {
	// A call on the scope of an app that was offloaded loads it back first; its answer then starts with the sentence that says so.
	const registry: ToolRegistry = {
		registerTool: (def) =>
			base.registerTool({
				...def,
				execute: async (input, ctx) => {
					const result = await def.execute(input, ctx);
					const note = loadedBack.get(ctx);
					if (note === undefined) return result;
					loadedBack.delete(ctx);
					return { ...result, text: `${note}\n${result.text}` };
				},
			}),
	};
	registry.registerTool({
		name: "files_list",
		shows: "list",
		description:
			"List the files and folders of a stack or an image project, as a tree: a stack is `{ stack: <name> }`, an image project `{ imageProject: <name> }`. `path` is a folder inside it (empty: the top folder), `depth` 1 to 4 levels (default 2); at most 500 entries, the upper levels first. Paths in every file tool are relative to that folder. Folders a running service has bind-mounted are marked [live data]: they are not changed by the file tools unless a call sets `liveData: true`.",
		risk: "read",
		input: z.object({
			scope: FilesScope,
			path: ScopePath.default(""),
			depth: z
				.number()
				.int()
				.min(1)
				.max(FILES.TREE_MAX_DEPTH)
				.default(LIST_DEPTH_DEFAULT),
		}),
		execute: (input, ctx) =>
			tabled(async (hand) => {
				const scope = await scopeOf(ctx, input.scope);
				return inScope(
					scope,
					`${scope.label}, ${where(input.path)}`,
					async () => {
						const tree = await ctx.caller.files.tree({
							path: toAbsolute(scope, input.path),
							maxDepth: input.depth,
							maxEntries: FILES.TREE_MAX_ENTRIES,
						});
						const sorted = [...tree.entries].sort((a, b) => {
							const x = a.path.split("/");
							const y = b.path.split("/");
							for (let i = 0; i < Math.min(x.length, y.length); i++) {
								if (x[i] !== y[i])
									return (x[i] as string) < (y[i] as string) ? -1 : 1;
							}
							return x.length - y.length;
						});
						const rows = sorted.map((entry) => {
							const parts = entry.path.split("/");
							const name = plain(parts[parts.length - 1] as string);
							const indent = "  ".repeat(parts.length - 1);
							const live = isLiveData(scope, joinPath(input.path, entry.path))
								? "live data"
								: "";
							const label =
								entry.type === "dir"
									? `${name}/`
									: entry.type === "symlink"
										? `${name} (link)`
										: entry.type === "other"
											? `${name} (special file)`
											: name;
							const size = entry.type === "file" ? bytes(entry.size) : "";
							return tableRow(
								`${indent}${label}${size && `  ${size}`}${live && ` [${live}]`}`,
								`${indent}${label}`,
								size,
								live,
							);
						});
						const lines = hand(rows);
						const head = `${scope.label}: ${where(input.path)} (${plural(tree.entries.length, "entry", "entries")}, ${input.depth} ${input.depth === 1 ? "level" : "levels"})`;
						return text([
							head,
							...(scope.unread
								? [`${UNREAD_FILES}: every entry is marked [live data].`]
								: []),
							...(lines.length > 0 ? lines : ["The folder is empty."]),
							...(tree.truncated
								? [
										`The list stops at ${FILES.TREE_MAX_ENTRIES} entries. List a subfolder or use a smaller depth to see the rest.`,
									]
								: []),
						]);
					},
				);
			}),
	});

	registry.registerTool({
		name: "files_read",
		shows: "read",
		description:
			"Read a text file of a stack or an image project (`scope` as in files_list). Returns the lines from `offset` (default 1) on, at most `limit` (default 2000, up to 5000) and 256 KiB of text per call, each with its line number (the numbers are not part of the file), and says where to continue. A binary file, a file that is not UTF-8 and one over 2 MiB give only their size and date. Values in .env files are hidden, and so are secrets by name in a compose file. A file that is a link is not read: name the file it points to.",
		risk: "read",
		input: z.object({
			scope: FilesScope,
			path: StackFilePath,
			offset: z.number().int().min(1).default(1),
			limit: z
				.number()
				.int()
				.min(1)
				.max(READ_LIMIT_MAX)
				.default(READ_LIMIT_DEFAULT),
		}),
		execute: async (input, ctx) => {
			const scope = await scopeOf(ctx, input.scope);
			return inScope(scope, `${scope.label}, ${input.path}`, async () => {
				const absolute = toAbsolute(scope, input.path);
				const head = `${scope.label}: ${input.path}`;
				// M-12: what is hidden goes by the name asked for, so a link to an env file would show its values. A link is not read
				// (the model reads what it points to, by its own name); a stat that fails ends the call, it is not skipped.
				// N-2: the link is looked for before anything is read, and the read itself does not follow a link in the last part of
				// the path (`noFollow`, one call that opens the file), so a link swapped in between the two is refused as well.
				const entry = await ctx.caller.files.stat({ path: absolute });
				if (entry.type === "symlink" || entry.link !== null) {
					throw new ToolFailure(
						`${plain(input.path)} is a link; read the file it points to instead`,
					);
				}
				const file = await ctx.caller.files.read({
					path: absolute,
					noFollow: true,
				});
				if (file.kind !== "text") {
					return text([
						`${head} is ${KIND_TEXT[file.kind]} (${bytes(file.size)}, modified ${when(entry.mtime)}). Its content is not shown.`,
					]);
				}
				const lines = linesOf(hideSecrets(input.path, file.content));
				if (lines.length === 0) return text([`${head} is empty.`]);
				if (input.offset > lines.length) {
					return text([
						`${head} has ${plural(lines.length, "line")}; offset ${input.offset} is past the end.`,
					]);
				}
				const { shown, last, cutLine } = page(lines, input.offset, input.limit);
				const range =
					input.offset === 1 && last === lines.length
						? `${plural(lines.length, "line")}`
						: `lines ${input.offset}-${last} of ${lines.length}`;
				return text([
					`${head} (${range})`,
					...shown,
					...(cutLine
						? [
								`Line ${input.offset} was cut at 256 KiB.${last < lines.length ? ` Continue with offset ${last + 1}.` : ""}`,
							]
						: last < lines.length
							? [`Continue with offset ${last + 1}.`]
							: []),
				]);
			});
		},
	});

	registry.registerTool({
		name: "files_grep",
		shows: "find",
		description:
			"Search the text files of a stack or an image project (`scope` as in files_list), in `path` (default: the top folder). `pattern` is a regular expression (JavaScript, at most 200 characters) or, with `literal: true`, a plain text (at most 1000). `glob` limits the files: `*`, `**`, `?` and `{a,b}`; one without a `/` is about the file name at any depth, one with a `/` about the path below `path`. At most 200 hits, each with the line before and after. Files over 2 MiB, binary files, links and live-data folders are skipped; .env files are not searched at all (their values are never shown).",
		risk: "read",
		input: z
			.object({
				scope: FilesScope,
				pattern: z.string().min(1).max(FILES.GREP_MAX_LITERAL),
				literal: z.boolean().default(false),
				glob: z.string().min(1).max(FILES.GREP_MAX_GLOB).optional(),
				path: ScopePath.default(""),
			})
			.refine(
				(input) =>
					input.literal || input.pattern.length <= FILES.GREP_MAX_PATTERN,
				{
					message: `a regular expression has at most ${FILES.GREP_MAX_PATTERN} characters`,
					path: ["pattern"],
				},
			),
		execute: async (input, ctx) => {
			const scope = await scopeOf(ctx, input.scope);
			const base = input.path;
			const skip = skipFor(scope, base);
			if (skip === "all") {
				return text([
					scope.unread
						? `${scope.label}: ${UNREAD_FILES}, and ${where(base)} is not searched. compose.yaml can be read with files_read.`
						: `${scope.label}: ${where(base)} is live data of a running service, so it is not searched.`,
				]);
			}
			return inScope(scope, `${scope.label}, ${where(base)}`, async () => {
				const found = await ctx.caller.files.grep({
					path: toAbsolute(scope, base),
					pattern: input.pattern,
					literal: input.literal,
					glob: input.glob ?? null,
					skip,
					// I-4: not searched at all; even a count of hits would tell a value one character at a time
					skipEnv: true,
					maxMatches: FILES.GREP_MAX_MATCHES,
				});
				// the helper leaves env files out; whatever comes back from one anyway is dropped, not counted
				const matches = found.matches.filter((m) => !isEnvFile(m.path));
				const out: string[] = [];
				for (const m of matches) {
					const path = plain(joinPath(base, m.path));
					// the same masking as files_read gives the file (a secret by name in a compose file), line by line
					const hide = (line: string) => hideSecrets(m.path, line);
					if (m.before !== null)
						out.push(`${path}-${m.line - 1}- ${hide(m.before)}`);
					out.push(`${path}:${m.line}: ${hide(m.text)}`);
					if (m.after !== null)
						out.push(`${path}-${m.line + 1}- ${hide(m.after)}`);
					out.push("--");
				}
				if (out.length > 0) out.pop();
				const notes: string[] = [];
				if (found.truncated)
					notes.push(
						"The result is cut (200 hits, the time limit or a very large folder): narrow the search with a glob or a subfolder.",
					);
				notes.push(".env files are not searched.");
				if (found.skippedLarge > 0 || found.skippedBinary > 0)
					notes.push(
						`Not searched: ${plural(found.skippedLarge, "file")} over 2 MiB, ${found.skippedBinary} binary.`,
					);
				if (skip.length > 0)
					notes.push(
						`Not searched (live data of a running service): ${skip.map(plain).join(", ")}.`,
					);
				return text([
					`${scope.label}: search for ${input.literal ? "the text" : "the pattern"} in ${where(base)} (${plural(matches.length, "hit")})`,
					...(out.length > 0 ? out : ["No matches."]),
					...notes,
				]);
			});
		},
	});

	registry.registerTool({
		name: "files_status",
		shows: "list",
		description:
			"Say which files of a stack or an image project changed since the deployed revision (a stack) or since its last build (an image project). A directory stack and a git stack have no saved files to compare with.",
		risk: "read",
		input: z.object({ scope: FilesScope }),
		execute: async (input, ctx) => {
			const scope = await scopeOf(ctx, input.scope);
			return inScope(scope, scope.label, async () => {
				if ("imageProject" in input.scope) {
					const status = await ctx.caller.imageProjects.filesStatus({
						name: input.scope.imageProject,
					});
					return text(statusText(scope, "image", status));
				}
				if (scope.kind === "stack-git") {
					return text([
						`${scope.label}: its files come from the repository, so there are no local changes to compare; they are replaced on each deploy.`,
					]);
				}
				if (scope.kind === "stack-directory") {
					return text([
						`${scope.label}: the files are not versioned (a directory stack has no saved files per deploy).`,
					]);
				}
				const status = await ctx.caller.stacks.filesStatus({
					name: input.scope.stack,
				});
				return text(statusText(scope, "stack", status));
			});
		},
	});

	// ---- writing ----
	//
	// Every write checks the scope rules (`checkWrite`) before its first router call. The class of a call is a function of its
	// input (owner decision 6): the tools are `safe` (they ask in Ask and run in Normal and Auto, like the Assistant's stack
	// edit), `files_delete` is always asked, and a call that touches live data (`liveData: true`), or an extract that may
	// replace files, is `always` too. A risk function that cannot judge its input answers `always`.

	const LiveDataFlag = z
		.boolean()
		.default(false)
		.describe(
			"Only to change live data: a path a running service has bind-mounted (marked [live data] in files_list). Such a call always asks the owner. Without it the call is refused.",
		);

	const riskOf =
		<I>(always: (input: I) => boolean) =>
		(input: I): "safe" | "always" => {
			try {
				return always(input) ? "always" : "safe";
			} catch {
				return "always";
			}
		};
	const liveRisk = riskOf<{ liveData: boolean }>(
		(input) => input.liveData === true,
	);

	const ByteText = (what: string) =>
		z
			.string()
			.refine((value) => Buffer.byteLength(value) <= FILES.MAX_EDIT_BYTES, {
				message: `${what} is larger than 2 MiB`,
			});

	/**
	 * Reads a file that is editable text; anything else is said (a binary file, a file that is not UTF-8, one over 2 MiB). A
	 * link is not followed: what a file is, and what its view hides, goes by the name it is changed under, as `files_read`
	 * has it. The read itself does not follow one either (`noFollow`), so a link put there in between is refused too.
	 */
	async function readText(
		ctx: ToolCtx,
		scope: ResolvedScope,
		path: string,
	): Promise<{ content: string; token: string }> {
		const absolute = toAbsolute(scope, path);
		const entry = await ctx.caller.files.stat({ path: absolute });
		if (entry.type === "symlink" || entry.link !== null) {
			throw new ToolFailure(
				`${plain(path)} is a link; change the file it points to instead`,
			);
		}
		const file = await ctx.caller.files.read({
			path: absolute,
			noFollow: true,
		});
		if (file.kind !== "text") {
			throw new ToolFailure(
				`${plain(path)} is ${KIND_TEXT[file.kind]}; only UTF-8 text files up to 2 MiB are changed here`,
			);
		}
		return { content: file.content, token: file.token };
	}

	const changed = (conflict: boolean) => {
		if (conflict)
			throw new ToolFailure(
				"the file changed since it was read; read it again",
			);
	};

	registry.registerTool({
		name: "files_write",
		shows: "change",
		description:
			"Create a text file or replace the whole text of one in a stack or an image project (`scope` as in files_list); the folder it goes in must exist (files_mkdir makes it). At most 2 MiB of UTF-8 text. To change a few lines use files_edit instead. compose.yaml and .env at the top of a stack belong to the stack_update and env tools and are refused; env files (.env, .env.*, *.env) anywhere are never changed or renamed by the file tools (the owner edits them in the Files tab); the files of a git stack are read-only; live data needs `liveData: true`.",
		risk: liveRisk,
		input: z.object({
			scope: FilesScope,
			path: StackFilePath,
			content: ByteText("content"),
			liveData: LiveDataFlag,
		}),
		execute: async (input, ctx) => {
			const scope = await scopeOf(ctx, input.scope);
			checkWrite(scope, [input.path], { liveData: input.liveData });
			refuseEnv([input.path]);
			return inScope(scope, `${scope.label}, ${input.path}`, async () => {
				const absolute = toAbsolute(scope, input.path);
				let token: string | null = null;
				let before = "";
				try {
					({ token, content: before } = await readText(ctx, scope, input.path));
				} catch (error) {
					if (!isNotFound(error)) throw error;
				}
				assertNothingMasked(
					before,
					input.content,
					token === null ? ANOTHER_WAY : OTHER_PARTS,
				);
				const size = bytes(Buffer.byteLength(input.content));
				if (token !== null) {
					const saved = await ctx.caller.files.save({
						path: absolute,
						content: input.content,
						token,
						force: false,
					});
					changed(saved.status === "conflict");
					return {
						...text([`${scope.label}: replaced ${input.path} (${size}).`]),
						facts: changeFacts(input.path, before, input.content),
					};
				}
				const parent = posix.dirname(input.path);
				if (parent !== ".") {
					try {
						const entry = await ctx.caller.files.stat({
							path: toAbsolute(scope, parent),
						});
						if (entry.type !== "dir")
							throw new ToolFailure(`${plain(parent)} is not a folder`);
					} catch (error) {
						if (isNotFound(error))
							throw new ToolFailure(
								`The folder ${plain(parent)} does not exist; create it with files_mkdir first`,
							);
						throw error;
					}
				}
				await ctx.caller.files.create({ path: absolute, kind: "file" });
				// The file was made empty a moment ago: its text is replaced whatever its token is.
				await ctx.caller.files.save({
					path: absolute,
					content: input.content,
					token: "",
					force: true,
				});
				return {
					...text([`${scope.label}: created ${input.path} (${size}).`]),
					facts: changeFacts(input.path, "", input.content),
				};
			});
		},
	});

	registry.registerTool({
		name: "files_edit",
		shows: "change",
		description:
			"Replace an exact text in a text file of a stack or an image project (`scope` as in files_list). `oldString` must occur exactly once in the file, unless `replaceAll` is true. Read the file first (files_read) and copy `oldString` from it without the line numbers, with enough surrounding text to be unique. The same scope rules as files_write apply.",
		risk: liveRisk,
		input: z.object({
			scope: FilesScope,
			path: StackFilePath,
			oldString: z.string().min(1).max(FILES.MAX_EDIT_BYTES),
			newString: ByteText("newString"),
			replaceAll: z.boolean().default(false),
			liveData: LiveDataFlag,
		}),
		execute: async (input, ctx) => {
			if (input.oldString === input.newString)
				throw new ToolFailure("oldString and newString are the same");
			const scope = await scopeOf(ctx, input.scope);
			checkWrite(scope, [input.path], { liveData: input.liveData });
			refuseEnv([input.path]);
			return inScope(scope, `${scope.label}, ${input.path}`, async () => {
				const { content, token } = await readText(ctx, scope, input.path);
				const parts = content.split(input.oldString);
				const count = parts.length - 1;
				if (count === 0)
					throw new ToolFailure(
						input.oldString.includes(MASK)
							? `oldString was not found: ${MASK} stands for a value you are not shown; choose a part without it`
							: "oldString was not found",
					);
				if (count > 1 && !input.replaceAll)
					throw new ToolFailure(
						`oldString occurs ${count} times; add context or set replaceAll`,
					);
				const updated = input.replaceAll
					? parts.join(input.newString)
					: `${parts[0]}${input.newString}${parts.slice(1).join(input.oldString)}`;
				assertNothingMasked(content, updated, OTHER_PARTS);
				if (Buffer.byteLength(updated) > FILES.MAX_EDIT_BYTES)
					throw new ToolFailure(
						"The edit would make the file larger than 2 MiB",
					);
				const saved = await ctx.caller.files.save({
					path: toAbsolute(scope, input.path),
					content: updated,
					token,
					force: false,
				});
				changed(saved.status === "conflict");
				return {
					...text([
						`${scope.label}: ${plural(count, "replacement")} in ${input.path}.`,
					]),
					facts: changeFacts(input.path, content, updated),
				};
			});
		},
	});

	registry.registerTool({
		name: "files_mkdir",
		shows: "pairs",
		description:
			"Make a folder in a stack or an image project (`scope` as in files_list), with the folders on the way that do not exist yet. The same scope rules as files_write apply.",
		risk: liveRisk,
		input: z.object({
			scope: FilesScope,
			path: StackFilePath,
			liveData: LiveDataFlag,
		}),
		execute: async (input, ctx) => {
			const scope = await scopeOf(ctx, input.scope);
			checkWrite(scope, [input.path], { liveData: input.liveData });
			return inScope(scope, `${scope.label}, ${input.path}`, async () => {
				const parts = input.path.split("/");
				let made = 0;
				for (let i = 0; i < parts.length; i++) {
					const prefix = parts.slice(0, i + 1).join("/");
					const last = i === parts.length - 1;
					try {
						await ctx.caller.files.create({
							path: toAbsolute(scope, prefix),
							kind: "dir",
						});
						made += 1;
					} catch (error) {
						if (neoCode(error) !== "CONFLICT") throw error;
						if (last) {
							const entry = await ctx.caller.files.stat({
								path: toAbsolute(scope, prefix),
							});
							if (entry.type !== "dir")
								throw new ToolFailure(`${plain(prefix)} exists and is a file`);
							return text([`${scope.label}: ${input.path} already exists.`]);
						}
					}
				}
				return text([
					`${scope.label}: made the folder ${input.path}${made > 1 ? ` (and ${made - 1} above it)` : ""}.`,
				]);
			});
		},
	});

	registry.registerTool({
		name: "files_move",
		shows: "pairs",
		description:
			"Move or rename a file or folder inside one stack or image project (`scope` as in files_list). Nothing is replaced: the target must not exist, and its folder must. The same scope rules as files_write apply to both ends; an env file (.env, .env.*, *.env) is neither moved nor the target of a move.",
		risk: liveRisk,
		input: z.object({
			scope: FilesScope,
			from: StackFilePath,
			to: StackFilePath,
			liveData: LiveDataFlag,
		}),
		execute: async (input, ctx) => {
			const scope = await scopeOf(ctx, input.scope);
			checkWrite(scope, [input.from, input.to], { liveData: input.liveData });
			refuseEnv([input.from, input.to]);
			return inScope(
				scope,
				`${scope.label}, ${input.from} -> ${input.to}`,
				async () => {
					await ctx.caller.files.rename({
						from: toAbsolute(scope, input.from),
						to: toAbsolute(scope, input.to),
					});
					return text([`${scope.label}: moved ${input.from} to ${input.to}.`]);
				},
			);
		},
	});

	registry.registerTool({
		name: "files_delete",
		shows: "pairs",
		description:
			"Delete files or folders (1 to 50 paths) of a stack or an image project (`scope` as in files_list). A folder that is not empty needs `recursive: true`. The paths are deleted in order and it stops at the first failure. The owner always has to approve this, and sees the paths. The same scope rules as files_write apply.",
		risk: "always",
		input: z.object({
			scope: FilesScope,
			paths: z
				.array(StackFilePath)
				.min(1)
				.max(50)
				.refine((paths) => new Set(paths).size === paths.length, {
					message: "a path is listed twice",
				}),
			recursive: z.boolean().default(false),
			liveData: LiveDataFlag,
		}),
		execute: async (input, ctx) => {
			const scope = await scopeOf(ctx, input.scope);
			checkWrite(scope, input.paths, { liveData: input.liveData });
			const deleted: string[] = [];
			for (const path of input.paths) {
				try {
					await inScope(scope, `${scope.label}, ${path}`, () =>
						ctx.caller.files.remove({
							path: toAbsolute(scope, path),
							recursive: input.recursive,
						}),
					);
				} catch (error) {
					if (error instanceof ToolFailure) {
						const rest = input.paths.slice(deleted.length + 1);
						throw new ToolFailure(
							`${deleted.length > 0 ? `Deleted: ${deleted.map(plain).join(", ")}. ` : "Nothing was deleted. "}${error.message}${rest.length > 0 ? ` Not deleted: ${rest.map(plain).join(", ")}.` : ""}`,
						);
					}
					throw error;
				}
				deleted.push(path);
			}
			return text([
				`${scope.label}: deleted ${plural(deleted.length, "item")}: ${deleted.map(plain).join(", ")}.`,
			]);
		},
	});

	registry.registerTool({
		name: "files_extract",
		shows: "pairs",
		description:
			"Unpack a .zip file that is in a stack or an image project (`scope` as in files_list). `target: folder` extracts into a new folder named like the zip, next to it; `here` into the folder the zip is in (never the top folder of a stack). `onConflict`: `ask` (default) writes nothing and lists the names that already exist; `skip` keeps the existing files; `replace` overwrites them and always needs the owner's approval. `removeZip` deletes the zip afterwards. Links and special files in the zip are left out. The same scope rules as files_write apply.",
		risk: riskOf<{ liveData: boolean; onConflict: string }>(
			(input) => input.liveData === true || input.onConflict === "replace",
		),
		input: z.object({
			scope: FilesScope,
			path: StackFilePath.refine((path) => /\.zip$/i.test(path), {
				message: "must be a .zip file",
			}),
			target: z.enum(["folder", "here"]),
			onConflict: z.enum(["ask", "skip", "replace"]).default("ask"),
			removeZip: z.boolean().default(false),
			liveData: LiveDataFlag,
		}),
		execute: async (input, ctx) => {
			const scope = await scopeOf(ctx, input.scope);
			const folder = posix.dirname(input.path);
			const into =
				input.target === "here"
					? folder === "."
						? ""
						: folder
					: joinPath(
							folder === "." ? "" : folder,
							posix.basename(input.path).slice(0, -4),
						);
			// What is written is everything below `into`; the zip itself is changed only when it is removed.
			checkWrite(scope, [into, ...(input.removeZip ? [input.path] : [])], {
				liveData: input.liveData,
			});
			return inScope(scope, `${scope.label}, ${input.path}`, async () => {
				const result = await ctx.caller.files.extract({
					path: toAbsolute(scope, input.path),
					target: input.target,
					onConflict: input.onConflict,
					removeZip: input.removeZip,
				});
				if (result.status === "conflicts") {
					const shown = result.conflicts.slice(0, 50).map(plain);
					return text([
						`${scope.label}: ${plural(result.total, "name")} in ${input.path} already exist. Nothing was written.`,
						...shown.map((name) => `- ${name}`),
						...(result.total > shown.length
							? [`... and ${result.total - shown.length} more`]
							: []),
						"Call again with onConflict `skip` to keep the existing files, or `replace` to overwrite them (the owner is asked).",
					]);
				}
				const root = stripTrailingSlash(scope.root);
				const dir =
					result.dir === root
						? "the top folder"
						: result.dir.startsWith(`${root}/`)
							? result.dir.slice(root.length + 1)
							: "the scope's folder";
				const notes = [
					...(result.replaced > 0 ? [`${result.replaced} replaced`] : []),
					...(result.kept > 0 ? [`${result.kept} kept`] : []),
					...(result.skippedTotal > 0
						? [`${result.skippedTotal} skipped`]
						: []),
				];
				return text([
					`${scope.label}: extracted ${plural(result.files, "file")} and ${plural(result.dirs, "folder")} into ${plain(dir)}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}.`,
					...result.skipped
						.slice(0, 10)
						.map((entry) => `- skipped ${plain(entry.name)} (${entry.reason})`),
					...(input.removeZip ? [`${input.path} was deleted.`] : []),
				]);
			});
		},
	});
};

const stripTrailingSlash = (path: string) => path.replace(/\/+$/, "");
