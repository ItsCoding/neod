// One Coolify template to neo's manifest. The file is untrusted data: nothing of it is run, names are checked before
// they become keys, the YAML parser's alias limit is on, and whatever goes wrong the answer is a skip, never a throw.

import { createHash } from "node:crypto";
import {
	type CatalogApp,
	type CatalogFolder,
	ComposeText,
	EnvKey,
	SECRET_KEY_RE,
	ServiceName,
} from "@neo/shared";
import { isScalar, parseDocument, stringify, visit } from "yaml";
import { isAddressKind, kindOf } from "./generate.js";
import { isPlaceholder } from "./placeholders.js";
import {
	askPlaceholderDefaults,
	NEEDED,
	type Reference,
	referencesOf,
	VariableLimit,
} from "./variables.js";

/** Stored with every app; a change of the rules converts a template differently. */
export const CONVERTER_VERSION = 11;

/**
 * A LinuxServer KasmVNC/Selkies desktop shows its whole desktop on port 3000/3001 and has no login of its own. Its image is
 * recognised by the repository part of the reference, whatever the registry (`docker.io/`, `lscr.io/`, `quay.io/linuxserver.io/`,
 * `host:5000/`), the tag, the digest and the case.
 */
const LINUXSERVER_REPOSITORY = /^linuxserver(?:\.io)?\//i;
const DESKTOP_PORTS = [3000, 3001];

/**
 * The repository of an image reference without registry, tag and digest. A variable that has a default
 * (`${IMAGE:-lscr.io/linuxserver/firefox}`) is read as its default; a variable in a tag (`umami:${VERSION:-latest}`) is
 * dropped with the tag. Null when the repository itself is a variable that cannot be read.
 */
function repositoryOf(image: string): string | null {
	let text = image.trim();
	const whole = /^\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}(.*)$/.exec(text);
	if (whole) text = (whole[1] ?? "") + (whole[2] ?? "");
	const digest = text.indexOf("@");
	if (digest >= 0) text = text.slice(0, digest);
	text = text.replace(
		/:(?:[A-Za-z0-9_.-]+|\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*)$/,
		"",
	);
	if (text.includes("$")) return null;
	const parts = text.split("/");
	const first = parts[0] ?? "";
	// the first part is a registry when it has a dot or a port, or is `localhost`
	return parts.length > 1 &&
		(first.includes(".") || first.includes(":") || first === "localhost")
		? parts.slice(1).join("/")
		: text;
}

/** The image of a service as far as it can be read: a repository that is a variable without a default is unknown. */
function imageKind(image: unknown): "linuxserver" | "unknown" | "other" {
	if (typeof image !== "string") return "other";
	const repository = repositoryOf(image);
	if (repository === null) return "unknown";
	return LINUXSERVER_REPOSITORY.test(repository) ? "linuxserver" : "other";
}

/** Whether a `ports` or `expose` entry may publish one of `ports`: its container side is one of them, covers one in a range, or cannot be read. */
function coversDesktopPort(
	entry: unknown,
	ports: readonly number[] = DESKTOP_PORTS,
): boolean {
	const text = isObj(entry)
		? String(entry.target ?? "")
		: (splitShort(String(entry).split("/")[0] ?? "").at(-1) ?? "");
	const range = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(text.trim());
	if (!range) return true;
	const from = Number(range[1]);
	const to = Number(range[2] ?? range[1]);
	return ports.some(
		(port) => port >= Math.min(from, to) && port <= Math.max(from, to),
	);
}

/**
 * The ports a LinuxServer desktop listens on: 3000 and 3001, and what `CUSTOM_PORT` and `CUSTOM_HTTPS_PORT` move them to
 * (a number, or a variable with a number as its default). `unreadable` when one of them is a value neo cannot read.
 */
function desktopPorts(service: Obj): { ports: number[]; unreadable: boolean } {
	const ports = [...DESKTOP_PORTS];
	let unreadable = false;
	for (const e of envEntries(service.environment)) {
		if (e.key !== "CUSTOM_PORT" && e.key !== "CUSTOM_HTTPS_PORT") continue;
		const text = (e.value ?? "").trim();
		const value =
			/^\$\{[A-Za-z_][A-Za-z0-9_]*:?-(\d{1,5})\}$/.exec(text)?.[1] ?? text;
		const n = Number(value);
		if (/^\d{1,5}$/.test(value) && n >= 1 && n <= 65535) ports.push(n);
		else unreadable = true;
	}
	return { ports, unreadable };
}

/** The service a `network_mode: service:X` or `container:X` shares its network with; null for any other mode. */
function sharedNetworkWith(service: Obj): string | null {
	const mode = service.network_mode;
	const match =
		typeof mode === "string" ? /^(?:service|container):(.+)$/.exec(mode) : null;
	return match?.[1] ?? null;
}

export const NO_LOGIN =
	"This desktop has no login of its own. Anyone who can reach its address gets the whole desktop, so keep the neod login in front of it.";

const MAX_BYTES = 256 * 1024;
const APP_ID = /^[a-z0-9][a-z0-9_-]{0,80}$/;
/** A volume name Docker takes. */
const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,200}$/;
const GITHUB_REPO =
	/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})/;
const SOURCE_LABELS = new Set([
	"org.opencontainers.image.source",
	"org.opencontainers.image.url",
	"org.opencontainers.image.documentation",
]);

export const repoIn = (text: string): string | null => {
	const m = GITHUB_REPO.exec(text);
	return m
		? `https://github.com/${m[1]}/${(m[2] ?? "").replace(/\.git$/, "")}`
		: null;
};

/**
 * GitHub repositories the template itself points to, best first (at most 3): the image labels that name the source, then the
 * repositories its comments link to (`# See https://github.com/o/r/...`). Read as text only; the server checks each name again.
 */
function repoHintsOf(text: string, services: [string, Obj][]): string[] {
	const found: string[] = [];
	for (const [, service] of services) {
		const labels = service.labels;
		const entries: [string, unknown][] = Array.isArray(labels)
			? labels.flatMap((l): [string, unknown][] => {
					const line = typeof l === "string" ? l : "";
					const at = line.indexOf("=");
					return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [];
				})
			: isObj(labels)
				? Object.entries(labels)
				: [];
		for (const [key, value] of entries) {
			const repo =
				SOURCE_LABELS.has(key) && typeof value === "string"
					? repoIn(value)
					: null;
			if (repo) found.push(repo);
		}
	}
	for (const line of text.split("\n")) {
		// the header lines (`# documentation: ...`) are read elsewhere; a comment line is any other one that starts with #
		if (!/^\s*#/.test(line) || /^#\s*[A-Za-z_]+:/.test(line)) continue;
		const repo = repoIn(line.slice(0, 500));
		if (repo) found.push(repo);
	}
	return [...new Set(found)].slice(0, 3);
}

/** The template's `documentation:` as a web address (http or https, 300 characters at most); null for anything else. */
export function webAddress(text: string | undefined): string | null {
	if (!text || text.length > 300) return null;
	try {
		const url = new URL(text.trim());
		return url.protocol === "https:" || url.protocol === "http:"
			? url.href
			: null;
	} catch {
		return null;
	}
}

const ICON = /^svgs\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(svg|png)$/;
/** A variable of Coolify's that says where the app is served; on its own line it only declares the domain. */
const DECLARATION = /^SERVICE_(?:URL|FQDN)_[A-Za-z0-9_]+?(?:_(\d{1,5}))?$/;
/** Words of a volume name or target that mean the owner's own files. */
const USER_DATA = new Set([
	"media",
	"photos",
	"pictures",
	"uploads",
	"library",
	"documents",
	"movies",
	"series",
	"music",
	"books",
	"downloads",
]);
/** More such words for a folder next to the compose file: what the owner puts in or takes out. */
const USER_FOLDER = new Set([
	"consume",
	"export",
	"exports",
	"import",
	"inbox",
	"images",
]);

export class Skip extends Error {}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The `# key: value` lines at the top of a template. */
function headerOf(text: string): Map<string, string> {
	const header = new Map<string, string>();
	for (const line of text.split("\n")) {
		if (line.trim() !== "" && !line.startsWith("#")) break;
		const match = /^#\s*([A-Za-z_]+):(.*)$/.exec(line.trimEnd());
		const key = match?.[1]?.toLowerCase();
		if (match && key && !header.has(key))
			header.set(key, (match[2] as string).trim());
	}
	return header;
}

export const clean = (text: string, max: number): string =>
	text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, max);

const titleCase = (appId: string): string =>
	appId
		.split(/[-_]+/)
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");

/**
 * A key twice in one map, which Compose refuses. The library's own check (`uniqueKeys`) compares every key with every
 * other: seconds for one large map, on the panel's only thread.
 */
function assertUniqueKeys(doc: ReturnType<typeof parseDocument>): void {
	visit(doc, {
		Map(_, map) {
			const seen = new Set<unknown>();
			for (const { key } of map.items) {
				if (!isScalar(key)) continue;
				if (seen.has(key.value))
					throw new Skip("invalid YAML: a key appears twice");
				seen.add(key.value);
			}
		},
	});
}

export function parseYaml(text: string): Obj {
	const doc = parseDocument(text, { merge: true, uniqueKeys: false });
	if (doc.errors.length > 0) throw new Skip("invalid YAML");
	assertUniqueKeys(doc);
	let value: unknown;
	try {
		value = doc.toJS({ maxAliasCount: 100 });
		// Throws on an anchor that contains itself, and bounds what the aliases expand to.
		if ((JSON.stringify(value)?.length ?? 0) > 4 * MAX_BYTES)
			throw new Skip("the file is too large once expanded");
	} catch (error) {
		if (error instanceof Skip) throw error;
		throw new Skip("invalid YAML: its aliases expand too far");
	}
	if (!isObj(value)) throw new Skip("no services");
	return value;
}

/** `a:b:c` split at the colons outside `${...}`. */
export function splitShort(text: string): string[] {
	const parts: string[] = [""];
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i] as string;
		if (c === "{" && text[i - 1] === "$") depth++;
		else if (c === "}" && depth > 0) depth--;
		if (c === ":" && depth === 0) parts.push("");
		else parts[parts.length - 1] += c;
	}
	return parts;
}

interface PortEntry {
	container: number;
	protocol: string;
}

/** The container side of a `ports` or `expose` entry; null for a range or a variable. */
function portEntry(entry: unknown): PortEntry | null {
	let text: string;
	let protocol = "tcp";
	if (isObj(entry)) {
		text = String(entry.target ?? "");
		protocol = String(entry.protocol ?? "tcp").toLowerCase();
	} else {
		const [address = "", proto] = String(entry).split("/");
		protocol = (proto ?? "tcp").toLowerCase();
		text = splitShort(address).at(-1) ?? "";
	}
	const container = /^\d{1,5}$/.test(text) ? Number(text) : 0;
	return container >= 1 && container <= 65535 ? { container, protocol } : null;
}

interface EnvEntry {
	key: string;
	/** null: the name alone. */
	value: string | null;
}

function envEntries(environment: unknown): EnvEntry[] {
	if (Array.isArray(environment))
		return environment.map((item) => {
			const text = String(item);
			const eq = text.indexOf("=");
			return eq === -1
				? { key: text, value: null }
				: { key: text.slice(0, eq), value: text.slice(eq + 1) };
		});
	if (isObj(environment))
		return Object.entries(environment).map(([key, value]) => ({
			key,
			value: value === null || value === undefined ? null : String(value),
		}));
	return [];
}

interface Declaration {
	service: string;
	port: number | null;
}

/** An address declaration: the name alone, or with nothing or a path as its value. */
function declarationOf(service: string, entry: EnvEntry): Declaration | null {
	const match = DECLARATION.exec(entry.key);
	const value = entry.value;
	if (
		!match ||
		(value !== null &&
			value !== "" &&
			value !== "null" &&
			!value.startsWith("/"))
	)
		return null;
	const port = match[1] ? Number(match[1]) : null;
	return { service, port: port !== null && port <= 65535 ? port : null };
}

/**
 * A literal value the owner is meant to fill in is asked for, not shipped: a placeholder (`changeme`) becomes the variable
 * itself, needed, and an empty one a variable with an empty default (the owner confirms it stays empty).
 */
function askedValue(entry: EnvEntry): EnvEntry {
	const { key, value } = entry;
	if (
		value === null ||
		value.includes("$") ||
		key.startsWith("SERVICE_") ||
		!EnvKey.safeParse(key).success ||
		kindOf(key)
	)
		return entry;
	if (value === "") return { key, value: `\${${key}:-}` };
	return isPlaceholder(value) ? { key, value: `\${${key}${NEEDED}}` } : entry;
}

/**
 * Takes the declarations out of a service's environment (returned), and writes a bare `SERVICE_` name as a reference so
 * that it is read from the stack's variables.
 */
function rewriteEnvironment(name: string, service: Obj): Declaration[] {
	const declarations: Declaration[] = [];
	if (service.environment === undefined || service.environment === null)
		return declarations;
	const kept: EnvEntry[] = [];
	for (const entry of envEntries(service.environment)) {
		const declaration = declarationOf(name, entry);
		if (declaration) declarations.push(declaration);
		else if (entry.value === null && entry.key.startsWith("SERVICE_")) {
			kept.push({ key: entry.key, value: `\${${entry.key}}` });
		} else kept.push(askedValue(entry));
	}
	if (kept.length === 0) delete service.environment;
	else if (Array.isArray(service.environment))
		service.environment = kept.map((e) =>
			e.value === null ? e.key : `${e.key}=${e.value}`,
		);
	else
		service.environment = Object.fromEntries(kept.map((e) => [e.key, e.value]));
	return declarations;
}

const fileMode = (mode: unknown): string | null => {
	const text = String(mode ?? "");
	return /^0?[0-7]{3}$|^0[0-7]{4}$/.test(text)
		? `0${text.replace(/^0/, "")}`
		: null;
};

/** `SERVICE_PASSWORD_POSTGRES` reads "Postgres password", `ADMIN_EMAIL` "Admin email". */
function labelOf(variable: string): string {
	const kind = kindOf(variable);
	const text = kind
		? `${variable.slice(`SERVICE_${kind}_`.length)} ${kind.includes("PASSWORD") ? "password" : kind.endsWith("USER") ? "user" : "key"}`
		: variable;
	const words = text.replaceAll("_", " ").trim().toLowerCase();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Signed keys, which Coolify computes, and names Coolify fills in itself: no owner can type them. */
const NOT_THE_OWNERS = /^SERVICE_(?:SUPABASE|NAME_|URL$|FQDN$)/;
/** What the shared rule of the stack variables misses in template names. A name that holds a secret is stored as one. */
const SECRET_NAME = /KEY|PWD|SALT|WEBHOOK|(?<![A-Z])AUTH(?![A-Z])/i;
const holdsSecret = (name: string) =>
	SECRET_KEY_RE.test(name) || SECRET_NAME.test(name);

/** One field for each variable the owner fills in or neo makes; the app's address is neither. */
function fieldsOf(references: Reference[]): CatalogApp["fields"] {
	const byName = new Map<string, Reference[]>();
	for (const reference of references) {
		if (!EnvKey.safeParse(reference.name).success) continue;
		const seen = byName.get(reference.name);
		if (seen) seen.push(reference);
		else byName.set(reference.name, [reference]);
	}
	const fields: CatalogApp["fields"] = [];
	for (const [key, uses] of byName) {
		const kind = kindOf(key);
		if (kind) {
			if (!isAddressKind(kind))
				fields.push({
					key,
					label: labelOf(key),
					type: "generated",
					required: false,
					default: null,
					generator: kind,
				});
			continue;
		}
		// A `SERVICE_` value Coolify does not make either (an API key, an organisation name) is one the app cannot do
		// without, unless the template has a default for it.
		const magic = key.startsWith("SERVICE_");
		const defaults = uses
			.filter((u) => u.op === ":-" || u.op === "-")
			.map((u) => u.arg);
		const fallback = defaults.find((d) => d !== "") ?? defaults[0];
		const required =
			uses.some((u) => u.op === ":?" || u.op === "?") ||
			(magic && fallback === undefined);
		fields.push({
			key,
			label: labelOf(magic ? key.slice("SERVICE_".length) : key),
			type: holdsSecret(key) ? "secret" : "text",
			required,
			default: required || !fallback ? null : fallback,
			generator: null,
			// the template's own default is empty: it stays empty only when the owner says so
			...(!required && fallback === "" ? { emptyNeedsConfirm: true } : {}),
		});
	}
	return fields;
}

interface Conversion {
	seeds: Set<string> | undefined;
	appId: string;
	manual: string | null;
	/** `[name, definition]`: the files a template writes itself, as Compose configs. */
	configs: [string, Obj][];
	volumes: Set<string>;
	folders: Map<string, CatalogFolder>;
	/** Volume names that are in use, so that a folder next to the compose file does not take one over. */
	taken: Set<string>;
	/** The volume of each folder next to the compose file, by its path: services that share the folder share it. */
	relative: Map<string, string>;
	/** Each named volume by the name neo gives it, as the template writes it. */
	written: Map<string, string>;
}

const isRelative = (source: string) =>
	source.startsWith(".") || source.startsWith("~");

/** `./a/b/` as `a/b`; null for anything that is not a folder or file below the compose file's own folder. */
function belowCompose(source: string): string | null {
	if (!source.startsWith("./") || source.includes("$")) return null;
	const parts = source.split("/").filter((p) => p !== "" && p !== ".");
	return parts.length > 0 && !parts.includes("..") ? parts.join("/") : null;
}

/** A name with an ending (`config.toml`): a file, unless the template says it is a folder. */
const looksLikeFile = (path: string) => /[^/]\.[A-Za-z0-9]{1,8}$/.test(path);

function words(text: string): string[] {
	return text.toLowerCase().split(/[^a-z]+/);
}

function addFolder(
	out: Conversion,
	service: string,
	volume: string,
	target: string,
	kind: CatalogFolder["kind"] = [...words(volume), ...words(target)].some((w) =>
		USER_DATA.has(w),
	)
		? "user"
		: "app",
): void {
	if (!VOLUME_NAME.test(volume)) throw new Skip("a volume name is not valid");
	out.volumes.add(volume);
	const id = `${service}:${target}`;
	const label = volume.replace(/[-_.]+/g, " ");
	out.folders.set(id, {
		id,
		label: label.charAt(0).toUpperCase() + label.slice(1),
		service,
		target,
		volume,
		kind,
	});
}

function manual(out: Conversion, reason: string): void {
	out.manual ??= reason;
}

/**
 * The volume of a named mount. `name/folder` (which Compose refuses) becomes a volume of its own, `name-folder`;
 * anything else is returned as written, for `addFolder` to judge.
 */
function volumeOf(out: Conversion, written: string): string {
	const parts = written.split("/");
	const volume = parts.every((part) => VOLUME_NAME.test(part))
		? parts.join("-")
		: written;
	if ((out.written.get(volume) ?? written) !== written)
		throw new Skip("two volumes would get the same name");
	out.written.set(volume, written);
	return volume;
}

/**
 * The volume that takes the place of a folder next to the compose file: the app's data in a volume, the owner's own
 * files as a folder the wizard offers. Null (and manual) when that is not safe: a place outside the compose file's own
 * folder, or a file the template does not ship.
 */
function folderVolume(
	out: Conversion,
	service: string,
	source: string,
	target: string,
	isFolder: boolean | null,
): string | null {
	const path = belowCompose(source);
	if (path === null) {
		manual(out, `${service} uses a folder outside its own (${source})`);
		return null;
	}
	if (!(isFolder ?? !(looksLikeFile(path) || looksLikeFile(target)))) {
		manual(
			out,
			`${service} needs a file the template does not ship (${source})`,
		);
		return null;
	}
	let volume = out.relative.get(path);
	if (volume === undefined) {
		const base = `${out.appId}-${path.replace(/[^A-Za-z0-9_.-]+/g, "-")}`;
		volume = base;
		for (let n = 2; out.taken.has(volume); n++) volume = `${base}-${n}`;
		out.taken.add(volume);
		out.relative.set(path, volume);
	}
	// judged by the folder's own name: the app's name is in the volume's too
	const own = [...words(path), ...words(target)];
	addFolder(
		out,
		service,
		volume,
		target,
		own.some((w) => USER_DATA.has(w) || USER_FOLDER.has(w)) ? "user" : "app",
	);
	return volume;
}

/** One entry of a service's `volumes`; null when it became a config. */
function convertMount(
	out: Conversion,
	name: string,
	entry: unknown,
	configMounts: Obj[],
): unknown {
	if (typeof entry === "string") {
		const [source, target, ...rest] = splitShort(entry);
		if (source === undefined || target === undefined) return entry;
		if (out.seeds?.has(source)) return entry;
		if (isRelative(source)) {
			const volume = folderVolume(out, name, source, target, null);
			return volume === null ? entry : [volume, target, ...rest].join(":");
		}
		if (source.startsWith("$") && !/^\$\{[A-Za-z0-9_]+:?-/.test(source))
			manual(out, `${name} uses a volume whose name is a variable (${source})`);
		else if (!source.startsWith("/") && !source.includes("$")) {
			// `name/` is a volume called `name`, as Coolify reads it
			const volume = volumeOf(out, source.replace(/(?<!\/)\/+$/, ""));
			addFolder(out, name, volume, target);
			return [volume, target, ...rest].join(":");
		}
		return entry;
	}
	if (!isObj(entry)) throw new Skip("a volume entry is not valid");
	const mount = { ...entry };
	const said = mount.is_directory ?? mount.isDirectory;
	const isFolder = said === undefined ? null : said === true || said === "true";
	delete mount.is_directory;
	delete mount.isDirectory;
	const source = typeof mount.source === "string" ? mount.source : "";
	const target = typeof mount.target === "string" ? mount.target : "";
	if (typeof mount.content === "string") {
		if (!target) throw new Skip("a file has no target");
		// An empty file the app writes into is not a file of the compose file: it would be lost with the container.
		if (
			mount.content === "" &&
			mount.read_only !== true &&
			/\.(db|sqlite3?)$/i.test(target)
		)
			manual(
				out,
				`${name} keeps a database in a file next to the compose file (${source})`,
			);
		const base = source.split("/").at(-1) || "file";
		const config = `${name}-${base}-${out.configs.length + 1}`.replace(
			/[^A-Za-z0-9_-]/g,
			"-",
		);
		// Compose interpolates the content of a config: every `$` is doubled, so the file arrives as written.
		out.configs.push([
			config,
			{ content: mount.content.replaceAll("$", "$$$$") },
		]);
		const mode = fileMode(mount.mode);
		configMounts.push({ source: config, target, ...(mode ? { mode } : {}) });
		return null;
	}
	if (mount.type === "bind" && isRelative(source) && !out.seeds?.has(source)) {
		const volume = folderVolume(out, name, source, target, isFolder);
		if (volume === null) return mount;
		return {
			type: "volume",
			source: volume,
			target,
			...(mount.read_only === true ? { read_only: true } : {}),
		};
	}
	if (mount.type === "volume" && source && target && !source.includes("$"))
		addFolder(out, name, source, target);
	return mount;
}

const hasExtraPermissions = (service: Obj): boolean =>
	service.privileged === true ||
	service.privileged === "true" ||
	service.network_mode === "host" ||
	list(service.devices).length > 0 ||
	list(service.cap_add).length > 0 ||
	list(service.volumes).some((v) =>
		(isObj(v) ? `${v.source}:${v.target}` : String(v)).includes("docker.sock"),
	);

/** The web service: the one whose declaration names the header's port, else the best guess. */
function webOf(
	headerPort: number | null,
	declarations: Declaration[],
	services: [string, Obj][],
	listening: Map<string, Set<number>>,
	appId: string,
): CatalogApp["web"] {
	const withPort = declarations.find((d) => d.port !== null);
	if (headerPort === null)
		return withPort
			? { service: withPort.service, port: withPort.port as number }
			: null;
	const named = declarations.find((d) => d.port === headerPort);
	if (named) return { service: named.service, port: headerPort };
	// Coolify routes by the declaration: when every declaration names a port and none names the header's, the header is
	// not where the app listens.
	const first = declarations[0];
	if (first && declarations.every((d) => d.port !== null))
		return { service: first.service, port: first.port as number };
	const listens = (name: string) => listening.get(name)?.has(headerPort);
	const service =
		declarations.find((d) => listens(d.service))?.service ??
		declarations[0]?.service ??
		services.find(([name]) => listens(name))?.[0] ??
		services.find(([name]) => name === appId)?.[0] ??
		services.find(([, s]) => JSON.stringify(s).includes("SERVICE_URL_"))?.[0] ??
		services[0]?.[0];
	return service ? { service, port: headerPort } : null;
}

/**
 * What the caller does not allow on this server, asked on the services as converted (so they are parsed once): the
 * reason, or null. A reason makes the app manual.
 */
export type Refusal = (services: Record<string, unknown>) => string | null;

export function convert(
	input: { file: string; text: string },
	refused?: Refusal,
	meta?: { web: CatalogApp["web"]; seeds?: Set<string> },
): CatalogApp {
	const appId = input.file.replace(/\.ya?ml$/, "");
	if (!APP_ID.test(appId)) throw new Skip("the file name is not an app id");
	if (Buffer.byteLength(input.text) > MAX_BYTES)
		throw new Skip("the file is too large");
	const header = headerOf(input.text);
	const compose = parseYaml(input.text);
	if (!isObj(compose.services) || Object.keys(compose.services).length === 0)
		throw new Skip("no services");
	const services = Object.entries(compose.services).map(
		([name, service]): [string, Obj] => {
			if (!ServiceName.safeParse(name).success)
				throw new Skip("a service name is not valid");
			if (!isObj(service)) throw new Skip("a service is not a mapping");
			return [name, { ...service }];
		},
	);

	const out: Conversion = {
		appId,
		manual: null,
		configs: [],
		volumes: new Set(),
		folders: new Map(),
		taken: new Set([
			...Object.keys(isObj(compose.volumes) ? compose.volumes : {}),
			...services.flatMap(([, service]) =>
				list(service.volumes).map((entry) =>
					typeof entry === "string"
						? (splitShort(entry)[0] ?? "").replace(/(?<!\/)\/+$/, "")
						: isObj(entry)
							? String(entry.source ?? "")
							: "",
				),
			),
		]),
		relative: new Map(),
		written: new Map(),
		seeds: meta?.seeds,
	};
	if (compose.include !== undefined)
		manual(out, "the template includes another compose file");
	for (const section of ["configs", "secrets"])
		if (
			Object.values(isObj(compose[section]) ? compose[section] : {}).some(
				(v) => isObj(v) && v.file !== undefined,
			)
		)
			manual(out, "the template reads a file next to the compose file");

	const declarations: Declaration[] = [];
	const listening = new Map<string, Set<number>>();
	for (const [name, service] of services) {
		delete service.exclude_from_hc;
		for (const key of ["build", "env_file", "extends"])
			if (service[key] !== undefined)
				manual(out, `${name} needs \`${key}\`, which the wizard cannot fill`);
		declarations.push(...rewriteEnvironment(name, service));
		listening.set(
			name,
			new Set(
				[...list(service.expose), ...list(service.ports)]
					.map((p) => portEntry(p)?.container)
					.filter((p) => p !== undefined),
			),
		);
		if (service.volumes !== undefined) {
			const configMounts: Obj[] = [];
			const volumes = list(service.volumes)
				.map((entry) => convertMount(out, name, entry, configMounts))
				.filter((entry) => entry !== null);
			if (volumes.length === 0) delete service.volumes;
			else service.volumes = volumes;
			if (configMounts.length > 0)
				service.configs = [...list(service.configs), ...configMounts];
		}
	}

	const port = /^\d{1,5}/.exec(header.get("port") ?? "")?.[0];
	const headerPort =
		port && Number(port) >= 1 && Number(port) <= 65535 ? Number(port) : null;
	const web = meta
		? meta.web
		: webOf(headerPort, declarations, services, listening, appId);

	// A LinuxServer desktop serves the same desktop on 3000 (HTTP) and 3001 (HTTPS). Both go, so that neo's address (and the
	// owner's word about it) is the only way in; a leftover published port would open it to the LAN with no login.
	// The desktop is any service of a LinuxServer image (or one whose image is a variable neo cannot read) that is the web
	// service on 3000/3001 or that listens there, a range included, or that shares its network (`network_mode: service:X`,
	// `container:X`, in either direction) with a service that does: the ports of a VPN sidecar are the desktop's ports.
	const share = new Map<string, Set<string>>(
		services.map(([name]) => [name, new Set([name])]),
	);
	for (const [name, service] of services) {
		const other = sharedNetworkWith(service);
		if (other !== null && share.has(other)) {
			share.get(name)?.add(other);
			share.get(other)?.add(name);
		}
	}
	const group = (name: string): Set<string> => {
		const seen = new Set<string>([name]);
		for (const next of seen)
			for (const member of share.get(next) ?? []) seen.add(member);
		return seen;
	};
	let unreadablePort = false;
	const desktopService = (name: string, service: Obj): boolean => {
		if (imageKind(service.image) === "other") return false;
		const own = desktopPorts(service);
		const listens = (member: string) => {
			const s = services.find(([n]) => n === member)?.[1];
			return (
				(web !== null &&
					member === web.service &&
					(DESKTOP_PORTS.includes(web.port) || own.ports.includes(web.port))) ||
				[...list(s?.expose), ...list(s?.ports)].some((entry) =>
					coversDesktopPort(entry, own.ports),
				)
			);
		};
		const is = [...group(name)].some(listens);
		if (is && own.unreadable) unreadablePort = true;
		return is;
	};
	const desktopNames = services
		.filter(([name, service]) => desktopService(name, service))
		.map(([name]) => name);
	const desktop = desktopNames.length > 0;
	if (unreadablePort)
		manual(
			out,
			"a desktop's CUSTOM_PORT is a value neod cannot read, so it cannot close the desktop's ports",
		);
	// the ports of the desktops (3000, 3001, and where CUSTOM_PORT moved them), which no service of the app may publish
	const onDesktop = [
		...new Set(
			services
				.filter(([name]) => desktopNames.includes(name))
				.flatMap(([, service]) => desktopPorts(service).ports),
		),
	];
	for (const [name, service] of services)
		if (desktopNames.includes(name) && service.network_mode === "host")
			manual(
				out,
				`${name} is a desktop with no login on the host's network, where anyone on it can reach the desktop`,
			);
	// neo's proxy serves the web port; every other published port stays (and is flagged as in any stack). Of a desktop app
	// no service publishes 3000 or 3001 (a sidecar that shares the desktop's network included): the desktop is reachable
	// only through the address the owner chooses.
	for (const [name, service] of services) {
		if (service.ports === undefined) continue;
		const ports = list(service.ports).filter((entry) => {
			if (desktop && coversDesktopPort(entry, onDesktop)) return false;
			if (name !== web?.service) return true;
			const p = portEntry(entry);
			return !(p && p.protocol === "tcp" && p.container === web.port);
		});
		if (ports.length === 0) delete service.ports;
		else service.ports = ports;
	}

	// A default that is a placeholder is not shipped: the variable is needed, and the owner types it. This reads the whole
	// file (volumes, networks, `x-` anchors), but not the content of a config: every `$` in it is doubled below.
	const asked = askPlaceholderDefaults({
		...compose,
		services: Object.fromEntries(services),
		configs: undefined,
	}) as Obj;
	for (const entry of services)
		entry[1] = (asked.services as Record<string, Obj>)[entry[0]] as Obj;
	const references = referencesOf(asked);
	const filled = references.find((r) => NOT_THE_OWNERS.test(r.name))?.name;
	if (filled) manual(out, `neod cannot make the value of ${filled}`);
	const paths = [...out.relative.keys()];
	if (paths.some((a) => paths.some((b) => a.startsWith(`${b}/`))))
		manual(
			out,
			"the template uses folders next to the compose file that lie inside one another",
		);

	// as separate volumes, the folder inside would no longer be part of the outer one
	const written = [...out.written.values()];
	if (written.some((a) => written.some((b) => b.startsWith(`${a}/`))))
		throw new Skip("a volume lies inside another volume");

	const { configs: _configs, ...rest } = asked;
	const result: Obj = {
		...rest,
		...(compose.configs !== undefined ? { configs: compose.configs } : {}),
		services: Object.fromEntries(services),
	};
	const declared = isObj(asked.volumes) ? asked.volumes : {};
	const volumes = Object.fromEntries([
		...Object.entries(declared).map(([k, v]) => [k, v ?? {}]),
		...[...out.volumes]
			.filter((v) => !Object.hasOwn(declared, v))
			.map((v) => [v, {}]),
	]);
	if (Object.keys(volumes).length > 0) result.volumes = volumes;
	if (out.configs.length > 0)
		result.configs = Object.fromEntries([
			...Object.entries(isObj(compose.configs) ? compose.configs : {}),
			...out.configs,
		]);

	const text = ComposeText.safeParse(
		stringify(result, { aliasDuplicateObjects: false, lineWidth: 0 }),
	);
	if (!text.success) throw new Skip("the compose file is too large");

	const icon = header.get("logo") ?? "";
	const byHand = out.manual ?? refused?.(result.services as Obj) ?? null;
	return {
		key: `coolify.${appId}`,
		source: "coolify",
		appId,
		sourceHash: createHash("sha256").update(input.text).digest("hex"),
		converterVersion: CONVERTER_VERSION,
		name: titleCase(appId),
		summary: clean(header.get("slogan") ?? "", 300),
		category: clean(header.get("category") ?? "", 40).trim(),
		tags: clean(header.get("tags") ?? "", 500)
			.split(",")
			.map((t) => t.trim())
			.filter(Boolean)
			.slice(0, 20),
		icon: ICON.test(icon) ? icon : null,
		documentation: webAddress(header.get("documentation")),
		templateFile: input.file,
		repoHints: repoHintsOf(input.text, services),
		compose: text.data,
		services: services.map(([name, service]) => ({
			name,
			image: typeof service.image === "string" ? service.image : null,
			ports: [
				...new Set([
					...(listening.get(name) ?? []),
					...declarations
						.filter((d) => d.service === name && d.port !== null)
						.map((d) => d.port as number),
					...(web?.service === name ? [web.port] : []),
				]),
			].sort((a, b) => a - b),
		})),
		web,
		fields: fieldsOf(references),
		folders: [...out.folders.values()],
		level: byHand ? "manual" : "basic",
		manualReason: byHand,
		extraPermissions: services.some(([, s]) => hasExtraPermissions(s)),
		unmaintained: header.get("ignore") === "true",
		...(desktop ? { desktop: true as const, notes: [NO_LOGIN] } : {}),
	};
}

export function convertCoolify(
	input: { file: string; text: string },
	refused?: Refusal,
): CatalogApp | { skip: string } {
	try {
		return convert(input, refused);
	} catch (error) {
		return {
			skip:
				error instanceof Skip || error instanceof VariableLimit
					? error.message
					: "could not be converted",
		};
	}
}
