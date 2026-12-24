// What Compose opens while it loads a stack's compose file, judged before it does: the files `include` and `extends` name,
// the `.env` of an included file, `env_file`, `label_file` and what a build reads. Only as much of the YAML is read here as
// it takes to know which files those are (`compose-yaml.ts`), and what neod cannot tell is refused, never passed on. A path
// with a variable is filled in by Compose itself (`variableRefIssues`).
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import type { ComposeModel, ComposeProject, DockerDriver } from "@neo/host";
import type { ComposeIssue } from "@neo/shared";
import { writeFileAtomic } from "./compose-file.js";
import { composeYaml, MAX_GROWN, MAX_YAML } from "./compose-yaml.js";
import { isInside } from "./layout.js";
import { envFilesOf, isLocalContext, realPath, refusedEither } from "./risk.js";
import { MAX_STACK_FILE, StackFileRefused } from "./stack-file.js";

export { MAX_YAML };

/** All of them of one stack together: neod reads them while everything else waits. */
const MAX_YAML_ALL = 2 * MAX_YAML;
const MAX_DEPTH = 16;
const MAX_FILES = 64;

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const each = (value: unknown): unknown[] =>
	value === undefined || value === null
		? []
		: Array.isArray(value)
			? value
			: [value];

/** A path Compose fills in from variables before it opens the file. */
export interface VariableRef {
	key: "env_file" | "label_file";
	/** As written. */
	value: string;
	/** The folder Compose takes a relative value from. */
	base: string;
	/** Compose goes on without the file: `required: false`, or a service that only a profile starts. */
	optional: boolean;
	service: string;
}

export interface ComposeRefs {
	issues: ComposeIssue[];
	variables: VariableRef[];
}

const error = (
	message: string,
	code: ComposeIssue["code"] = "env-file",
	line: number | null = null,
	service: string | null = null,
): ComposeIssue => ({ severity: "error", code, service, message, line });

// ---- one path ----

/** `include` and `extends.file` forms Compose fetches: a URL, `github.com/...`, `user@host:path`. */
const REMOTE = /^(?:[a-z][a-z0-9+.-]*:\/\/|github\.com\/|[\w.-]+@[\w.-]+:)/i;

/** Characters that do not reach Compose, or do not come back from it, as neod read them. */
const UNSAFE = /[\p{Cc}\p{Cs}\u2028\u2029\uFFFD]/u;
const NOT_UNCHANGED =
	"holds a character that does not reach Compose unchanged (a line break, a tab or another control character)";
const OVER_LINES = "is written over more than one line: write it on one";

/** A name of the stack's own files as a sentence shows it: nothing in it can break the line. */
const shown = (text: string): string =>
	JSON.stringify(text)
		.slice(1, -1)
		.replace(
			/[\u007f-\u009f\u2028\u2029]/g,
			(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
		)
		.slice(0, 200);

/** The folders whose files are the stack's own. */
interface Folders {
	projectDir: string;
	/** A second one: where the stack's files are when `projectDir` is a private folder of neod's. */
	also?: string;
}

/** The folder of the stack that `path` is written below. */
export const folderOf = (path: string, o: Folders): string =>
	o.also && isInside(resolve(o.also), resolve(path)) ? o.also : o.projectDir;

/** What is wrong with the way `raw` is written or with where it leads; null when nothing is. Nothing is read. */
function placeProblem(
	raw: string,
	from: string,
	o: Folders,
): { why: string; code: ComposeIssue["code"] } | null {
	const env = (why: string) => ({ why, code: "env-file" as const });
	if (raw === "") return env("names nothing");
	if (UNSAFE.test(raw)) return env(`${NOT_UNCHANGED}: rename the file`);
	if (raw.startsWith("~"))
		return env(
			"starts with ~, which Compose takes as its own home folder: write the path",
		);
	// (not only at the start: Compose tidies a relative path before it uses it)
	if (raw.split("/").some((part) => part.startsWith("~")))
		return env(
			"has a part that starts with ~, which Compose may take as its own home folder: rename it",
		);
	// (an absolute path is opened as written: behind a link, `..` is not the folder it looks like)
	if (isAbsolute(raw) && raw.split("/").includes(".."))
		return env('holds "..": write the path without it');
	const hit = refusedEither(raw, from);
	if (hit)
		return {
			why: `is not allowed (${hit} belongs to neod or to the host's system)`,
			code: "refused-path",
		};
	const path = resolve(from, raw);
	const folder = folderOf(path, o);
	if (
		!isInside(resolve(folder), path) &&
		!isInside(realPath(folder), realPath(path))
	)
		return env("must be inside the project folder");
	return null;
}

const leadsOut = (path: string, o: Folders): boolean =>
	!isInside(realPath(folderOf(path, o)), realPath(path));

const kindOf = (path: string): "file" | "folder" | null => {
	try {
		const info = statSync(path);
		return info.isDirectory() ? "folder" : info.isFile() ? "file" : null;
	} catch {
		return null;
	}
};

// ---- the walk ----

export interface RefsInput extends Folders {
	composeFile: string;
	/** Where Compose takes the relative paths of the compose file from: its project directory. */
	base: string;
	/** Reads a file of the stack's folder; throws `StackFileRefused` for one neod may not read. */
	read: (path: string, max: number) => string | null;
	/** Also refuse what is not there: before Compose, on the server that holds the files. */
	strict?: boolean;
}

/** The parts of a compose file whose entries name files (`jobs` and `pre_start`: newer Compose). */
type Section = "services" | "jobs";
const SECTIONS: Section[] = ["services", "jobs"];

/** The keys an `include` may have, written exactly so. */
const INCLUDE_KEYS = new Set(["path", "env_file", "project_directory"]);

interface At {
	base: string;
	/** An `include` above brought env files: its variables are not the ones of the compose file. */
	hasEnv: boolean;
	depth: number;
	profiled: boolean;
	/**
	 * A file that is extended: the section Compose takes from it, and the entry named (all of them when neod cannot
	 * tell which). Compose follows the `include` of the compose file and of included files, not of these.
	 */
	extended?: { section: Section; name?: string };
}

/** A compose file as read once. */
interface Read {
	docs: Obj[];
	folded: Set<string>;
}

export function composeRefs(o: RefsInput): ComposeRefs {
	const issues: ComposeIssue[] = [];
	const variables: VariableRef[] = [];

	const named = (path: string) =>
		shown(
			isInside(o.projectDir, path)
				? relative(resolve(o.projectDir), resolve(path))
				: basename(path),
		);

	/** Whether `key` is new: what was judged once is not judged again. */
	const done = new Set<string>();
	const once = (...key: unknown[]): boolean => {
		const text = JSON.stringify(key);
		if (done.has(text)) return false;
		done.add(text);
		return true;
	};

	/** The text, or null; `refused` when neod may not read what is there (and says so). */
	const judged = (path: string, max: number) => {
		try {
			return { text: o.read(path, max), refused: false };
		} catch (caught) {
			if (!(caught instanceof StackFileRefused)) throw caught;
			issues.push(error(caught.message));
			return { text: null, refused: true };
		}
	};
	const answers = new Map<string, boolean>();
	/** The same without the text: each file is opened once, however often it is named. */
	const refusedFile = (path: string, max: number): boolean => {
		const key = JSON.stringify([path, max]);
		let refused = answers.get(key);
		if (refused === undefined) {
			refused = judged(path, max).refused;
			answers.set(key, refused);
		}
		return refused;
	};

	/** A path of `include` or `extends`: where Compose will find it, null when it may not. */
	const followed = (
		raw: unknown,
		from: string,
		folded: Set<string>,
		what: string,
		kind: "file" | "folder",
	): string | null => {
		const refuse = (why: string, code: ComposeIssue["code"] = "env-file") => {
			issues.push(error(`${what} ${why}`, code));
			return null;
		};
		if (typeof raw !== "string") return refuse("is not a path");
		const as = shown(raw);
		if (REMOTE.test(raw))
			return refuse(
				`${as} is fetched from the network, which neod does not do: put the file in the stack's folder`,
			);
		// (what Compose takes for an address differs by its version)
		if (raw.includes(":"))
			return refuse(
				`${as} holds a colon, which Compose may take for an address on the network: rename the file`,
			);
		if (
			raw
				.split("/")
				.some((p) => p.toLowerCase() === "github.com" || p.endsWith(".git"))
		)
			return refuse(
				`${as} may be taken for an address on the network, which neod does not fetch: rename the folder or file`,
			);
		// a value Compose fills in from the project's own `.env` (which a container can write) cannot be judged here
		if (raw.includes("$"))
			return refuse(
				`${as} holds a variable and cannot be checked: write the path`,
			);
		if (folded.has(raw)) return refuse(`${as} ${OVER_LINES}`);
		const problem = placeProblem(raw, from, o);
		if (problem) return refuse(`${as} ${problem.why}`, problem.code);
		const path = resolve(from, raw);
		if (leadsOut(path, o))
			return refuse(`${as} must be inside the project folder`);
		if (o.strict && kindOf(path) !== kind) {
			// (a pipe says that it is one; reading says it)
			if (kind === "file" && refusedFile(path, MAX_YAML)) return null;
			return refuse(`${as} is not there`);
		}
		return path;
	};

	/** A literal `env_file`, `label_file` or include `env_file`, which Compose opens as it is. */
	const opened = (
		raw: string,
		from: string,
		folded: Set<string>,
		what: string,
		optional: boolean,
		service: string | null = null,
	): string | null => {
		const refuse = (why: string, code: ComposeIssue["code"] = "env-file") => {
			issues.push(error(`${what} ${shown(raw)} ${why}`, code, null, service));
			return null;
		};
		if (folded.has(raw)) return refuse(OVER_LINES);
		const problem = placeProblem(raw, from, o);
		if (problem) return refuse(problem.why, problem.code);
		const path = resolve(from, raw);
		if (refusedFile(path, MAX_STACK_FILE)) return null;
		if (leadsOut(path, o)) return refuse("must be inside the project folder");
		if (o.strict && !optional && kindOf(path) !== "file")
			return refuse("is not there");
		return path;
	};

	/** Read as it is when it lies in the folder (it may lead away); one written outside is judged with the model. */
	const inFolder = (raw: string, from: string) => {
		const path = resolve(from, raw);
		if (!raw.includes("$") && isInside(resolve(o.projectDir), path))
			refusedFile(path, MAX_STACK_FILE);
	};

	const tooFar = () =>
		issues.push(
			error(
				`include and extends go further than neod follows (${MAX_DEPTH} files deep, ${MAX_FILES} in all): put the files together`,
			),
		);
	const shape = (file: string) =>
		issues.push(
			error(
				`neod does not read ${named(file)}: it is not written as a compose file is`,
			),
		);

	// each file is read, parsed and counted once, however often it is named
	const files = new Map<string, Read | null>();
	let total = 0;
	let grown = 0;
	const load = (file: string): Read | null => {
		const known = files.get(file);
		if (known !== undefined) return known;
		if (files.size >= MAX_FILES) {
			tooFar();
			return null;
		}
		files.set(file, null);
		const { text } = judged(file, MAX_YAML);
		if (text === null) return null;
		total += Buffer.byteLength(text);
		if (total > MAX_YAML_ALL) {
			issues.push(
				error(
					"neod does not read the compose files of this stack: together they are larger than 1 MB. Make them smaller",
				),
			);
			return null;
		}
		const yaml = composeYaml(text, MAX_GROWN - grown);
		if ("why" in yaml) {
			issues.push(
				error(
					`neod does not read ${named(file)}: ${yaml.why}`,
					"syntax",
					yaml.line,
				),
			);
			return null;
		}
		grown += yaml.grown;
		const read: Read = { docs: [], folded: yaml.folded };
		for (const doc of yaml.docs) {
			if (doc === null || doc === undefined) continue;
			if (!isObj(doc)) shape(file);
			else read.docs.push(doc);
		}
		files.set(file, read);
		return read;
	};

	const include = (item: unknown, at: At, folded: Set<string>) => {
		const given = typeof item === "string" ? { path: item } : item;
		if (!isObj(given) || each(given.path).length === 0) {
			issues.push(error("neod cannot read an include: write it as a path"));
			return;
		}
		const other = Object.keys(given).find((key) => !INCLUDE_KEYS.has(key));
		if (other !== undefined) {
			issues.push(
				error(
					`an include has the key ${shown(other)}, which neod does not judge: write only path, env_file and project_directory`,
				),
			);
			return;
		}
		const paths = each(given.path);
		const own = given.project_directory;
		const envs = each(given.env_file);
		// Compose takes these from neod's own folder when the file that names them was itself included
		const relativeNested = [own, ...envs].find(
			(v) => at.depth > 0 && typeof v === "string" && !isAbsolute(v),
		);
		if (relativeNested !== undefined) {
			issues.push(
				error(
					`an include inside an included file names ${shown(String(relativeNested))} as its env_file or project_directory, which neod cannot judge: move that include to the compose file`,
				),
			);
			return;
		}
		const found = paths.map((p) =>
			followed(p, at.base, folded, "the include", "file"),
		);
		// the folder of the included files: the one named, else the folder of the first of them
		const folder =
			own !== undefined && own !== null
				? followed(
						own,
						at.base,
						folded,
						"the include project_directory",
						"folder",
					)
				: found[0]
					? dirname(found[0])
					: null;
		if (folder === null) return;
		const list: string[] = [];
		if (envs.length === 0) {
			const dotenv = resolve(folder, ".env");
			refusedFile(dotenv, MAX_STACK_FILE);
			if (kindOf(dotenv) === "file") list.push(dotenv);
		} else
			for (const env of envs) {
				if (typeof env !== "string" || env.includes("$")) {
					issues.push(
						error(
							`the include env_file ${shown(String(env))} holds a variable and cannot be checked: write the path`,
						),
					);
					continue;
				}
				const path = opened(
					env,
					at.base,
					folded,
					"the include env_file",
					false,
				);
				if (path) list.push(path);
			}
		for (const file of found)
			if (file)
				walk(file, {
					base: folder,
					hasEnv: at.hasEnv || list.length > 0,
					depth: at.depth + 1,
					profiled: at.profiled,
				});
	};

	const entry = (
		section: Section,
		name: string,
		svc: Obj,
		at: At,
		folded: Set<string>,
	) => {
		// (a job is run by hand: `up` opens nothing of it that is not there)
		const profiled =
			at.profiled || section === "jobs" || each(svc.profiles).length > 0;
		const service = shown(name);
		const cannot = (key: string) =>
			issues.push(
				error(
					`neod cannot read the ${key} of service ${service}: write it out`,
				),
			);
		const ext = svc.extends;
		if (ext !== undefined && ext !== null && typeof ext !== "string") {
			if (!isObj(ext)) cannot("extends");
			else if (ext.file !== undefined && ext.file !== null) {
				const file = followed(
					ext.file,
					at.base,
					folded,
					"the extends file",
					"file",
				);
				const taken = ext.service;
				if (file)
					walk(file, {
						base: dirname(file),
						hasEnv: at.hasEnv,
						depth: at.depth + 1,
						profiled,
						extended:
							typeof taken === "string" && !taken.includes("$")
								? { section, name: taken }
								: { section },
					});
			}
		}
		const hooks = each(svc.pre_start);
		if (!hooks.every(isObj)) cannot("pre_start");
		for (const spec of [svc, ...hooks.filter(isObj)])
			for (const key of ["env_file", "label_file"] as const)
				for (const item of each(spec[key])) {
					const long = key === "env_file" && isObj(item) ? item : null;
					const value = long ? long.path : item;
					if (typeof value !== "string") {
						cannot(key);
						continue;
					}
					const optional =
						profiled || long?.required === false || long?.required === "false";
					if (!value.includes("$")) {
						opened(value, at.base, folded, `the ${key}`, optional, name);
						continue;
					}
					const why = folded.has(value)
						? OVER_LINES
						: UNSAFE.test(value)
							? `${NOT_UNCHANGED}: rename the file`
							: at.hasEnv
								? "holds a variable in a file that is included with an env file: Compose fills it in with other values than neod can check. Write the path"
								: null;
					if (why)
						issues.push(
							error(
								`the ${key} of service ${service} (${shown(value)}) ${why}`,
								"env-file",
								null,
								name,
							),
						);
					else
						variables.push({
							key,
							value,
							base: at.base,
							optional,
							service: name,
						});
				}
		const build =
			typeof svc.build === "string" ? { context: svc.build } : svc.build;
		if (!isObj(build)) return;
		const context = typeof build.context === "string" ? build.context : ".";
		if (!isLocalContext(context)) return;
		inFolder(context, at.base);
		if (build.dockerfile_inline === undefined)
			inFolder(
				typeof build.dockerfile === "string" ? build.dockerfile : "Dockerfile",
				resolve(at.base, context),
			);
	};

	/** The entries of one part of a file; null when it has none or is not written as one. */
	const entriesOf = (file: string, doc: Obj, section: Section): Obj | null => {
		const entries = doc[section];
		if (entries === undefined || entries === null) return null;
		if (isObj(entries)) return entries;
		shape(file);
		return null;
	};

	const judge = (
		file: string,
		section: Section,
		name: string,
		value: unknown,
		at: At,
		folded: Set<string>,
	) => {
		if (value === null || value === undefined) return;
		if (!isObj(value)) shape(file);
		else entry(section, name, value, at, folded);
	};

	/** An extended file: the entry that is named and what it extends in the same file, or all of them. */
	const takeFrom = (
		file: string,
		doc: Obj,
		{ section, name: wanted }: NonNullable<At["extended"]>,
		at: At,
		folded: Set<string>,
	) => {
		const where = [file, at.base, at.hasEnv, section, at.profiled];
		const entries = entriesOf(file, doc, section);
		if (!entries) return;
		const names: string[] = [];
		// (once per file, however many entries lead here)
		const takeAll = () => {
			if (!once("all of", ...where)) return;
			for (const name of Object.keys(entries)) names.push(name);
		};
		if (wanted !== undefined && Object.hasOwn(entries, wanted))
			names.push(wanted);
		else takeAll();
		// (the list grows while it is walked)
		for (let i = 0; i < names.length; i++) {
			const name = names[i] as string;
			if (!once("entry", name, ...where)) continue;
			const value = entries[name];
			judge(file, section, name, value, at, folded);
			const ext = isObj(value) ? value.extends : undefined;
			const next =
				typeof ext === "string"
					? ext
					: isObj(ext) && (ext.file === undefined || ext.file === null)
						? ext.service
						: undefined;
			if (typeof next !== "string") continue;
			if (!next.includes("$") && Object.hasOwn(entries, next)) names.push(next);
			else takeAll();
		}
	};

	const walk = (file: string, at: At) => {
		if (at.depth > MAX_DEPTH) {
			tooFar();
			return;
		}
		const read = load(file);
		if (!read) return;
		const { docs, folded } = read;
		if (at.extended) {
			// Compose puts the documents of an extended file together before it follows `extends` in them
			if (docs.length > 1)
				issues.push(
					error(
						`neod does not read ${named(file)}: a file that others extend has to be one document. Take the --- lines away and write it as one`,
					),
				);
			else if (docs[0]) takeFrom(file, docs[0], at.extended, at, folded);
			return;
		}
		if (!once("file", file, at.base, at.hasEnv)) return;
		for (const doc of docs) {
			if (doc.include !== undefined && doc.include !== null) {
				if (!Array.isArray(doc.include)) shape(file);
				else for (const item of doc.include) include(item, at, folded);
			}
			for (const section of SECTIONS)
				for (const [name, value] of Object.entries(
					entriesOf(file, doc, section) ?? {},
				))
					judge(file, section, name, value, at, folded);
		}
	};

	walk(o.composeFile, {
		base: o.base,
		hasEnv: false,
		depth: 0,
		profiled: false,
	});
	return {
		issues: [...new Map(issues.map((i) => [i.message, i])).values()],
		variables,
	};
}

// ---- what Compose answers ----

const unjudged = (key: string, of: string, why: string, service: string) =>
	error(
		`neod does not take the ${key} of ${shown(of)}: ${why}`,
		"env-file",
		null,
		service,
	);

/** Keys under which the names are the owner's own, not Compose's. */
const OWN_NAMES = new Set(
	"annotations args driver_opts environment extra_hosts labels options sysctls".split(
		" ",
	),
);

interface Named {
	section: string;
	name: string;
	key: "env_file" | "label_file";
	file: string;
}

/** Every `env_file` and `label_file` of the model, wherever a Compose of any version puts them. */
function namedFiles(model: ComposeModel): Named[] {
	const out: Named[] = [];
	const inside = (value: unknown, section: string, name: string) => {
		if (Array.isArray(value))
			for (const item of value) inside(item, section, name);
		if (!isObj(value)) return;
		for (const key of ["env_file", "label_file"] as const)
			for (const file of envFilesOf(value, key))
				out.push({ section, name, key, file });
		for (const [key, under] of Object.entries(value))
			if (!key.startsWith("x-") && !OWN_NAMES.has(key))
				inside(under, section, name);
	};
	for (const [section, entries] of Object.entries(model)) {
		if (section.startsWith("x-") || !isObj(entries)) continue;
		for (const [name, value] of Object.entries(entries))
			inside(value, section, name);
	}
	return out;
}

/**
 * The `env_file` and `label_file` entries of Compose's own model without interpolation (which it makes without opening
 * them), held against what was judged: a reading of neod's that missed one ends here.
 */
export function rawRefIssues(
	rawModel: ComposeModel,
	variables: VariableRef[],
	o: Pick<RefsInput, "base" | "projectDir" | "also" | "read">,
): ComposeIssue[] {
	const asCompose = (value: string, from: string) =>
		isAbsolute(value) ? value : resolve(from, value);
	const expected = new Set(variables.map((v) => asCompose(v.value, v.base)));
	const out: ComposeIssue[] = [];
	for (const { section, name, key, file } of namedFiles(rawModel)) {
		const refuse = (why: string) =>
			out.push(
				unjudged(
					key,
					section === "services" ? `service ${name}` : name,
					why,
					name,
				),
			);
		const path = asCompose(file, o.base);
		if (file.includes("$")) {
			if (!expected.has(path))
				refuse(
					"neod cannot tell which file Compose would read. Write the path",
				);
			continue;
		}
		const problem = placeProblem(path, o.base, o);
		if (problem) {
			refuse(`${shown(file)} ${problem.why}`);
			continue;
		}
		try {
			o.read(path, MAX_STACK_FILE);
		} catch (caught) {
			if (!(caught instanceof StackFileRefused)) throw caught;
			out.push(error(caught.message));
			continue;
		}
		if (leadsOut(path, o))
			refuse(`${shown(file)} must be inside the project folder`);
	}
	return out;
}

/**
 * JSON that Compose's YAML reader takes for the same texts: nothing but printable ASCII is written, so no character of a
 * path is read as a line break and folded away.
 */
const asciiJson = (value: unknown): string =>
	JSON.stringify(value).replace(/[^\x20-\x7e]/gu, (c) => {
		const code = c.codePointAt(0) as number;
		return code > 0xffff
			? `\\U${code.toString(16).padStart(8, "0")}`
			: `\\u${code.toString(16).padStart(4, "0")}`;
	});

/**
 * The paths with a variable, filled in by Compose itself and judged before it opens one: a file of neod's own that holds
 * nothing but those texts, with the stack's variables. What a path stands for may be a secret, so no sentence holds it.
 */
export async function variableRefIssues(
	o: {
		variables: VariableRef[];
		compose: Pick<DockerDriver["compose"], "config">;
		project: ComposeProject;
		/** A private folder of neod's. */
		work: string;
		read: RefsInput["read"];
	} & Folders,
): Promise<ComposeIssue[]> {
	if (o.variables.length === 0) return [];
	mkdirSync(o.work, { recursive: true, mode: 0o700 });
	const dir = mkdtempSync(join(o.work, "paths-"));
	const out: ComposeIssue[] = [];
	try {
		const file = join(dir, "paths.json");
		writeFileAtomic(
			file,
			asciiJson({
				services: { neod: { image: "neod" } },
				"x-neod-paths": o.variables.map((r) => r.value),
			}),
			{ mode: 0o600 },
		);
		let values: unknown;
		try {
			const { model } = await o.compose.config(
				{ ...o.project, files: [file] },
				{ interpolate: true },
			);
			values = (model as unknown as Obj)["x-neod-paths"];
		} catch {
			values = undefined;
		}
		for (const [i, ref] of o.variables.entries()) {
			const answer = Array.isArray(values) ? values[i] : undefined;
			const refuse = (why: string) =>
				out.push(
					unjudged(
						ref.key,
						`service ${ref.service}`,
						`${shown(ref.value)} ${why}`,
						ref.service,
					),
				);
			if (typeof answer !== "string") {
				refuse(
					"holds a variable Compose could not fill in: give it a value or write the path",
				);
				continue;
			}
			// (Compose prints a `$` of its answer doubled)
			const value = answer.replaceAll("$$", "$");
			if (value === "" && ref.optional) continue;
			if (value.includes("$")) {
				refuse("still holds a $ once filled in: write the path");
				continue;
			}
			// (bytes that are not UTF-8 come back as another character than the one Compose opens with)
			if (UNSAFE.test(value)) {
				refuse(
					`${NOT_UNCHANGED} once filled in: name a plain file in the stack's folder`,
				);
				continue;
			}
			const away =
				"does not stay inside the project folder once filled in: name a file in the stack's folder";
			if (placeProblem(value, ref.base, o)) {
				refuse(away);
				continue;
			}
			const path = resolve(ref.base, value);
			try {
				o.read(path, MAX_STACK_FILE);
			} catch (caught) {
				if (!(caught instanceof StackFileRefused)) throw caught;
				refuse(
					"is not a plain file neod may read once filled in: put a plain file in the stack's folder",
				);
				continue;
			}
			if (leadsOut(path, o)) refuse(away);
			else if (!ref.optional && kindOf(path) !== "file")
				refuse("names no file once filled in");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return out;
}
