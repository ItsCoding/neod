import { isAbsolute, join, resolve } from "node:path";
import { NeoError } from "@neo/shared";
import { parseDocument, visit } from "yaml";
import type { ComposeModel } from "../ports.js";

// The mock's stand-in for `docker compose config --format json`: it reads the project's files with the `yaml` library,
// merges them like Compose does (maps recursively, `ports` appended, `volumes` by target, `!reset` and `!override`
// honoured) and normalises the parts the server analyses (environment, ports, volumes, networks, relative paths). It
// is an approximation: the real driver's captured fixtures are the reference for the shapes.

const TAGGED = "\u0000neo-tag";

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);

interface Tagged {
	[TAGGED]: "reset" | "override";
	value: unknown;
}
const isTagged = (value: unknown): value is Tagged =>
	isObj(value) && TAGGED in value;

/** Parses one compose file; `!reset` and `!override` tags become markers that `mergeCompose` honours. */
export function parseComposeText(text: string, fileName: string): Obj {
	const doc = parseDocument(text, { merge: true });
	const first = doc.errors[0];
	if (first) {
		const line = first.linePos?.[0]?.line;
		const message = first.message.split("\n")[0] ?? "invalid YAML";
		throw new NeoError(
			"INVALID",
			`yaml: ${fileName}${line ? `: line ${line}` : ""}: ${message}`,
		);
	}
	visit(doc, {
		Node(_key, node) {
			const tag = (node as { tag?: string }).tag;
			if (tag === "!reset" || tag === "!override") {
				(node as { tag?: string }).tag = undefined;
				return doc.createNode({
					[TAGGED]: tag.slice(1),
					value: node,
				});
			}
			return undefined;
		},
	});
	const value = doc.toJS({ maxAliasCount: 1000 }) as unknown;
	if (value === null || value === undefined) return {};
	if (!isObj(value))
		throw new NeoError(
			"INVALID",
			`yaml: ${fileName}: the top level must be a mapping`,
		);
	return value;
}

// ---- normalisation ----

function stringify(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value;
	return String(value);
}

/** `["A=1", "B"]` or `{ A: 1 }` to `{ A: "1" }`; a bare list entry keeps `null` (taken from the environment). */
function keyValues(value: unknown): Record<string, string | null> {
	if (Array.isArray(value)) {
		const out: Record<string, string | null> = {};
		for (const item of value) {
			const text = stringify(item);
			const eq = text.indexOf("=");
			if (eq === -1) out[text] = null;
			else out[text.slice(0, eq)] = text.slice(eq + 1);
		}
		return out;
	}
	if (isObj(value)) {
		const out: Record<string, string | null> = {};
		for (const [k, v] of Object.entries(value))
			out[k] = v === null || v === undefined ? null : stringify(v);
		return out;
	}
	return {};
}

function normalisePort(entry: unknown): Obj {
	if (isObj(entry)) {
		const out: Obj = { mode: "ingress", protocol: "tcp", ...entry };
		if (out.target !== undefined) out.target = Number(out.target);
		if (out.published !== undefined) out.published = stringify(out.published);
		return out;
	}
	let text = stringify(entry);
	let protocol = "tcp";
	const slash = text.lastIndexOf("/");
	if (slash !== -1) {
		protocol = text.slice(slash + 1);
		text = text.slice(0, slash);
	}
	// 1.2.3.4:80:8080 | 80:8080 | 8080 | [::1]:80:8080
	const parts = text.match(
		/^(?:(\[[^\]]+\]|[^:]+):)?(?:([0-9-]*):)?([0-9-]+)$/,
	);
	const out: Obj = {
		mode: "ingress",
		protocol,
		target: Number(parts?.[3] ?? text),
	};
	if (parts?.[1]) out.host_ip = parts[1].replace(/^\[|\]$/g, "");
	if (parts?.[2]) out.published = parts[2];
	return out;
}

function normaliseVolume(entry: unknown, projectDir: string): Obj {
	if (isObj(entry)) {
		const out: Obj = { ...entry };
		if (
			out.type === "bind" &&
			typeof out.source === "string" &&
			!isAbsolute(out.source)
		)
			out.source = resolve(projectDir, out.source);
		return out;
	}
	const text = stringify(entry);
	const parts = text.split(":");
	const source = parts.length > 1 ? parts[0] : undefined;
	const target = parts.length > 1 ? parts[1] : parts[0];
	const mode = parts[2];
	const out: Obj = { target };
	if (source === undefined) {
		out.type = "volume";
	} else if (
		source.startsWith("/") ||
		source.startsWith(".") ||
		source.startsWith("~")
	) {
		out.type = "bind";
		out.source = isAbsolute(source) ? source : resolve(projectDir, source);
		out.bind = { create_host_path: true };
	} else {
		out.type = "volume";
		out.source = source;
		out.volume = {};
	}
	if (mode?.split(",").includes("ro")) out.read_only = true;
	return out;
}

function normaliseService(service: Obj, projectDir: string): Obj {
	const out: Obj = { ...service };
	const under = (value: unknown, fn: (v: unknown) => unknown): unknown =>
		isTagged(value) ? { ...value, value: fn(value.value) } : fn(value);
	if ("environment" in out) out.environment = under(out.environment, keyValues);
	if ("labels" in out) out.labels = under(out.labels, keyValues);
	if ("networks" in out)
		out.networks = under(out.networks, (v) =>
			Array.isArray(v)
				? Object.fromEntries(v.map((n) => [stringify(n), null]))
				: v,
		);
	if ("ports" in out)
		out.ports = under(out.ports, (v) =>
			Array.isArray(v) ? v.map(normalisePort) : v,
		);
	if ("volumes" in out)
		out.volumes = under(out.volumes, (v) =>
			Array.isArray(v) ? v.map((e) => normaliseVolume(e, projectDir)) : v,
		);
	if (out.env_file !== undefined) {
		const list = Array.isArray(out.env_file) ? out.env_file : [out.env_file];
		out.env_file = list.map((f) => {
			const path = isObj(f) ? stringify(f.path) : stringify(f);
			return {
				path: isAbsolute(path) ? path : resolve(projectDir, path),
				required: true,
			};
		});
	}
	if (isObj(out.build) || typeof out.build === "string") {
		const build: Obj =
			typeof out.build === "string" ? { context: out.build } : { ...out.build };
		const context = stringify(build.context ?? ".");
		build.context = isAbsolute(context)
			? context
			: resolve(projectDir, context);
		out.build = build;
	}
	return out;
}

function normaliseFile(raw: Obj, projectDir: string): Obj {
	const out: Obj = { ...raw };
	if (isObj(out.services)) {
		const services: Obj = {};
		for (const [name, service] of Object.entries(out.services)) {
			services[name] = isTagged(service)
				? service
				: normaliseService(isObj(service) ? service : {}, projectDir);
		}
		out.services = services;
	}
	return out;
}

/**
 * The keys of every map in order, as `config --format json` prints them: Compose writes the project and its maps (services,
 * environment, labels, networks) from Go maps, which come out sorted. (The fields of one service or volume are in the order
 * of Compose's structs, which differs between its versions; nothing may depend on it.)
 */
function sortedKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortedKeys);
	if (!isObj(value)) return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, sortedKeys(value[key])]),
	);
}

// ---- merge ----

/** Resolves the markers inside a value that is not merged with anything: `!reset` empties, `!override` unwraps. */
function strip(value: unknown): unknown {
	if (isTagged(value)) {
		if (value[TAGGED] === "override") return strip(value.value);
		if (Array.isArray(value.value)) return [];
		if (isObj(value.value)) return {};
		return undefined;
	}
	if (Array.isArray(value)) return value.map(strip);
	if (isObj(value)) {
		const out: Obj = {};
		for (const [k, v] of Object.entries(value)) {
			const s = strip(v);
			if (s !== undefined) out[k] = s;
		}
		return out;
	}
	return value;
}

function mergeValue(base: unknown, over: unknown, key: string): unknown {
	if (isTagged(over)) return strip(over);
	if (isObj(base) && isObj(over)) return mergeObjects(base, over);
	if (Array.isArray(base) && Array.isArray(over)) {
		if (key === "ports") {
			const seen = new Set<string>();
			return [...base, ...over].filter((p) => {
				const id = JSON.stringify([
					(p as Obj).target,
					(p as Obj).published,
					(p as Obj).host_ip,
					(p as Obj).protocol,
				]);
				if (seen.has(id)) return false;
				seen.add(id);
				return true;
			});
		}
		if (key === "volumes") {
			const byTarget = new Map<string, unknown>();
			for (const v of [...base, ...over])
				byTarget.set(stringify((v as Obj).target), v);
			return [...byTarget.values()];
		}
		if (
			["expose", "dns", "dns_search", "tmpfs", "external_links"].includes(key)
		)
			return [...new Set([...base, ...over])];
	}
	return strip(over);
}

function mergeObjects(base: Obj, over: Obj): Obj {
	const out: Obj = { ...base };
	for (const [key, value] of Object.entries(over)) {
		const merged = mergeValue(base[key], value, key);
		if (merged === undefined) delete out[key];
		else out[key] = merged;
	}
	return out;
}

/** Merges the files in order (later wins) and strips the markers. */
export function mergeCompose(files: Obj[]): Obj {
	let merged: Obj = {};
	for (const file of files) merged = mergeObjects(merged, file);
	return merged;
}

// ---- interpolation ----

export interface InterpolationResult {
	warnings: string[];
}

/**
 * `$VAR`, `${VAR}`, `${VAR:-d}`, `${VAR-d}`, `${VAR:?e}`, `${VAR?e}`, `$$`. An unset variable becomes empty and
 * is reported once, like Compose's "The "X" variable is not set. Defaulting to a blank string."
 */
export function interpolate(
	text: string,
	env: Record<string, string>,
	warnings: string[],
): string {
	return text.replace(
		/\$(\$|([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([^}]*))?\})/g,
		(
			_all,
			token: string,
			bare?: string,
			braced?: string,
			op?: string,
			arg?: string,
		) => {
			if (token === "$") return "$";
			const name = bare ?? (braced as string);
			const value = env[name];
			const set = value !== undefined;
			const empty = value === undefined || value === "";
			if (op === ":-") return empty ? (arg ?? "") : (value as string);
			if (op === "-") return set ? (value as string) : (arg ?? "");
			if (op === ":?" || op === "?") {
				if (op === ":?" ? empty : !set)
					throw new NeoError(
						"INVALID",
						`required variable ${name} is missing a value: ${arg ?? ""}`,
					);
				return value as string;
			}
			if (!set) {
				const warning = `The "${name}" variable is not set. Defaulting to a blank string.`;
				if (!warnings.includes(warning)) warnings.push(warning);
				return "";
			}
			return value;
		},
	);
}

function interpolateDeep(
	value: unknown,
	env: Record<string, string>,
	warnings: string[],
): unknown {
	if (typeof value === "string") return interpolate(value, env, warnings);
	if (Array.isArray(value))
		return value.map((v) => interpolateDeep(v, env, warnings));
	if (isObj(value)) {
		const out: Obj = {};
		for (const [k, v] of Object.entries(value))
			out[k] = interpolateDeep(v, env, warnings);
		return out;
	}
	return value;
}

/** A `.env` file: `KEY=value` lines, `#` comments, optional quotes. */
export function parseDotenv(text: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of text.split(/\r?\n/)) {
		const match =
			/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
		if (!match) continue;
		let value = (match[2] as string).trim();
		const quote = value[0];
		if (
			(quote === '"' || quote === "'") &&
			value.endsWith(quote) &&
			value.length >= 2
		) {
			value = value.slice(1, -1);
			if (quote === '"')
				value = value.replace(/\\n/g, "\n").replace(/\\"/g, '"');
		} else {
			value = value.replace(/\s+#.*$/, "");
		}
		out[match[1] as string] = value;
	}
	return out;
}

/** Builds the model from already-read file texts (the mock reads them from disk). */
export function buildModel(input: {
	name: string;
	directory: string;
	files: { name: string; text: string }[];
	envFiles: string[];
	interpolate: boolean;
}): { model: ComposeModel; warnings: string[] } {
	const warnings: string[] = [];
	const env: Record<string, string> = {};
	for (const text of input.envFiles) Object.assign(env, parseDotenv(text));
	const parsed = input.files.map((f) =>
		normaliseFile(parseComposeText(f.text, f.name), input.directory),
	);
	let merged = mergeCompose(parsed);
	if (input.interpolate) merged = interpolateDeep(merged, env, warnings) as Obj;
	const services = isObj(merged.services) ? merged.services : {};
	for (const [name, service] of Object.entries(services)) {
		if (
			!isObj(service) ||
			(service.image === undefined && service.build === undefined)
		)
			throw new NeoError(
				"INVALID",
				`service "${name}" has neither an image nor a build context specified: invalid compose project`,
			);
	}
	const model = sortedKeys({
		...merged,
		name: input.name,
		services,
	}) as ComposeModel;
	return { model, warnings };
}

/** The absolute path of a project file (`-f` entries may be relative to the project directory). */
export const projectFile = (directory: string, file: string): string =>
	isAbsolute(file) ? file : join(directory, file);
