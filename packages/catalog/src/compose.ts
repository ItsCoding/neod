// A plain Compose repository (one folder per app: its `docker-compose.yml` or `compose.yml`, and a README beside it) to
// neo's manifest. There is no catalog metadata: the name and the summary come from the README, the rest from the file. A
// secret the file writes as text (a literal password, `changeme`, `${NAME:-literal}`) becomes a field neo fills, a bind to
// the repository's storage folder becomes a folder of the app, and the web address is the port the file publishes. The file
// is untrusted: nothing of it runs, and the refusals of `manifest()` judge what is left.

import { type CatalogApp, type CatalogSource, EnvKey } from "@neo/shared";
import { type Refusal, Skip, splitShort } from "./coolify.js";
import { isPlaceholder } from "./placeholders.js";
import {
	appearsIn,
	isCredential,
	isCredentialPair,
	isHashName,
	isHashValue,
	isMarkerValue,
	isOwnSecretName,
	isPasswordName,
	looksSecret,
	shortAppearsIn,
} from "./secrets.js";
import {
	array,
	attempt,
	documentOf,
	manifest,
	type Obj,
	object,
	plain,
	type SourceFiles,
} from "./source.js";
import { referencesOf, VariableLimit } from "./variables.js";

type Field = CatalogApp["fields"][number];

/** What the owner reads on the app's page: neo guessed the settings, so they are checked before the install. */
const NOTE =
	"neod guessed these settings from a plain Compose file. Check them before installing.";
/** The container ports a web address is most likely on, as the first such port of a service wins. */
const WEB_PORTS = new Set([80, 443, 3000, 8000, 8080, 8081, 8443, 9000]);
/** A literal that is a flag or a number: never a secret, whatever its name says. */
const FLAG = /^(?:true|false|yes|no|on|off|\d+)$/i;
/** The same without numbers: a number is a flag, but not as a password. */
const FLAG_WORD = /^(?:true|false|yes|no|on|off)$/i;
/** A reference to a variable: `${NAME...}` or `$NAME`, not the escaped `$$`. */
const REFERENCE = /(?<!\$)\$(?:\{|[A-Za-z_])/;
/** `${NAME:-default}` and `${NAME-default}` with a plain default: no variable inside it, and not an escaped `$${`. */
const DEFAULT = /(?<!\$)\$\{([A-Za-z_][A-Za-z0-9_]*)(:?-)([^${}]*)\}/g;
/** A host folder of the repository's storage: `${DOCKER_VOLUME_STORAGE:-/mnt/docker-volumes}/<app>/...` or `/mnt/docker-volumes/<app>/...`. Group 1 is the path below the app's folder. */
const STORAGE =
	/^(?:\$\{DOCKER_VOLUME_STORAGE:-\/mnt\/docker-volumes\}|\/mnt\/docker-volumes)\/([A-Za-z0-9_][A-Za-z0-9_.-]*)(\/.*)?$/;
/** The index entry of a plain Compose app: `- [Name](<prefix>/<id>) - summary`, the link in the repository's top-level README. */
const INDEX_LINK =
	/^[-*]\s+\[([^\]\n]{1,120})\]\(([^()\s]{1,200})\)(?:\s*[-–]\s*(.*))?$/;
const APP_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/;
/** The index of a repository's top-level README is read this far. */
const MAX_INDEX_LINES = 20000;
/** Only so many lines of a README are read: the first heading and the first line of text after it. */
const MAX_LINES = 4000;

/** The variables a file names, as Compose reads them; past the shared limit the file is a skip. */
function variablesOf(value: unknown) {
	try {
		return referencesOf(value);
	} catch (e) {
		throw e instanceof VariableLimit ? new Skip(e.message) : e;
	}
}

/** The stack variable a name becomes: letters, digits and `_`, not `SERVICE_` (which Coolify reads as its own). */
function keyOf(name: string): string {
	const key = name.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 100) || "SETTING";
	const safe = /^[0-9]/.test(key) ? `_${key}` : key;
	return safe.startsWith("SERVICE_") ? `NEO_${safe}` : safe;
}

const labelOf = (key: string): string => {
	const text = key
		.replace(/[_\-.\s]+/g, " ")
		.trim()
		.toLowerCase();
	return text.charAt(0).toUpperCase() + text.slice(1);
};

/** Equal secret texts of at least this length are one secret. */
const MIN_MERGE = 4;

/** A secret neo generates on install: 32 characters. */
const generated = (key: string): Field => ({
	key,
	label: labelOf(key),
	type: "generated",
	required: false,
	default: null,
	generator: "PASSWORD_64",
	length: 32,
});

/** A credential the owner has to enter: a required secret without default. */
const credential = (key: string): Field => ({
	key,
	label: labelOf(key),
	type: "secret",
	required: true,
	default: null,
	generator: null,
});

/** A value the owner has to type: no default, so the install waits for it. */
const typed = (key: string): Field => ({
	key,
	label: labelOf(key),
	type: "text",
	required: true,
	default: null,
	generator: null,
});

/** The fields of one file. A field is named by the stack variable the compose text refers to, and no two take one name. */
class Settings {
	readonly fields = new Map<string, Field>();
	/** Every text neo took out of the file, with the field that stands for it and whether the owner types it. */
	private readonly byText = new Map<string, { key: string; asked: boolean }>();
	private readonly byName = new Map<string, string>();
	private readonly byCredential = new Map<string, string>();
	/** The secrets neo took out of the file: none may be left written anywhere else in it. */
	readonly replaced = new Set<string>();
	/** The names the file refers to already: a new field never takes one of them. */
	private readonly taken: Set<string>;

	constructor(
		referenced: Iterable<string>,
		readonly fail: (reason: string) => void,
	) {
		this.taken = new Set(referenced);
	}

	private claim(name: string): string {
		const base = keyOf(name);
		let key = base;
		for (let n = 2; this.taken.has(key) || this.fields.has(key); n++)
			key = `${base}_${n}`;
		this.taken.add(key);
		return key;
	}

	/**
	 * One text under two fields is two different secrets where the template had one: neo cannot tell which of the two the
	 * other side of the password reads, so the app is manual. A typed value and a generated one of one text are two as well.
	 */
	private see(text: string, key: string, asked: boolean): string {
		this.replaced.add(text);
		const had = this.byText.get(text);
		if (had === undefined) {
			this.byText.set(text, { key, asked });
			return key;
		}
		if (had.key !== key || had.asked !== asked)
			this.fail("uses a password in more than one place");
		return had.key;
	}

	/** The variable `name` the file refers to with a plain default: the field is that variable. Null for a name neo cannot use. */
	named(name: string, isCredentialName: boolean, text: string): string | null {
		if (!EnvKey.safeParse(name).success) return null;
		this.see(text, name, isCredentialName);
		if (!this.fields.has(name))
			this.fields.set(
				name,
				isCredentialName ? credential(name) : generated(name),
			);
		return name;
	}

	/** A credential the file writes as text: the owner enters it; the text is never kept, and no copy of it may stay. */
	credentialFor(name: string, text: string): string {
		const had = this.byCredential.get(name);
		const key = had ?? this.claim(name);
		if (had === undefined) {
			this.byCredential.set(name, key);
			this.fields.set(key, credential(key));
		}
		this.see(text, key, true);
		return key;
	}

	/**
	 * A secret the file writes as text: equal texts of four or more characters are one field, under whatever names they sit.
	 * A shorter equal text (`pw`, `db`) may be a password in two places or two unrelated words: the app is manual.
	 */
	secret(text: string, name: string): string {
		const had = this.byText.get(text);
		if (had !== undefined) {
			if (text.length < MIN_MERGE)
				this.fail("uses a password in more than one place");
			return this.see(text, had.key, false);
		}
		const key = this.claim(name);
		this.fields.set(key, generated(key));
		return this.see(text, key, false);
	}

	/** A value the file asks you to change, under a name that is not a secret: a required text. */
	placeholder(name: string): string {
		const had = this.byName.get(name);
		if (had !== undefined) return had;
		const key = this.claim(name);
		this.byName.set(name, key);
		this.fields.set(key, typed(key));
		return key;
	}
}

/** Every string of a parsed file worked out by `change`; the keys stay as they are. */
function mapStrings(node: unknown, change: (text: string) => string): unknown {
	if (typeof node === "string") return change(node);
	if (Array.isArray(node)) return node.map((item) => mapStrings(item, change));
	if (node && typeof node === "object")
		return Object.fromEntries(
			Object.entries(node).map(([k, v]) => [k, mapStrings(v, change)]),
		);
	return node;
}

/** `${NAME:-literal}` of a secret name becomes `${NAME}`, a generated field. Anything else is left as it is. */
function withDefaults(
	text: string,
	settings: Settings,
	fail: (reason: string) => void,
): string {
	return text.replace(DEFAULT, (whole, name: string, _op, value: string) => {
		if (
			value === "" ||
			FLAG.test(value) ||
			isMarkerValue(value) ||
			!looksSecret(name, value)
		)
			return whole;
		if (isHashName(name) || isHashValue(name, value)) {
			fail("needs a password hash neod cannot make");
			return whole;
		}
		if (isCredentialPair(name, value)) {
			fail("has a user and password in one setting, which neod cannot make");
			return whole;
		}
		// a credential is typed by the owner; its text is looked for elsewhere in the file like any other
		const key = settings.named(name, isCredential(name), value);
		if (key === null) {
			fail("uses a setting name neod cannot use");
			return whole;
		}
		return `\${${key}}`;
	});
}

/** `""` and `''` written in the list form (`KEY=""`) mean no value, as `KEY=` does. */
const EMPTY_QUOTES = /^(?:""|'')$/;

/** The value of a literal environment entry when it is a secret or a placeholder (a reference to its field); null when it stays. An empty one stays: the shared converter asks the owner to confirm it. */
function literal(
	name: string,
	value: string,
	settings: Settings,
): string | null {
	// an empty value is not a secret neo makes: the shared converter asks the owner to fill it in or leave it empty. Two empty
	// settings are two settings, never one generated value.
	if (value === "" || isMarkerValue(value)) return null;
	// a password is never kept, also a number or text with a `$` in it; a reference to a variable is no literal
	const password = isPasswordName(name);
	// the hash of a password is no value neo can make: a generated password would not be its hash
	if (
		looksSecret(name, value) &&
		(isHashName(name) || isHashValue(name, value))
	) {
		settings.fail("needs a password hash neod cannot make");
		return null;
	}
	if (password ? REFERENCE.test(value) : value.includes("$")) return null;
	if (looksSecret(name, value) && !(password ? FLAG_WORD : FLAG).test(value)) {
		// a user and a password in one value (`neo4j/pw`): the app reads its shape, which a generated value would lose
		if (isCredentialPair(name, value)) {
			settings.fail(
				"has a user and password in one setting, which neod cannot make",
			);
			return null;
		}
		// a token or key of a provider that is only a placeholder is the owner's, not a secret neo makes; a key the app makes
		// for itself (`SECRET_KEY`, `APP_KEY`) is generated even then
		const asked =
			isCredential(name) ||
			(!password &&
				/(?:TOKEN|KEY)$/i.test(name) &&
				!isOwnSecretName(name) &&
				isPlaceholder(value));
		return `\${${asked ? settings.credentialFor(name, value) : settings.secret(value, name)}}`;
	}
	if (value !== "" && isPlaceholder(value))
		return `\${${settings.placeholder(name)}}`;
	return null;
}

/** The literal environment entries of a service, as a list (`KEY=value`) or a map. */
function environment(service: Obj, settings: Settings): void {
	const env = service.environment;
	if (Array.isArray(env)) {
		service.environment = env.map((entry: unknown) => {
			if (typeof entry !== "string") return entry;
			const cut = entry.indexOf("=");
			if (cut < 1) return entry;
			const name = entry.slice(0, cut);
			const value = entry.slice(cut + 1);
			// `KEY=""` says that there is no value, as `KEY=` does: the shared converter asks for it
			if (EMPTY_QUOTES.test(value)) return `${name}=`;
			const next = literal(name, value, settings);
			return next === null ? entry : `${name}=${next}`;
		});
		return;
	}
	const map = object(env);
	for (const [name, value] of Object.entries(map)) {
		if (typeof value !== "string") continue;
		const next = literal(name, value, settings);
		if (next !== null) map[name] = next;
	}
}

/** The app's own folder for a host folder of the storage: `./<path below the app's folder>`, or `./<app's folder>` when nothing lies below it. Null for any other source. */
function appFolder(source: string): { path: string; from: string } | null {
	const match = STORAGE.exec(source);
	if (!match) return null;
	const from = match[1] ?? "";
	return {
		path: match[2] === undefined ? `./${from}` : `./${match[2].slice(1)}`,
		from,
	};
}

/**
 * The volumes of a service that point at the storage folder become the app's own folders. Two storage folders of different
 * names that would become one folder (`confluence/data` and `jira/data`, both `./data`) make the app manual: one folder would
 * hold both apps' data.
 */
function folders(
	service: Obj,
	taken: Map<string, string>,
	fail: (reason: string) => void,
): void {
	const moved = (source: string): string | null => {
		const own = appFolder(source);
		if (!own) return null;
		const claimed = taken.get(own.path);
		if (claimed !== undefined && claimed !== own.from)
			fail("two storage folders would become one folder of the app");
		taken.set(own.path, own.from);
		return own.path;
	};
	if (!Array.isArray(service.volumes)) return;
	service.volumes = service.volumes.map((entry: unknown) => {
		if (typeof entry === "string") {
			const [source = "", ...rest] = splitShort(entry);
			const next = moved(source);
			return next === null ? entry : [next, ...rest].join(":");
		}
		const mount = object(entry);
		const next = typeof mount.source === "string" ? moved(mount.source) : null;
		return next === null ? entry : { ...mount, source: next };
	});
}

const portOf = (value: unknown): number | null => {
	const n =
		typeof value === "number"
			? value
			: typeof value === "string" && /^\d{1,5}$/.test(value)
				? Number(value)
				: Number.NaN;
	return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
};

/** The container port of a published TCP port of a service, or null (not published, a range, UDP). */
function publishedPort(entry: unknown): number | null {
	if (typeof entry === "string") {
		const [spec = "", protocol = "tcp"] = entry.split("/");
		const parts = splitShort(spec);
		if (parts.length < 2 || protocol !== "tcp") return null;
		return portOf(parts.at(-1));
	}
	const mount = object(entry);
	if (mount.published === undefined || (mount.protocol ?? "tcp") !== "tcp")
		return null;
	return portOf(mount.target);
}

/** The web address: the first published port of a usual web port, else the first published port. */
function webOf(services: Obj): CatalogApp["web"] {
	let first: { service: string; port: number } | null = null;
	for (const [name, raw] of Object.entries(services)) {
		for (const entry of array(object(raw).ports)) {
			const port = publishedPort(entry);
			if (port === null) continue;
			if (WEB_PORTS.has(port)) return { service: name, port };
			first ??= { service: name, port };
		}
	}
	return first;
}

/** The first `# ` heading of a README (the example's own), or "" when it has none. */
function headingOf(text: string): string {
	for (const line of text.split(/\r?\n/, MAX_LINES))
		if (line.startsWith("# ")) return plain(line.slice(2), 100);
	return "";
}

/** The folder id as a name: `adguard-home` is `Adguard Home`. */
const titleOf = (id: string) =>
	id
		.split(/[-_]+/)
		.filter(Boolean)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join(" ");

/** What the index says of one app: its name and summary (both optional). */
export interface ComposeEntry {
	name: string;
	summary: string;
}

/**
 * A repository's index of its plain Compose apps: the lines `- [Name](<prefix>/<id>) - summary` of its top-level README. The
 * first line of an id wins; a line that is not of this shape is no entry. Linear: no nested quantifiers.
 */
export function composeIndex(
	text: string,
	prefix: string,
): Map<string, ComposeEntry> {
	const entries = new Map<string, ComposeEntry>();
	for (const line of text.split(/\r?\n/, MAX_INDEX_LINES)) {
		const match = INDEX_LINK.exec(line.trim());
		if (!match) continue;
		const target = match[2] ?? "";
		if (!target.startsWith(`${prefix}/`)) continue;
		const id = target.slice(prefix.length + 1).replace(/\/$/, "");
		if (!APP_ID.test(id) || entries.has(id)) continue;
		entries.set(id, {
			name: plain(match[1] ?? "", 100),
			summary: plain(match[3] ?? "", 300),
		});
	}
	return entries;
}

/** The name and summary the reader gave the app (`SourceFiles.meta`, JSON); nothing when it is not that. */
function metaOf(text: string | undefined): ComposeEntry {
	let value: unknown = null;
	try {
		value = JSON.parse(text ?? "null");
	} catch {
		// not JSON: the app is named by its README, as any other
	}
	const meta = object(value);
	return { name: plain(meta.name, 100), summary: plain(meta.summary, 300) };
}

/** The category text: the repository name of the first image, which the store's table may know (`other` otherwise). */
function categoryOf(services: Obj): string {
	for (const raw of Object.values(services)) {
		const image = object(raw).image;
		if (typeof image !== "string" || image === "") continue;
		const repository = (image.slice(0, 300).split("@")[0] ?? "").replace(
			/:[^/]*$/,
			"",
		);
		return plain(repository.split("/").at(-1) ?? "", 80).toLowerCase();
	}
	return "";
}

/**
 * The shared step of every format whose templates carry literal values: a secret written as text (a password, `casaos`,
 * `${NAME:-literal}`) becomes a field neo generates (or the owner types for a credential), a placeholder a field the owner
 * types. Returns a copy of `doc` that refers to the fields, the fields, and the texts neo took out (a file the caller reads
 * itself, such as a seed, must not repeat them); `fail` is told when a secret neo took out is also written elsewhere in the
 * file (one secret in two places, of which only one is neo's), or when a value is one neo cannot make (a password hash).
 * An empty value is none of this: it stays for the shared converter, which asks the owner.
 */
export function takeLiteralSecrets(
	doc: Obj,
	fail: (reason: string) => void,
): { compose: Obj; fields: Map<string, Field>; replaced: Set<string> } {
	const settings = new Settings(
		variablesOf(doc).map((reference) => reference.name),
		fail,
	);
	// the secrets and the placeholders first, so that the compose text refers to the fields
	const compose = mapStrings(doc, (text) =>
		withDefaults(text, settings, fail),
	) as Obj;
	for (const raw of Object.values(object(compose.services)))
		environment(object(raw), settings);
	// a secret neo took out is still written in a command or a URL: one secret in two places, and only one of them is neo's
	if (
		appearsIn(compose, settings.replaced) ||
		shortAppearsIn(compose, settings.replaced)
	)
		fail("uses a password in more than one place");
	// a password only a database refers to: the app's side of it is not in the template (the image's built-in default, or a
	// setting the template does not write), and a new password would never reach it
	const services = Object.entries(object(compose.services));
	for (const [key, field] of settings.fields) {
		if (field.type !== "generated" || /(?:^|_)ROOT(?:_|$)/.test(key)) continue;
		const users = services.filter(([, s]) =>
			JSON.stringify(s).includes(`\${${key}`),
		);
		if (
			users.length > 0 &&
			users.length < services.length &&
			users.every(([, s]) => DATABASE_IMAGE.test(String(object(s).image ?? "")))
		)
			fail("uses a database password that the app's own side does not write");
	}
	return { compose, fields: settings.fields, replaced: settings.replaced };
}

/** The images of databases and other stores, whose password the app that uses them has to know. */
const DATABASE_IMAGE =
	/(?:^|[/:])(?:postgres(?:ql)?|pgvector|pgvecto-rs|timescaledb|mariadb|mysql|mongo|redis|valkey|keydb|dragonfly|couchdb|influxdb|clickhouse|rabbitmq|elasticsearch|opensearch|meilisearch|typesense|neo4j|surrealdb|memcached|minio)\b/i;

/** The fields `takeLiteralSecrets` made replace the ones the shared reading of the references would have asked for. */
export function withSecretFields(
	app: CatalogApp,
	made: Map<string, Field>,
): void {
	const fields = new Map<string, Field>(
		app.fields.map((f): [string, Field] => [f.key, f]),
	);
	for (const [key, field] of made) fields.set(key, field);
	app.fields = [...fields.values()];
}

export function convertCompose(
	input: SourceFiles,
	refused?: Refusal,
	source: CatalogSource = "haxxnet",
) {
	return attempt(() => {
		const doc = documentOf(input.compose);
		const services = object(doc.services);
		if (Object.keys(services).length === 0) throw new Skip("no services");

		let manual: string | null = null;
		const fail = (reason: string) => {
			manual ??= reason;
		};
		const { compose, fields: made } = takeLiteralSecrets(doc, fail);
		const rewritten = object(compose.services);
		const storageFolders = new Map<string, string>();
		for (const raw of Object.values(rewritten)) {
			const service = object(raw);
			folders(service, storageFolders, fail);
			delete service.container_name;
		}
		const web = webOf(rewritten);
		const builds = Object.values(rewritten).some(
			(raw) => object(raw).build !== undefined,
		);
		variablesOf(compose);

		// the name: the index's, then the example README's first heading (not "References"), then the folder id
		const meta = metaOf(input.meta);
		const heading = headingOf(input.config);
		const app = manifest(
			source,
			input,
			compose,
			{
				name:
					meta.name ||
					(heading.toLowerCase() === "references" ? "" : heading) ||
					titleOf(input.id),
				summary: meta.summary,
				category: categoryOf(rewritten),
				version: undefined,
				web,
				guided: false,
				seeds: new Set(),
				...(builds ? { manual: "builds an image" } : {}),
				...(!builds && manual ? { manual } : {}),
			},
			refused,
		);

		// the fields: the settings neo made replace the ones Coolify's reading of the references would have asked for
		withSecretFields(app, made);
		app.notes = [NOTE, ...(app.notes ?? [])];
		return app;
	});
}
