// What Compose opens while it loads a stack's compose file, judged before it does: the files `include` and `extends` name,
// the `.env` of an included file, `env_file`, `label_file` and what a build reads. Only as much of the YAML is read here as
// it takes to know which files those are, and what neod cannot tell is refused, never passed on. A path with a variable is
// filled in by Compose itself (`variableRefIssues`).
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
import { isPair, isScalar, parseAllDocuments, visit } from "yaml";
import { writeFileAtomic } from "./compose-file.js";
import { isInside } from "./layout.js";
import { envFilesOf, isLocalContext, realPath, refusedEither } from "./risk.js";
import { MAX_STACK_FILE, StackFileRefused } from "./stack-file.js";

/**
 * A file neod reads as YAML, in the server process: the largest app template of the public stores is 149 kB, the editor
 * takes 256 kB, and a file of this size made to be slow takes neod about two seconds.
 */
export const MAX_YAML = 512 * 1024;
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
	/** The env files of the `include`s above it, the weakest first. */
	envFiles: string[];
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

// ---- the YAML ----

/** Line breaks only Compose's parser takes for one, and encodings only it decodes: the two would read different files. */
const READ_DIFFERENTLY = /[\0\u0085\u2028\u2029]|(?!^)\uFEFF|^\uFFFD/;
const PLAIN_TAG = /^tag:yaml\.org,2002:(?:str|int|float|bool|null|map|seq)$/;
/** The keys of a service under which `!reset` and `!override` cannot change which file is read. */
const OVERRIDABLE = new Set(
	`cap_add cap_drop command configs depends_on deploy devices dns entrypoint environment expose extra_hosts healthcheck
	image labels networks ports restart secrets volumes`.split(/\s+/),
);

type Yaml = { docs: unknown[] } | { why: string; line: number | null };

function yamlDocuments(text: string): Yaml {
	if (READ_DIFFERENTLY.test(text))
		return {
			why: "it holds an unusual line break or is not UTF-8. Save it as plain UTF-8 text",
			line: null,
		};
	const plain = text.replace(/\r\n?/g, "\n");
	try {
		// (no duplicate-key check: it is quadratic, and Compose refuses a duplicate itself)
		const parsed = parseAllDocuments(plain, {
			merge: true,
			uniqueKeys: false,
			prettyErrors: false,
		});
		const docs: unknown[] = [];
		for (const doc of Array.isArray(parsed) ? parsed : []) {
			const broken = doc.errors[0];
			if (broken) {
				const line = plain.slice(0, broken.pos[0]).split("\n").length;
				return {
					why: `it is not YAML neod can read (line ${line}). Fix that line`,
					line,
				};
			}
			let odd = false;
			visit(doc, {
				Node(_key, node, path) {
					const { tag, anchor } = node as { tag?: string; anchor?: string };
					if (!tag || PLAIN_TAG.test(tag)) return undefined;
					const parent = path.at(-1);
					if (
						(tag === "!reset" || tag === "!override") &&
						!anchor &&
						isPair(parent) &&
						parent.value === node &&
						isScalar(parent.key) &&
						OVERRIDABLE.has(String(parent.key.value))
					)
						return undefined;
					odd = true;
					return visit.BREAK;
				},
			});
			if (odd)
				return {
					why: "it uses a YAML tag neod does not judge. Take the tag away",
					line: null,
				};
			docs.push(doc.toJS({ maxAliasCount: 1000 }));
		}
		return { docs };
	} catch {
		return {
			why: "it is not YAML neod can read (an alias to nothing, or too many). Fix the aliases",
			line: null,
		};
	}
}

// ---- one path ----

/** `include` and `extends.file` forms Compose fetches: a URL, `github.com/...`, `user@host:path`. */
const REMOTE = /^(?:[a-z][a-z0-9+.-]*:\/\/|github\.com\/|[\w.-]+@[\w.-]+:)/i;

/** What is wrong with the way `raw` is written or with where it leads; null when nothing is. Nothing is read. */
function placeProblem(
	raw: string,
	from: string,
	projectDir: string,
): { why: string; code: ComposeIssue["code"] } | null {
	const env = (why: string) => ({ why, code: "env-file" as const });
	if (raw === "") return env("names nothing");
	if (raw.startsWith("~"))
		return env(
			"starts with ~, which Compose takes as its own home folder: write the path",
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
	const project = realPath(projectDir);
	if (
		!isInside(resolve(projectDir), path) &&
		!isInside(project, realPath(path))
	)
		return env("must be inside the project folder");
	return null;
}

const leadsOut = (path: string, projectDir: string): boolean =>
	!isInside(realPath(projectDir), realPath(path));

const kindOf = (path: string): "file" | "folder" | null => {
	try {
		const info = statSync(path);
		return info.isDirectory() ? "folder" : info.isFile() ? "file" : null;
	} catch {
		return null;
	}
};

// ---- the walk ----

export interface RefsInput {
	composeFile: string;
	/** Where Compose takes the relative paths of the compose file from: its project directory. */
	base: string;
	projectDir: string;
	/** Reads a file of the stack's folder; throws `StackFileRefused` for one neod may not read. */
	read: (path: string, max: number) => string | null;
	/** Also refuse what is not there: before Compose, on the server that holds the files. */
	strict?: boolean;
}

/** The parts of a compose file whose entries name files (`jobs` and `pre_start`: newer Compose). */
type Section = "services" | "jobs";
const SECTIONS: Section[] = ["services", "jobs"];

interface At {
	file: string;
	base: string;
	envFiles: string[];
	depth: number;
	/** The entries of an extended file that are taken; everything when absent. */
	only?: { section: Section; names: Set<string> };
	/** Compose follows the `include` of the compose file and of included files, not of extended ones. */
	includes: boolean;
	profiled: boolean;
}

export function composeRefs(o: RefsInput): ComposeRefs {
	const issues: ComposeIssue[] = [];
	const variables: VariableRef[] = [];
	const seen = new Set<string>();
	let total = 0;

	const named = (path: string) =>
		JSON.stringify(
			isInside(o.projectDir, path)
				? relative(resolve(o.projectDir), resolve(path))
				: basename(path),
		)
			.slice(1, -1)
			.slice(0, 200);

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

	/** A path of `include` or `extends`: where Compose will find it, null when it may not. */
	const followed = (
		raw: unknown,
		from: string,
		what: string,
		kind: "file" | "folder",
	): string | null => {
		const refuse = (why: string, code: ComposeIssue["code"] = "env-file") => {
			issues.push(error(`${what} ${why}`, code));
			return null;
		};
		if (typeof raw !== "string") return refuse("is not a path");
		if (REMOTE.test(raw))
			return refuse(
				`${raw} is fetched from the network, which neod does not do: put the file in the stack's folder`,
			);
		// a value Compose fills in from the project's own `.env` (which a container can write) cannot be judged here
		if (raw.includes("$"))
			return refuse(
				`${raw} holds a variable and cannot be checked: write the path`,
			);
		const problem = placeProblem(raw, from, o.projectDir);
		if (problem) return refuse(`${raw} ${problem.why}`, problem.code);
		const path = resolve(from, raw);
		if (leadsOut(path, o.projectDir))
			return refuse(`${raw} must be inside the project folder`);
		if (o.strict && kindOf(path) !== kind) {
			// (a pipe says that it is one; reading says it)
			if (kind === "file" && judged(path, MAX_YAML).refused) return null;
			return refuse(`${raw} is not there`);
		}
		return path;
	};

	/** A literal `env_file`, `label_file` or include `env_file`, which Compose opens as it is. */
	const opened = (
		raw: string,
		from: string,
		what: string,
		optional: boolean,
		service: string | null = null,
	): string | null => {
		const refuse = (why: string, code: ComposeIssue["code"] = "env-file") => {
			issues.push(error(`${what} ${raw} ${why}`, code, null, service));
			return null;
		};
		const problem = placeProblem(raw, from, o.projectDir);
		if (problem) return refuse(problem.why, problem.code);
		const path = resolve(from, raw);
		if (judged(path, MAX_STACK_FILE).refused) return null;
		if (leadsOut(path, o.projectDir))
			return refuse("must be inside the project folder");
		if (o.strict && !optional && kindOf(path) !== "file")
			return refuse("is not there");
		return path;
	};

	/** Read as it is when it lies in the folder (it may lead away); one written outside is judged with the model. */
	const inFolder = (raw: string, from: string) => {
		const path = resolve(from, raw);
		if (!raw.includes("$") && isInside(resolve(o.projectDir), path))
			judged(path, MAX_STACK_FILE);
	};

	const include = (item: unknown, at: At) => {
		const given = typeof item === "string" ? { path: item } : item;
		if (!isObj(given) || each(given.path).length === 0) {
			issues.push(error("neod cannot read an include: write it as a path"));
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
					`an include inside an included file names ${relativeNested} as its env_file or project_directory, which neod cannot judge: move that include to the compose file`,
				),
			);
			return;
		}
		const found = paths.map((p) => followed(p, at.base, "the include", "file"));
		// the folder of the included files: the one named, else the folder of the first of them
		const folder =
			own !== undefined && own !== null
				? followed(own, at.base, "the include project_directory", "folder")
				: found[0]
					? dirname(found[0])
					: null;
		if (folder === null) return;
		const list: string[] = [];
		if (envs.length === 0) {
			const dotenv = resolve(folder, ".env");
			judged(dotenv, MAX_STACK_FILE);
			if (kindOf(dotenv) === "file") list.push(dotenv);
		} else
			for (const env of envs) {
				if (typeof env !== "string" || env.includes("$")) {
					issues.push(
						error(
							`the include env_file ${String(env)} holds a variable and cannot be checked: write the path`,
						),
					);
					continue;
				}
				const path = opened(env, at.base, "the include env_file", false);
				if (path) list.push(path);
			}
		for (const file of found)
			if (file)
				walk({
					file,
					base: folder,
					envFiles: [...list, ...at.envFiles],
					depth: at.depth + 1,
					includes: true,
					profiled: at.profiled,
				});
	};

	const entry = (section: Section, name: string, svc: Obj, at: At) => {
		// (a job is run by hand: `up` opens nothing of it that is not there)
		const profiled =
			at.profiled || section === "jobs" || each(svc.profiles).length > 0;
		const cannot = (key: string) =>
			issues.push(
				error(`neod cannot read the ${key} of service ${name}: write it out`),
			);
		const ext = svc.extends;
		if (ext !== undefined && ext !== null && typeof ext !== "string") {
			if (!isObj(ext)) cannot("extends");
			else if (ext.file !== undefined && ext.file !== null) {
				const file = followed(ext.file, at.base, "the extends file", "file");
				const taken = ext.service;
				if (file)
					walk({
						file,
						base: dirname(file),
						envFiles: at.envFiles,
						depth: at.depth + 1,
						...(typeof taken === "string" && !taken.includes("$")
							? { only: { section, names: new Set([taken]) } }
							: {}),
						includes: false,
						profiled,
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
					if (value.includes("$"))
						variables.push({
							key,
							value,
							base: at.base,
							envFiles: at.envFiles,
							optional,
							service: name,
						});
					else opened(value, at.base, `the ${key}`, optional, name);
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

	/** The entries of an extended file that are merged: the one named and what it extends in the same file. */
	const taken = (only: Set<string>, maps: Obj[]): Set<string> | undefined => {
		const out = new Set(only);
		for (const name of out) {
			const found = maps.filter((services) => Object.hasOwn(services, name));
			if (found.length === 0) return undefined;
			for (const services of found) {
				const svc = services[name];
				const ext = isObj(svc) ? svc.extends : undefined;
				const next =
					typeof ext === "string"
						? ext
						: isObj(ext) && (ext.file === undefined || ext.file === null)
							? ext.service
							: undefined;
				if (typeof next !== "string") continue;
				if (next.includes("$")) return undefined;
				out.add(next);
			}
		}
		return out;
	};

	const walk = (at: At) => {
		const key = JSON.stringify([
			at.file,
			at.base,
			at.envFiles,
			at.only ? [at.only.section, ...[...at.only.names].sort()] : null,
			at.includes,
		]);
		if (seen.has(key)) return;
		if (at.depth > MAX_DEPTH || seen.size >= MAX_FILES) {
			issues.push(
				error(
					`include and extends go further than neod follows (${MAX_DEPTH} files deep, ${MAX_FILES} in all): put the files together`,
				),
			);
			return;
		}
		seen.add(key);
		const { text } = judged(at.file, MAX_YAML);
		if (text === null) return;
		total += Buffer.byteLength(text);
		if (total > MAX_YAML_ALL) {
			issues.push(
				error(
					"neod does not read the compose files of this stack: together they are larger than 1 MB. Make them smaller",
				),
			);
			return;
		}
		const yaml = yamlDocuments(text);
		if ("why" in yaml) {
			issues.push(
				error(
					`neod does not read ${named(at.file)}: ${yaml.why}`,
					"syntax",
					yaml.line,
				),
			);
			return;
		}
		const shape = () =>
			issues.push(
				error(
					`neod does not read ${named(at.file)}: it is not written as a compose file is`,
				),
			);
		const docs: Obj[] = [];
		for (const doc of yaml.docs) {
			if (doc === null || doc === undefined) continue;
			if (!isObj(doc)) shape();
			else docs.push(doc);
		}
		const only =
			at.only &&
			taken(
				at.only.names,
				docs.map((doc) => doc[at.only?.section ?? "services"]).filter(isObj),
			);
		for (const doc of docs) {
			if (at.includes && doc.include !== undefined && doc.include !== null) {
				if (!Array.isArray(doc.include)) shape();
				else for (const item of doc.include) include(item, at);
			}
			// (an extended file gives entries of one part only)
			for (const section of at.only ? [at.only.section] : SECTIONS) {
				const entries = doc[section];
				if (entries === undefined || entries === null) continue;
				if (!isObj(entries)) {
					shape();
					continue;
				}
				for (const [name, value] of Object.entries(entries)) {
					if ((only && !only.has(name)) || value === null) continue;
					if (!isObj(value)) shape();
					else entry(section, name, value, at);
				}
			}
		}
	};

	walk({
		file: o.composeFile,
		base: o.base,
		envFiles: [],
		depth: 0,
		includes: true,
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
		`neod does not take the ${key} of ${of}: ${why}`,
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
	o: Pick<RefsInput, "base" | "projectDir" | "read">,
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
		const problem = placeProblem(path, o.base, o.projectDir);
		if (problem) {
			refuse(`${file} ${problem.why}`);
			continue;
		}
		try {
			o.read(path, MAX_STACK_FILE);
		} catch (caught) {
			if (!(caught instanceof StackFileRefused)) throw caught;
			out.push(error(caught.message));
			continue;
		}
		if (leadsOut(path, o.projectDir))
			refuse(`${file} must be inside the project folder`);
	}
	return out;
}

/**
 * The paths with a variable, filled in by Compose itself and judged before it opens one: a file of neod's own that holds
 * nothing but those texts, with the stack's variables. What a path stands for may be a secret, so no sentence holds it.
 */
export async function variableRefIssues(o: {
	variables: VariableRef[];
	compose: Pick<DockerDriver["compose"], "config">;
	project: ComposeProject;
	/** A private folder of neod's. */
	work: string;
	projectDir: string;
	read: RefsInput["read"];
}): Promise<ComposeIssue[]> {
	if (o.variables.length === 0) return [];
	const groups = new Map<string, VariableRef[]>();
	for (const ref of o.variables) {
		const key = JSON.stringify(ref.envFiles);
		groups.set(key, [...(groups.get(key) ?? []), ref]);
	}
	mkdirSync(o.work, { recursive: true, mode: 0o700 });
	const dir = mkdtempSync(join(o.work, "paths-"));
	const out: ComposeIssue[] = [];
	try {
		let n = 0;
		for (const refs of groups.values()) {
			const file = join(dir, `${n++}.json`);
			writeFileAtomic(
				file,
				JSON.stringify({
					services: { neod: { image: "neod" } },
					"x-neod-paths": refs.map((r) => r.value),
				}),
				{ mode: 0o600 },
			);
			let values: unknown;
			try {
				const { model } = await o.compose.config(
					{
						...o.project,
						files: [file],
						envFiles: [...(refs[0]?.envFiles ?? []), ...o.project.envFiles],
					},
					{ interpolate: true },
				);
				values = (model as unknown as Obj)["x-neod-paths"];
			} catch {
				values = undefined;
			}
			for (const [i, ref] of refs.entries()) {
				const answer = Array.isArray(values) ? values[i] : undefined;
				const refuse = (why: string) =>
					out.push(
						unjudged(
							ref.key,
							`service ${ref.service}`,
							`${ref.value} ${why}`,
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
				const away =
					"does not stay inside the project folder once filled in: name a file in the stack's folder";
				if (placeProblem(value, ref.base, o.projectDir)) {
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
				if (leadsOut(path, o.projectDir)) refuse(away);
				else if (!ref.optional && kindOf(path) !== "file")
					refuse("names no file once filled in");
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return out;
}
