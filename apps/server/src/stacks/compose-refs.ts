// What Compose opens while it loads a stack's compose file, judged before it does: the files `include` and `extends` name,
// the `.env` of an included file, `env_file`, `label_file` and what a build reads. Only as much of the YAML is read here as
// it takes to know which files those are (`compose-yaml.ts`, which also takes `include` and `extends` in a few plain forms
// only), and what neod cannot tell is refused, never passed on. A path with a variable is filled in by Compose itself
// (`variableRefIssues`).
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import {
	type ComposeModel,
	type ComposeProject,
	type DockerDriver,
	isWallError,
} from "@neo/host";
import type { ComposeIssue } from "@neo/shared";
import { writeFileAtomic } from "./compose-file.js";
import { composeYaml, MAX_GROWN, MAX_YAML } from "./compose-yaml.js";
import { isInside } from "./layout.js";
import { envFilesOf, isLocalContext, realPath, refusedEither } from "./risk.js";
import { StackFileRefused } from "./stack-file.js";

export { MAX_YAML };

/** All of them of one stack together: neod reads them while everything else waits. */
const MAX_YAML_ALL = 2 * MAX_YAML;
const MAX_DEPTH = 16;
const MAX_FILES = 64;
/**
 * Services, named files and the folders on their way that are judged for one stack: each costs some looks at the disk. The
 * largest app template of the public stores has 20 services.
 */
const MAX_JUDGED = 1000;
const MAX_PATH = 512;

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
): ComposeIssue => ({
	severity: "error",
	code,
	// (one refusal per entry of a service: a long name in each would make an answer without an end in sight)
	service: service?.slice(0, 200) ?? null,
	message,
	line,
});

// ---- one path ----

/** Characters that do not reach Compose, or do not come back from it, as neod read them. */
const UNSAFE = /[\p{Cc}\p{Cs}\u2028\u2029\uFFFD]/u;
const NOT_UNCHANGED =
	"holds a character that does not reach Compose unchanged (a line break, a tab or another control character)";

/** What is wrong with `raw` as a text, whatever it names or stands for. */
const wrongText = (raw: string): string | null =>
	raw === ""
		? "names nothing"
		: raw.length > MAX_PATH
			? `is longer than ${MAX_PATH} characters: use a shorter one`
			: UNSAFE.test(raw)
				? `${NOT_UNCHANGED}: rename the file`
				: null;

/** A name of the stack's own files as a sentence shows it: nothing in it can break the line. */
const shown = (text: string): string =>
	JSON.stringify(text.slice(0, 200))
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

/** Each answer once, however often it is asked for. */
function remembered<T>(answer: (path: string) => T): (path: string) => T {
	const known = new Map<string, T>();
	return (path) => {
		if (!known.has(path)) known.set(path, answer(path));
		return known.get(path) as T;
	};
}

const TOO_MANY = new Error("more than neod judges");

/** Runs `judge`, whose work has an end whatever the files say: it stops at the `count` that is one too many. */
function bounded(out: ComposeIssue[], judge: () => void): void {
	try {
		judge();
	} catch (caught) {
		if (caught !== TOO_MANY) throw caught;
		out.push(
			error(
				`the compose files of this stack name more services, files and folders than neod judges (${MAX_JUDGED} in all): split the stack`,
			),
		);
	}
}

/** The questions about one path, each answer looked up on the disk once. */
function placesOf(o: Folders & Pick<RefsInput, "refusal">) {
	let judged = 0;
	const count = (n = 1): void => {
		judged += n;
		if (judged > MAX_JUDGED) throw TOO_MANY;
	};
	const real = remembered((path) => realPath(path));
	const leadsOut = (path: string): boolean =>
		!isInside(real(folderOf(path, o)), real(path));

	/** (nothing in a folder is refused when the folder is not, and holds nothing that is) */
	const hitOf = remembered((folder) => refusedEither(folder, "/"));
	const look = (
		raw: string,
		from: string,
	): { why: string; code: ComposeIssue["code"] } | null => {
		const env = (why: string) => ({ why, code: "env-file" as const });
		const wrong = wrongText(raw);
		if (wrong) return env(wrong);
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
		const path = resolve(from, raw);
		const folder = resolve(folderOf(path, o));
		count(relative(folder, path).split("/").length - 1);
		const within = isInside(folder, path);
		if (within && !leadsOut(path) && !hitOf(folder)) return null;
		const hit = refusedEither(raw, from);
		if (hit)
			return {
				why: `is not allowed (${hit} belongs to neod or to the host's system)`,
				code: "refused-path",
			};
		return !within && leadsOut(path)
			? env("must be inside the project folder")
			: null;
	};
	const looked = new Map<string, ReturnType<typeof look>>();
	/** What is wrong with the way `raw` is written or with where it leads; null when nothing is. Nothing is read. */
	const problem = (raw: string, from: string): ReturnType<typeof look> => {
		if (raw.length > MAX_PATH) return look(raw, from);
		const key = `${from}\0${raw}`;
		const known = looked.get(key);
		if (known !== undefined) return known;
		const found = look(raw, from);
		looked.set(key, found);
		return found;
	};
	return { count, problem, leadsOut, refusal: remembered(o.refusal) };
}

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
	/** Reads a compose file of the stack's folder; throws `StackFileRefused` for one neod may not read. */
	read: (path: string, max: number) => string | null;
	/** Why neod may not read what is at `path`, without reading it; null when it may, also when nothing is there. */
	refusal: (path: string) => string | null;
	/** Also refuse what is not there: before Compose, on the server that holds the files. */
	strict?: boolean;
}

/** The parts of a compose file whose entries name files (`jobs` and `pre_start`: newer Compose). */
type Section = "services" | "jobs";
const SECTIONS: Section[] = ["services", "jobs"];

/** An `include` as `composeYaml` lets it through. */
type Include =
	| string
	| {
			path: string | string[];
			env_file?: string | string[];
			project_directory?: string;
	  };

/** An `extends`, likewise. */
type Extends = string | { service: string; file?: string };

interface At {
	base: string;
	/** An `include` above brought env files: its variables are not the ones of the compose file. */
	hasEnv: boolean;
	depth: number;
	profiled: boolean;
	/**
	 * A file that is extended: the entry Compose takes from it. Compose follows the `include` of the compose file and of
	 * included files, not of these.
	 */
	extended?: { section: Section; name: string };
}

/** A compose file as read once. */
interface Read {
	docs: Obj[];
	folded: Set<string>;
}

export function composeRefs(o: RefsInput): ComposeRefs {
	const issues: ComposeIssue[] = [];
	const variables: VariableRef[] = [];
	const { count, problem, leadsOut, refusal } = placesOf(o);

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

	/** Whether neod may not read what is at `path` (and says so). */
	const refused = (path: string): boolean => {
		const why = refusal(path);
		if (why) issues.push(error(why));
		return why !== null;
	};

	/** A path without a variable, which Compose opens as it is written: where that is, null when it may not. */
	const opened = (
		raw: string,
		from: string,
		what: string,
		{
			kind = "file",
			optional = false,
			service = null,
		}: {
			kind?: "file" | "folder";
			optional?: boolean;
			service?: string | null;
		} = {},
	): string | null => {
		const refuse = (why: string, code: ComposeIssue["code"] = "env-file") => {
			issues.push(error(`${what} ${shown(raw)} ${why}`, code, null, service));
			return null;
		};
		const wrong = problem(raw, from);
		if (wrong) return refuse(wrong.why, wrong.code);
		const path = resolve(from, raw);
		if (refused(path)) return null;
		if (leadsOut(path)) return refuse("must be inside the project folder");
		if (o.strict && !optional && kindOf(path) !== kind)
			return refuse("is not there");
		return path;
	};

	/**
	 * A build's folder or Dockerfile: judged here as it is when it lies in the folder (it may lead away), with the model
	 * when written outside. False when it is too long to be judged at all, which is said.
	 */
	const inFolder = (
		raw: string,
		from: string,
		what: string,
		service: string,
	): boolean => {
		if (raw.length > MAX_PATH) {
			const why = `${what} ${shown(raw)} ${wrongText(raw)}`;
			issues.push(error(why, "env-file", null, service));
			return false;
		}
		if (raw.includes("$")) return true;
		count(raw.split("/").length - 1);
		const path = resolve(from, raw);
		if (isInside(resolve(o.projectDir), path)) refused(path);
		return true;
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
		let text: string | null;
		try {
			text = o.read(file, MAX_YAML);
		} catch (caught) {
			if (!(caught instanceof StackFileRefused)) throw caught;
			issues.push(error(caught.message));
			return null;
		}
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
					yaml.code ?? "syntax",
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

	const include = (item: Include, at: At) => {
		const given = typeof item === "string" ? { path: item } : item;
		const own = given.project_directory;
		const envs = each(given.env_file) as string[];
		// Compose takes these from neod's own folder when the file that names them was itself included
		if (at.depth > 0 && (own !== undefined || envs.length > 0)) {
			issues.push(
				error(
					"an include inside an included file has an env_file or project_directory, which neod cannot judge: move that include to the compose file",
				),
			);
			return;
		}
		const found = (each(given.path) as string[]).map((path) => {
			count();
			return opened(path, at.base, "the include");
		});
		// the folder of the included files: the one named, else the folder of the first of them
		const folder =
			own !== undefined
				? opened(own, at.base, "the include project_directory", {
						kind: "folder",
					})
				: found[0]
					? dirname(found[0])
					: null;
		if (folder === null) return;
		for (const env of envs) {
			count();
			opened(env, at.base, "the include env_file");
		}
		const dotenv = resolve(folder, ".env");
		const beside = envs.length === 0 && !refused(dotenv);
		for (const file of found)
			if (file)
				walk(file, {
					base: folder,
					hasEnv:
						at.hasEnv ||
						envs.length > 0 ||
						(beside && kindOf(dotenv) === "file"),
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
		const ext = svc.extends as Extends | undefined;
		if (typeof ext === "object" && ext.file !== undefined) {
			const file = opened(ext.file, at.base, "the extends file");
			if (file)
				walk(file, {
					base: dirname(file),
					hasEnv: at.hasEnv,
					depth: at.depth + 1,
					profiled,
					extended: { section, name: ext.service },
				});
		}
		const hooks = each(svc.pre_start);
		if (!hooks.every(isObj)) cannot("pre_start");
		for (const spec of [svc, ...hooks.filter(isObj)])
			for (const key of ["env_file", "label_file"] as const)
				for (const item of each(spec[key])) {
					count();
					const long = key === "env_file" && isObj(item) ? item : null;
					const value = long ? long.path : item;
					if (typeof value !== "string") {
						cannot(key);
						continue;
					}
					const optional =
						profiled || long?.required === false || long?.required === "false";
					const variable = value.includes("$");
					const why = folded.has(value)
						? "is written over more than one line: write it on one"
						: (wrongText(value) ??
							(variable && at.hasEnv
								? "holds a variable in a file that is included with an env file: Compose fills it in with other values than neod can check. Write the path"
								: null));
					if (why)
						issues.push(
							error(
								`the ${key} of service ${service} (${shown(value)}) ${why}`,
								"env-file",
								null,
								name,
							),
						);
					else if (variable)
						variables.push({
							key,
							value,
							base: at.base,
							optional,
							service: name,
						});
					else
						opened(value, at.base, `the ${key}`, { optional, service: name });
				}
		const build =
			typeof svc.build === "string" ? { context: svc.build } : svc.build;
		if (!isObj(build)) return;
		const context = typeof build.context === "string" ? build.context : ".";
		if (!isLocalContext(context)) return;
		if (!inFolder(context, at.base, "the build folder", name)) return;
		if (build.dockerfile_inline === undefined)
			inFolder(
				typeof build.dockerfile === "string" ? build.dockerfile : "Dockerfile",
				resolve(at.base, context),
				"the Dockerfile",
				name,
			);
	};

	/** The entries of one part of a file; none when it is not written as one. */
	const entriesOf = (file: string, doc: Obj, section: Section): Obj => {
		const entries = doc[section] ?? {};
		if (isObj(entries)) return entries;
		shape(file);
		return {};
	};

	const judge = (
		file: string,
		section: Section,
		name: string,
		value: unknown,
		at: At,
		folded: Set<string>,
	) => {
		count();
		if (value === null || value === undefined) return;
		if (!isObj(value)) shape(file);
		else entry(section, name, value, at, folded);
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
			if (docs.length > 1) {
				issues.push(
					error(
						`neod does not read ${named(file)}: a file that others extend has to be one document. Take the --- lines away and write it as one`,
					),
				);
				return;
			}
			const { section } = at.extended;
			const entries = entriesOf(file, docs[0] ?? {}, section);
			// the entry that is named, and what it extends in the same file
			let name: string | undefined = at.extended.name;
			while (
				name !== undefined &&
				once("entry", name, file, at.base, at.hasEnv, section, at.profiled)
			) {
				if (!Object.hasOwn(entries, name)) {
					issues.push(
						error(
							`an extends names the service ${shown(name)}, which is not in ${named(file)}: write the name of one that is`,
						),
					);
					return;
				}
				const value = entries[name];
				judge(file, section, name, value, at, folded);
				const ext = (isObj(value) ? value.extends : undefined) as
					| Extends
					| undefined;
				name =
					typeof ext === "object"
						? ext.file === undefined
							? ext.service
							: undefined
						: ext;
			}
			return;
		}
		if (!once("file", file, at.base, at.hasEnv)) return;
		for (const doc of docs) {
			count();
			for (const item of each(doc.include)) include(item as Include, at);
			for (const section of SECTIONS)
				for (const [name, value] of Object.entries(
					entriesOf(file, doc, section),
				))
					judge(file, section, name, value, at, folded);
		}
	};

	bounded(issues, () =>
		walk(o.composeFile, {
			base: o.base,
			hasEnv: false,
			depth: 0,
			profiled: false,
		}),
	);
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
	o: Pick<RefsInput, "base" | "projectDir" | "also" | "refusal">,
): ComposeIssue[] {
	const { problem, leadsOut, refusal } = placesOf(o);
	const asCompose = (value: string, from: string) =>
		isAbsolute(value) ? value : resolve(from, value);
	const expected = new Set(variables.map((v) => asCompose(v.value, v.base)));
	const out: ComposeIssue[] = [];
	bounded(out, () => {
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
			const wrong = problem(path, o.base);
			if (wrong) {
				refuse(`${shown(file)} ${wrong.why}`);
				continue;
			}
			const unread = refusal(path);
			if (unread) out.push(error(unread));
			else if (leadsOut(path))
				refuse(`${shown(file)} must be inside the project folder`);
		}
	});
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
		refusal: RefsInput["refusal"];
	} & Folders,
): Promise<ComposeIssue[]> {
	if (o.variables.length === 0) return [];
	const { problem, leadsOut, refusal } = placesOf(o);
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
		} catch (error) {
			// Compose was not let run, or not let open a file: that says nothing about the variable
			if (isWallError(error)) throw error;
			values = undefined;
		}
		bounded(out, () => {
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
				if (problem(value, ref.base)) {
					refuse(away);
					continue;
				}
				const path = resolve(ref.base, value);
				if (refusal(path))
					refuse(
						"is not a plain file neod may read once filled in: put a plain file in the stack's folder",
					);
				else if (leadsOut(path)) refuse(away);
				else if (!ref.optional && kindOf(path) !== "file")
					refuse("names no file once filled in");
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return out;
}
