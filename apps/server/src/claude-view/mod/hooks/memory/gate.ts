// The one gate every row of a conversation goes through before it may leave the computer. It answers three questions in this
// order: whose row is it (one row, one project), what may be told of it (all of it, a command without its output, or a name from a
// list and nothing else), and what has to be cut out of what is told.
//
// What is not understood is told by name only. No other file of the mod decides any of this.

import type { MemoryRow } from "./memory.js";
import { withoutSecretOutputs } from "./memory-outputs.js";
import {
	programName,
	type Reach,
	readCommand,
	staysPut,
} from "./memory-reach.js";
import { cutRow, prepareRow, tildePath, usedBy } from "./memory-rows.js";
import {
	isSecretFile,
	printsEnvironment,
	removeSecrets,
} from "./memory-secrets.js";
import { blankAssignments } from "./memory-values.js";
import { type Look, scanTree, type Tree, worktreeOf } from "./scan.js";
import { type Api, inside, normalPath, parentOf, realPathOf } from "./state.js";

export interface Scope {
	/** The project's folders. */
	roots: string[];
	/** Folders of every other project this computer knows, whatever its answer. */
	others: string[];
	/** Folders of this project that are gone or in doubt: what was written there waits. */
	held: string[];
	/** Before when nothing written in a folder is sent, as something else stood there then. */
	floor: (cwd: string) => number;
	homes: string[];
	/** The home folder as the environment names it: what `~` and `$HOME` mean in a command. */
	home: string;
	/** The system's temporary folders. */
	temps: string[];
	/** Rows written before this are not sent. */
	since: number;
	look: Look;
	/** Cuts what the files of secrets hold: the project's, and those of the places this conversation has to do with. */
	cut: (text: string) => string;
	/** Told of a folder outside the project that a row reached. */
	reached: (path: string) => Promise<void>;
}

/** What a row reaches: the project only, a file of secrets in it, or anything else. */
type Place = "own" | "secret" | "other";

// ------------------------------------------------------------------------------------------------------------------ places

/** Folders of the system that hold programs and what comes with them, and nothing of anybody's. */
const SYSTEM =
	/^(?:\/usr(?!\/local(?:\/|$)|\/home(?:\/|$)|\/src(?:\/|$))|\/usr\/local\/(?:s?bin|lib|include)|\/s?bin|\/lib(?:32|64)?|\/sys|\/System\/Library|\/Library\/Developer|\/opt\/homebrew\/(?:bin|lib|include|opt|Cellar))(?:\/|$)|^\/proc\/(?:cpuinfo|meminfo|loadavg|version|uptime|stat)$/;

/** A pattern of file names as a test for one part of a path. */
function partTest(part: string): (name: string) => boolean {
	if (part.includes("**")) return () => true;
	const test = new RegExp(
		`^${part.replace(/\[[^\]]*\]|[*?]|[\\^$.|+(){}[\]]/g, (sign) =>
			sign === "*" ? ".*" : sign === "?" || sign.length > 1 ? "." : `\\${sign}`,
		)}$`,
	);
	return (name) =>
		// `*` leaves out names that begin with a dot
		(!name.startsWith(".") || part.startsWith(".")) && test.test(name);
}

/** Whether a pattern reaches a path below its folder: the path itself, or a folder on the way to it or to more below it. */
function touches(pattern: string, below: string, walks: boolean): boolean {
	const parts = pattern.split("/").filter(Boolean);
	const names = below.split("/").filter(Boolean);
	if (parts.some((part) => part.includes("**"))) return true;
	const common = Math.min(parts.length, names.length);
	for (let i = 0; i < common; i++)
		if (!partTest(parts[i] as string)(names[i] as string)) return false;
	return names.length <= parts.length || walks;
}

export function createGate($: Api, scope: Scope) {
	const memo =
		<T>(ask: (path: string) => Promise<T>) =>
		(path: string): Promise<T> => {
			let answer = held.get(ask)?.get(path) as Promise<T> | undefined;
			if (!answer) {
				answer = ask(path);
				let of = held.get(ask);
				if (!of) {
					of = new Map();
					held.set(ask, of);
				}
				of.set(path, answer);
			}
			return answer;
		};
	const held = new Map<unknown, Map<string, Promise<unknown>>>();
	const exists = memo((path) => $.fs.exists(path).catch(() => false));
	const real = memo((path) => realPathOf($, path));
	const isFolder = memo((path) =>
		$.fs.stat(path, { resolve: true }).then(
			(found) => found.kind === "dir",
			() => false,
		),
	);

	// compared with `~` for the home folder, so that each way of writing it (a link, /var/home, /private) is one folder
	const spelled = (path: string) => normalPath(tildePath(path, scope.homes));
	const roots = scope.roots.map(spelled);
	const elsewhere = scope.others.map(spelled);
	const waiting = scope.held.map(spelled);
	const others = [...elsewhere, ...waiting];
	const below = (path: string, folder: string) =>
		path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

	/** The project's folder around a path, unless another project's folder is nearer. */
	const around = (path: string): string | undefined => {
		const at = spelled(path);
		const best = roots
			.filter((root) => below(at, root))
			.sort((a, b) => b.length - a.length)[0];
		if (best === undefined) return undefined;
		return others.some(
			(other) => below(at, other) && other.length >= best.length,
		)
			? undefined
			: scope.roots[roots.indexOf(best)];
	};

	/** The folder that a row written in `cwd` waits for; undefined: it does not wait, or is never sent. */
	const heldAt = (cwd: string, at: number): string | undefined => {
		if (!(at >= Math.max(scope.since, scope.floor(cwd)))) return undefined;
		const from = spelled(cwd);
		const nearest = (folders: string[]) =>
			Math.max(
				-1,
				...folders.filter((f) => below(from, f)).map((f) => f.length),
			);
		const length = nearest(waiting);
		return length < 0 || nearest(roots) > length || nearest(elsewhere) >= length
			? undefined
			: scope.held[
					waiting.findIndex((f) => f.length === length && below(from, f))
				];
	};

	/** Whether a folder is, or lies in, a repository of its own below the project's folder. */
	const nested = async (path: string, root: string): Promise<boolean> => {
		for (
			let at = normalPath(path);
			spelled(at) !== spelled(root) && at !== "/";
			at = parentOf(at)
		)
			if ((await exists(`${at}/.git`)) && !(await worktreeOf($, at, root)))
				return true;
		return false;
	};
	const isOwn = memo(async (path) => {
		const root = around(path);
		return root !== undefined && !(await nested(path, root));
	});
	/** Whether a path is the project's, as it is written and where its links lead. */
	const own = memo(
		async (path) => (await isOwn(path)) && (await isOwn(await real(path))),
	);

	/** What stands at a path holds secrets, by its name or by the name of what it is a link to. */
	const secret = memo(async (path) => {
		const at = await real(path);
		if (await isFolder(path))
			return [path, at].some((p) => isSecretFile(`${p}/x`));
		return isSecretFile(path) || isSecretFile(at);
	});

	const trees = new Map<string, Promise<Tree>>();
	/** What is known of what lies below a folder of the project. */
	const treeOf = (folder: string): Promise<Tree> => {
		const known = scope.look.trees.find(
			(tree) =>
				inside(folder, tree.root) &&
				!tree.passed.some((passed) => inside(folder, passed)),
		);
		if (known) return Promise.resolve(known);
		let tree = trees.get(folder);
		if (!tree) {
			tree = scanTree($, folder);
			trees.set(folder, tree);
		}
		return tree;
	};

	/** What a program meets that goes through a folder, or that is given what a pattern finds there. */
	const met = async (folder: string, reach: Reach): Promise<Place> => {
		const at = await real(folder);
		const tree = await treeOf(at);
		const { pattern, walks = false, follows, reads } = reach;
		if (!tree.whole && (walks || pattern?.includes("**"))) return "other";
		const lies = (path: string) => inside(path, at) && normalPath(path) !== at;
		const reaches = (path: string) =>
			lies(path) &&
			(pattern === undefined ||
				touches(pattern, normalPath(path).slice(at.length + 1), walks));
		// any repository or project of its own below it, whether the pattern finds it or not
		if (tree.repos.some(lies)) return "other";
		if (others.some((o) => below(o, spelled(at)) && o !== spelled(at)))
			return "other";
		for (const link of tree.links)
			if (
				pattern === undefined ? follows && reaches(link.at) : reaches(link.at)
			)
				if (!(await own(link.to))) return "other";
		return reads && tree.secrets.some((file) => reaches(file.at))
			? "secret"
			: "own";
	};

	/** Whether there is a link between the project's folder and a path in it. */
	const linked = async (path: string): Promise<boolean> => {
		const root = around(path);
		if (root === undefined) return true;
		const at = normalPath(path);
		const from = normalPath(root);
		return (
			!inside(at, from) ||
			(await real(at)) !== (await real(from)) + at.slice(from.length)
		);
	};

	const place = async (reach: Reach): Promise<Place> => {
		const { path, how } = reach;
		if (how !== "sure") {
			// a word that begins like a path is one when its first folder is there, one with a slash inside when two are
			const parts = path.split("/").slice(1);
			if (how === "inner" && parts.length < 2) return "own";
			const first = `/${parts.slice(0, how === "inner" ? 2 : 1).join("/")}`;
			if (!(await exists(first))) return "own";
		}
		if (reach.unless) {
			for (const other of reach.unless) if (await exists(other)) return "own";
		}
		if (!(await own(path))) {
			const at = await real(path);
			// a program goes through the system's folders like through any other
			const system =
				SYSTEM.test(path) &&
				(SYSTEM.test(at) || /^\/etc\/alternatives\//.test(at)) &&
				!reach.walks;
			if (system) return "own";
			await scope.reached(at);
			return "other";
		}
		if (reach.up && (await linked(path))) return "other";
		if (
			(reach.named && isSecretFile(path) && !(await isFolder(path))) ||
			(!reach.packages && (await exists(path)) && (await secret(path)))
		)
			return "secret";
		// (a folder that is gone meanwhile was one)
		if (
			reach.pattern !== undefined ||
			(reach.walks && ((await isFolder(path)) || !(await exists(path))))
		)
			return met(path, reach);
		return "own";
	};

	/** Whether a program that looks upwards for its files finds them outside the project only. */
	const strays = async (from: string, markers: readonly string[]) => {
		const root = around(from);
		if (root === undefined) return true;
		let outside = false;
		for (let at = normalPath(from); ; at = parentOf(at)) {
			outside ||= !below(spelled(at), spelled(root));
			for (const marker of markers)
				if (await exists(`${at === "/" ? "" : at}/${marker}`)) return outside;
			if (at === "/" || at === parentOf(at)) return false;
		}
	};

	// ---------------------------------------------------------------------------------------------------------------- commands

	const told = new Map<string, Promise<"all" | "line" | "name">>();
	/** What may be told of a command: all, its line without what it printed, or its program's name. */
	const command = async (
		text: string,
		cwd: string,
		read: boolean,
	): Promise<"all" | "line" | "name"> => {
		const root = around(cwd);
		// where a file of secrets may lie that was not found, no command tells more than its name
		if (!scope.look.whole) return "name";
		// Windows writes its paths in other ways than the shell reads them
		if (root === undefined || !cwd.startsWith("/")) return "name";
		const { understood, reaches, above, bare } = readCommand(text, {
			cwd: normalPath(cwd),
			home: scope.home,
			root: normalPath(root),
			temps: scope.temps,
		});
		let all = understood;
		for (const reach of reaches) {
			const at = await place(reach);
			// a pure read is kept as the file's name, whatever the file is
			if (at === "other" || (at === "secret" && !read)) all = false;
		}
		if (!all) return "name";
		for (const { from, markers } of above)
			if (await strays(from, markers)) return "name";
		return bare || printsEnvironment(text) ? "line" : "all";
	};
	const tell = (text: string, cwd: string, read: boolean) => {
		const key = `${read} ${cwd}\n${text}`;
		let answer = told.get(key);
		if (!answer) {
			answer = command(text, cwd, read);
			told.set(key, answer);
		}
		return answer;
	};

	/**
	 * The folders the shell may be in after a command that started in one of `starts`; null: nobody can say. The files a
	 * transcript names are no part of this.
	 */
	const leaves = async (
		text: string,
		starts: readonly string[],
	): Promise<string[] | null> => {
		const out = new Set<string>();
		for (const start of starts) {
			const root = around(start) ?? start;
			const reading = readCommand(text, {
				cwd: normalPath(start),
				home: scope.home,
				root: normalPath(root),
				temps: scope.temps,
			});
			if (!reading.understood)
				return (await isStill(text, [start])) ? [...starts] : null;
			const paths: string[] = [];
			staysPut(text, (path) => paths.push(path));
			if (!(await arePrograms(paths, [start, ...reading.ends]))) return null;
			for (const end of reading.ends) out.add(end);
		}
		return [...out];
	};

	/** Whether what a command runs by its path are files: a folder is gone into by some shells, and what is not there may be one. */
	const arePrograms = async (
		paths: readonly string[],
		from: readonly string[],
	): Promise<boolean> => {
		for (const path of paths) {
			let found = false;
			for (const folder of from) {
				const at = absolute(path, folder);
				if (await isFolder(at)) return false;
				found ||= await exists(at);
			}
			if (!found) return false;
		}
		return true;
	};

	/** Whether a command that ran in one of these folders surely left the session where it was. */
	const isStill = async (
		text: string,
		from: readonly string[],
	): Promise<boolean> => {
		const paths: string[] = [];
		return (
			staysPut(text, (path) => paths.push(path)) &&
			(await arePrograms(paths, from))
		);
	};

	/** Whether a Glob's or Grep's own pattern stays in the project. */
	const patternStays = async (pattern: string, cwd: string) => {
		const parts = pattern.split("/");
		const first = parts.findIndex((part) => /[*?[{]/.test(part));
		if (parts.slice(Math.max(first, 0)).includes("..")) return false;
		const fixed = first < 0 ? pattern : parts.slice(0, first).join("/");
		return own(absolute(fixed || (pattern.startsWith("/") ? "/" : "."), cwd));
	};

	// -------------------------------------------------------------------------------------------------------------------- rows

	const absolute = (file: string, cwd: string) => {
		const at = file.replace(/^~(?=\/|$)/, scope.home || "~");
		return normalPath(/^(?:\/|[A-Za-z]:|\\\\)/.test(at) ? at : `${cwd}/${at}`);
	};
	const nameOnly = (row: MemoryRow, name: string): MemoryRow => ({
		uuid: row.uuid,
		at: row.at,
		kind: "command",
		text: name,
		outputLeftOut: true,
		...(row.lane ? { lane: row.lane } : {}),
	});

	/** Whose row it is: the project's, when the folder it was written in is. */
	const belongs = (cwd: string) => own(cwd);

	/**
	 * One part of a transcript's row as it may leave the computer, or nothing. `starts`: the folders it may have run in, when
	 * other calls of the same answer ran before it; null: nobody can say.
	 */
	const pass = async (
		part: Record<string, unknown>,
		cwd: string,
		starts: readonly string[] | null = [cwd],
	): Promise<MemoryRow | null> => {
		const row = prepareRow(part);
		if (!row || !(row.at >= Math.max(scope.since, scope.floor(cwd))))
			return null;
		if (!(await belongs(cwd))) return null;
		const { command, tool } = usedBy(part);
		if (
			command !== undefined ||
			(tool !== undefined &&
				(row.file === undefined
					? /^(?:Glob|Grep|LS)$/.test(tool)
					: !/^(?:[/~]|[A-Za-z]:|\\\\)/.test(row.file)))
		) {
			const name =
				command === undefined ? (tool as string) : programName(command);
			if (starts === null) return nameOnly(row, name);
			for (const start of starts)
				if (!(await belongs(start))) return nameOnly(row, name);
		}
		// the least that may be told from any of the folders
		let told: MemoryRow | null = null;
		for (const start of new Set(starts ?? [cwd])) {
			const one = await judged(part, row, start);
			if (one === null || !told || narrower(one, told)) told = one;
			if (one === null) break;
		}
		return told;
	};
	const width = (row: MemoryRow) =>
		row.output === undefined && row.outputLeftOut
			? row.text.length
			: Number.MAX_SAFE_INTEGER;
	const narrower = (a: MemoryRow, b: MemoryRow) =>
		width(a) < width(b) || (a.kind === "read" && a.text < b.text);

	/** A row as it may be told when it ran in `cwd`. */
	const judged = async (
		part: Record<string, unknown>,
		row: MemoryRow,
		cwd: string,
	): Promise<MemoryRow | null> => {
		const used = usedBy(part);
		if (used.command !== undefined) {
			// PowerShell reads some signs in its own way
			const foreign =
				used.tool === "PowerShell" && /[\\`$@%]/.test(used.command);
			const may = foreign
				? "name"
				: await tell(used.command, cwd, row.kind === "read");
			if (may === "name") return nameOnly(row, programName(used.command));
			if (row.kind === "read") return finish(await readRow(row, cwd), true);
			if (may === "line")
				return finish({ ...row, output: undefined, outputLeftOut: true });
			return finish(row);
		}
		if (used.tool !== undefined) {
			// a tool names its files itself: one outside the project, and only the tool's name is told
			const { file } = row;
			if (file !== undefined && !(await own(absolute(file, cwd)))) {
				await scope.reached(await real(absolute(file, cwd)));
				return nameOnly(row, used.tool);
			}
			if (
				used.tool === "Glob" &&
				!(await patternStays(used.pattern ?? "", cwd))
			)
				return nameOnly(row, used.tool);
			// the content of a file of secrets
			if (row.kind === "change" && (await secret(absolute(file ?? "", cwd))))
				return null;
			return finish(
				row.kind === "read" ? await readRow(row, cwd) : row,
				row.kind === "read",
			);
		}
		return finish(row);
	};

	/** A search in a file of secrets names the file and not what was looked for. */
	const readRow = async (row: MemoryRow, cwd: string): Promise<MemoryRow> => {
		if (!/\s/.test(row.text)) return row;
		const names = [
			row.file,
			...row.text.split("\n").filter((l) => !/\s/.test(l)),
		];
		for (const name of names)
			if (name && (await secret(absolute(name, cwd))))
				return { ...row, text: "" };
		return row;
	};

	// ----------------------------------------------------------------------------------------------------------------- cutting

	const cleaned = (text: string, printed = false): Promise<string> =>
		cutSecrets($, scope.cut, text, printed);
	const cleanedName = async (name: string): Promise<string> =>
		redact($, removeSecrets(scope.cut(name)).text);

	const finish = async (row: MemoryRow, names = false) => {
		let text = names ? await cleanedName(row.text) : await cleaned(row.text);
		if (names)
			text = text
				.split("\n")
				.map((line) => tildePath(line, scope.homes))
				.join("\n");
		if (!names && text.trim() === "") return null;
		const output =
			row.output === undefined ? "" : await cleaned(row.output, true);
		const file =
			row.file === undefined
				? undefined
				: tildePath(await cleanedName(row.file), scope.homes);
		const { output: _, file: __, ...rest } = row;
		return cutRow({
			...rest,
			text,
			...(output.trim() ? { output } : {}),
			...(file && file.length <= 4096 ? { file } : {}),
		});
	};

	/** Whether a folder or a file named from `cwd` is the project's, as a file a tool names in a row is judged. */
	const holds = (path: string, cwd: string) => own(absolute(path, cwd));

	return { pass, belongs, holds, leaves, isStill, heldAt };
}

export type Gate = ReturnType<typeof createGate>;

/**
 * What every text goes through before it leaves: what the files of secrets hold (`cut`), what a text shows of such a file,
 * what is known by shape and name, then Claude Code's own removal.
 */
export async function cutSecrets(
	$: Api,
	cut: (text: string) => string,
	text: string,
	printed = false,
): Promise<string> {
	const known = removeSecrets(withoutSecretOutputs(cut(text))).text;
	return redact($, printed ? blankAssignments(known) : known);
}

/** Claude Code's own removal takes at most 100,000 characters at a time. */
const REDACT_MAX = 90_000;

// (a function declaration: the engine follows `$` across files into these only)
async function redact($: Api, text: string): Promise<string> {
	let out = "";
	for (let rest = text; rest !== ""; ) {
		let end = rest.length;
		if (end > REDACT_MAX) {
			end = rest.lastIndexOf("\n", REDACT_MAX) + 1 || REDACT_MAX;
			const code = rest.charCodeAt(end - 1);
			if (code >= 0xd800 && code <= 0xdbff) end--;
		}
		out += await $.session.redact(rest.slice(0, end));
		rest = rest.slice(end);
	}
	return out;
}
