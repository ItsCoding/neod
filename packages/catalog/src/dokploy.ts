// A Dokploy template (`blueprints/<id>/`: docker-compose.yml, template.toml, meta.json) to neo's manifest. The compose file
// reads `${NAME}` from the `[config.env]` of the template, whose values are written with Dokploy's helpers (`${password:32}`,
// `${domain}`, a `[variables]` entry). Here every such value is worked out once: literal text goes into the compose text as
// it is, a generated value becomes a field of the app, and the address becomes `${APP_DOMAIN}`, which neo fills in when it
// renders. Whatever neo cannot make (`${jwt}`) makes the app manual, and its compose text keeps the plain reference.

import { type CatalogApp, type CatalogSource, EnvKey } from "@neo/shared";
import { parse as parseToml } from "smol-toml";
import {
	type Refusal,
	repoIn,
	Skip,
	splitShort,
	webAddress,
} from "./coolify.js";
import { isPlaceholder } from "./placeholders.js";
import {
	appearsIn,
	isCredential,
	isPasswordName,
	looksSecret,
} from "./secrets.js";
import {
	array,
	attempt,
	checkDocument,
	documentOf,
	manifest,
	type Obj,
	object,
	plain,
	type SourceFiles,
} from "./source.js";
import { referencesOf, VariableLimit } from "./variables.js";

type Field = CatalogApp["fields"][number];

/** What a value of the template may grow to, in characters: a value is used by every reference to it. */
const MAX_VALUE = 8192;
/** How many variables may lead to each other. */
const MAX_LEVELS = 8;
/** Mounted files, as a seed: the same limits as Runtipi's. */
const MAX_FILES = 128;
const MAX_FILE_BYTES = 262144;
const MAX_TOTAL_BYTES = 1048576;
const MAX_BASE64 = 1400000;
const MAX_FILE_DEPTH = 4;
const FILE_PART = /^[-a-zA-Z0-9_.]{1,120}$/;
const SCRIPT_FILE = /\.(?:sh|bash|py|js|mjs|cjs|ts|rb|pl|php|ps1)$/i;
/** The address of the app, as a variable of the stack: the install address, the way Runtipi's `APP_DOMAIN` is. */
const ADDRESS = "APP_DOMAIN";
const UNSUPPORTED = new Set([
	"jwt",
	"randomPort",
	"timestamp",
	"timestampms",
	"timestamps",
]);
const NAME = /[A-Za-z_][A-Za-z0-9_]*/y;

/** The template asks for something neo cannot make: the app is manual, with this reason. */
class Unresolved extends Error {}

type Part = string | { field: string } | { address: true };
interface Value {
	parts: Part[];
	/** Characters it comes to, a field or the address counting one. */
	size: number;
	/** How many variables lie below it. */
	height: number;
}

const clamp = (n: number, min: number, max: number) =>
	Math.min(max, Math.max(min, n));
const words = (name: string) => {
	const text = name
		.replace(/[_\-.\s]+/g, " ")
		.trim()
		.toLowerCase();
	return text.charAt(0).toUpperCase() + text.slice(1);
};
const keyOf = (name: string) => {
	const key = name
		.toUpperCase()
		.replace(/[^A-Z0-9_]/g, "_")
		.slice(0, 100);
	return /^[0-9]/.test(key)
		? "_" + key
		: key.startsWith("SERVICE_")
			? "DOKPLOY_" + key
			: key;
};

/** The text a value stands for in a compose file: literal text with every `$` doubled, fields and the address as references. */
const composeText = (value: Value) =>
	value.parts
		.map((p) =>
			typeof p === "string"
				? p.replaceAll("$", "$$$$")
				: "field" in p
					? "${" + p.field + "}"
					: "${" + ADDRESS + "}",
		)
		.join("");

function field(
	helper: string,
	arg: number | undefined,
	key: string,
	label: string,
): Field {
	const generated = (generator: string, length?: number): Field => ({
		key,
		label,
		type: "generated",
		required: false,
		default: null,
		generator,
		...(length === undefined ? {} : { length }),
	});
	switch (helper) {
		case "password":
			return generated("PASSWORD_64", clamp(arg || 16, 8, 64));
		case "hash":
			// as Dokploy: N random bytes, written as 2N hex characters
			return generated("HEX_128", clamp(2 * (arg || 8), 8, 128));
		case "base64": {
			const bytes = arg || 32;
			if (bytes > 128)
				throw new Unresolved("asks for more base64 than neod makes");
			return generated(
				bytes <= 32
					? "REALBASE64_32"
					: bytes <= 64
						? "REALBASE64_64"
						: "REALBASE64_128",
			);
		}
		case "uuid":
			return generated("UUID");
		case "username":
			return generated("USER");
		default:
			return {
				key,
				label,
				type: "text",
				required: true,
				default: null,
				generator: null,
				format: "email",
			};
	}
}

/** The values of one template: its variables, and the fields its helpers make. */
class Values {
	readonly fields = new Map<string, Field>();
	/** The variables and env entries that stand for the install address: neo has only one. */
	readonly addressOwners = new Set<string>();
	/** The secrets neo took out of the template: none may be left written in a file or elsewhere in the compose text. */
	readonly replaced = new Set<string>();
	/** The variables a mounted file uses. */
	readonly fileVariables = new Set<string>();
	private readonly cache = new Map<string, Value | Unresolved>();
	private readonly visiting = new Set<string>();
	private readonly owners = new Map<string, string>();
	private readonly taken: Set<string>;

	constructor(
		private readonly variables: Map<string, string>,
		taken: Iterable<string>,
	) {
		this.taken = new Set([...taken, ADDRESS]);
	}

	/** A key of the stack that no other value or reference of the compose file has. */
	private claim(owner: string, name: string): string {
		const had = this.owners.get(owner);
		if (had) return had;
		const base = keyOf(name);
		let key = base;
		for (let n = 2; this.taken.has(key); n++) key = `${base}_${n}`;
		if (!EnvKey.safeParse(key).success)
			throw new Unresolved("has a name that is not a setting");
		this.taken.add(key);
		this.owners.set(owner, key);
		return key;
	}

	/**
	 * `text` of the variable or env entry `owner`. In a file (`inFile`) nothing can be generated and a name that is none of
	 * the template's stays as it is (a shell script has its own `${NAME}`).
	 */
	resolve(text: string, owner: string, name: string, inFile = false): Value {
		const parts: Part[] = [];
		let size = 0;
		let height = 0;
		let literal = "";
		let helpers = 0;
		const add = (value: string | Part, length: number) => {
			size += length;
			if (inFile && size > MAX_FILE_BYTES)
				throw new Unresolved("ships too much file data");
			if (!inFile && size > MAX_VALUE)
				throw new Skip("a value of the template grows too long");
			if (typeof value === "string") literal += value;
			else {
				if (literal) parts.push(literal);
				literal = "";
				parts.push(value);
			}
		};
		let i = 0;
		while (i < text.length) {
			const at = text.indexOf("${", i);
			const end = at < 0 ? -1 : text.indexOf("}", at + 2);
			if (end < 0) {
				add(text.slice(i), text.length - i);
				break;
			}
			add(text.slice(i, at), at - i);
			i = end + 1;
			const token = text.slice(at + 2, end);
			if (token === "") {
				add("${}", 3);
				continue;
			}
			const base = token.split(":")[0] as string;
			const match = /^(password|base64|hash)(?::(\d{1,6}))?$/.exec(token);
			const plainHelper = ["uuid", "username", "email"].includes(token);
			if (token === "domain" || match || plainHelper) {
				if (inFile) throw new Unresolved(`has a file that uses \${${base}}`);
				if (token === "domain") {
					this.addressOwners.add(owner);
					add({ address: true }, 1);
					continue;
				}
				const kind = match?.[1] ?? token;
				const arg = match?.[2] ? Number(match[2]) : undefined;
				const single = text === "${" + token + "}";
				const key = this.claim(
					`${owner}#${single ? 0 : ++helpers}`,
					single ? name : `${name}_${helpers}`,
				);
				if (!this.fields.has(key))
					this.fields.set(
						key,
						field(
							kind,
							arg,
							key,
							single ? words(name) : `${words(name)} ${helpers}`,
						),
					);
				add({ field: key }, 1);
				continue;
			}
			// Dokploy's own helpers come before the template's variables
			if (UNSUPPORTED.has(base))
				throw new Unresolved(`uses Dokploy's ${base} helper`);
			const known = this.variables.get(token);
			if (known !== undefined) {
				const value = this.variable(token, known);
				if (inFile) this.fileVariables.add(token);
				height = Math.max(height, value.height + 1);
				if (height > MAX_LEVELS)
					throw new Unresolved("variables are nested too deeply");
				if (inFile && value.parts.some((p) => typeof p !== "string"))
					throw new Unresolved(`has a file that uses \${${token}}`);
				for (const part of value.parts)
					add(part, typeof part === "string" ? part.length : 1);
				continue;
			}
			if (inFile) {
				add("${" + token + "}", token.length + 3);
				continue;
			}
			throw new Unresolved(
				token.includes(":")
					? `uses Dokploy's ${base} helper`
					: `uses ${base}, which the template does not define`,
			);
		}
		if (literal) parts.push(literal);
		return { parts, size, height };
	}

	/**
	 * A secret the template wrote down as text: neo makes a new one instead of keeping it. Equal texts are one secret, however
	 * they arrive (a variable used by two entries, or the same text under two names), so what the template shared stays shared.
	 */
	secret(literal: string, name: string): Value {
		this.replaced.add(literal);
		const key = this.claim("secret:" + literal, name);
		if (!this.fields.has(key))
			this.fields.set(key, {
				key,
				label: words(name),
				type: "generated",
				required: false,
				default: null,
				generator: "PASSWORD_64",
				length: 32,
			});
		return { parts: [{ field: key }], size: 1, height: 0 };
	}

	/** A credential of a provider that the template only has a placeholder for: the owner types it, the text is dropped. */
	credential(name: string): Value {
		const key = this.claim("credential:" + name, name);
		if (!this.fields.has(key))
			this.fields.set(key, {
				key,
				label: words(name),
				type: "secret",
				required: true,
				default: null,
				generator: null,
			});
		return { parts: [{ field: key }], size: 1, height: 0 };
	}

	/** The names of the template's variables that `text` refers to, and those they refer to in turn. */
	reaches(text: string, into = new Set<string>()): Set<string> {
		let i = 0;
		while (i < text.length) {
			const at = text.indexOf("${", i);
			const end = at < 0 ? -1 : text.indexOf("}", at + 2);
			if (end < 0) break;
			i = end + 1;
			const name = text.slice(at + 2, end);
			const known = this.variables.get(name);
			if (known === undefined || into.has(name)) continue;
			into.add(name);
			this.reaches(known, into);
		}
		return into;
	}

	private variable(name: string, text: string): Value {
		const cached = this.cache.get(name);
		if (cached instanceof Unresolved) throw cached;
		if (cached) return cached;
		if (this.visiting.has(name))
			throw new Unresolved("variables refer to each other");
		this.visiting.add(name);
		try {
			const value = this.resolve(text, "var:" + name, name);
			this.cache.set(name, value);
			return value;
		} catch (e) {
			if (e instanceof Unresolved) this.cache.set(name, e);
			throw e;
		} finally {
			this.visiting.delete(name);
		}
	}
}

/** `KEY=value` entries of an `env` array, or the entries of an `env` table. */
function envOf(env: unknown): [string, unknown][] {
	if (Array.isArray(env))
		return env.map((entry): [string, unknown] => {
			const text = typeof entry === "string" ? entry : "";
			const eq = text.indexOf("=");
			return eq < 1
				? ["", null]
				: [text.slice(0, eq).trim(), text.slice(eq + 1)];
		});
	return Object.entries(object(env));
}

/** `text` with every compose variable the template sets replaced by what it stands for. Returns the text. */
function substitute(
	text: string,
	env: Map<string, Value>,
	odd: { form: string | null },
	depth = 0,
): string {
	if (depth > MAX_LEVELS) throw new Skip("its variables are nested too deeply");
	let out = "";
	let i = 0;
	while (i < text.length) {
		const at = text.indexOf("$", i);
		if (at < 0) break;
		if (text[at + 1] === "$") {
			out += text.slice(i, at + 2);
			i = at + 2;
			continue;
		}
		const braced = text[at + 1] === "{";
		const start = at + (braced ? 2 : 1);
		NAME.lastIndex = start;
		const name = NAME.exec(text)?.[0];
		if (!name) {
			out += text.slice(i, at + 1);
			i = at + 1;
			continue;
		}
		out += text.slice(i, at);
		const value = env.get(name);
		if (!braced) {
			out += value ? composeText(value) : "$" + name;
			i = start + name.length;
			continue;
		}
		let open = 1;
		let end = start + name.length;
		for (; end < text.length; end++) {
			if (text[end] === "$" && text[end + 1] === "{") open++;
			else if (text[end] === "}" && --open === 0) break;
		}
		// never closed: Compose refuses the text as it is
		if (open !== 0) return out + text.slice(at);
		const rest = text.slice(start + name.length, end);
		const op = /^(:?[-?])/.exec(rest)?.[1] ?? null;
		const arg = op ? rest.slice(op.length) : "";
		if (value === undefined)
			out +=
				"${" +
				name +
				(op ? op + substitute(arg, env, odd, depth + 1) : rest) +
				"}";
		else if (rest !== "" && op === null) {
			odd.form ??= `uses a form of \${${name}} that neod does not read`;
			out += text.slice(at, end + 1);
		} else
			out +=
				op === ":-" && value.parts.length === 0
					? substitute(arg, env, odd, depth + 1)
					: composeText(value);
		i = end + 1;
	}
	return out + text.slice(i);
}

export function convertDokploy(
	input: SourceFiles,
	refused?: Refusal,
	source: CatalogSource = "dokploy",
) {
	return attempt(() => {
		if (!input.meta) throw new Skip("missing meta.json");
		const meta = documentOf(input.meta, true);
		if (meta.id !== input.id) throw new Skip("meta.json names another app");
		if (Buffer.byteLength(input.config) > 262144)
			throw new Skip("file too large");
		let template: Obj;
		try {
			template = checkDocument(parseToml(input.config));
		} catch (e) {
			throw e instanceof Skip ? e : new Skip("invalid TOML");
		}
		const compose = documentOf(input.compose);
		const services = object(compose.services);
		const config = object(template.config);
		let manual: string | null = null;
		const fail = (reason: string) => {
			manual ??= reason;
		};

		// the values: [variables] first, then every env entry
		const variables = new Map<string, string>();
		for (const [name, value] of Object.entries(object(template.variables)))
			if (["string", "number", "boolean"].includes(typeof value))
				variables.set(name, String(value));
		const envEntries = envOf(config.env).filter(([key]) => key !== "");
		const names = new Set(envEntries.map(([key]) => key));
		let referenced: string[];
		try {
			referenced = referencesOf(compose).map((r) => r.name);
		} catch (e) {
			throw e instanceof VariableLimit ? new Skip(e.message) : e;
		}
		const values = new Values(
			variables,
			referenced.filter((name) => !names.has(name)),
		);
		const env = new Map<string, Value>();
		for (const [key, raw] of envEntries) {
			try {
				if (
					typeof raw !== "string" &&
					typeof raw !== "number" &&
					typeof raw !== "boolean"
				)
					throw new Unresolved(`has a setting (${key}) that is not text`);
				const value = values.resolve(String(raw), "env:" + key, key);
				const text = value.parts.join("");
				const written =
					looksSecret(key, text) &&
					value.parts.length > 0 &&
					value.parts.every((p) => typeof p === "string") &&
					!(
						isPasswordName(key)
							? /^(?:true|false|yes|no|on|off)$/i
							: /^(?:true|false|yes|no|on|off|\d+)$/i
					).test(text);
				env.set(
					key,
					written
						? isPlaceholder(text) && isCredential(key)
							? values.credential(key)
							: values.secret(text, key)
						: value,
				);
			} catch (e) {
				if (!(e instanceof Unresolved)) throw e;
				fail(e.message);
			}
		}

		if (values.addressOwners.size > 1) fail("needs more than one web address");

		// mounted files
		const files: NonNullable<CatalogApp["extraFiles"]> = [];
		const mounts = array(config.mounts);
		if (mounts.length > MAX_FILES) fail("ships too many files");
		let bytes = 0;
		let characters = 0;
		for (const raw of mounts.slice(0, MAX_FILES)) {
			const mount = object(raw);
			const given = typeof mount.filePath === "string" ? mount.filePath : "";
			const path = given.replace(/^(?:\.?\/)/, "");
			const parts = path.split("/");
			if (
				typeof mount.content !== "string" ||
				parts.length > MAX_FILE_DEPTH ||
				parts.some((p) => !FILE_PART.test(p) || p === "." || p === "..")
			) {
				fail("has a mounted file with a path neod cannot use");
				continue;
			}
			if (SCRIPT_FILE.test(path) || mount.content.startsWith("#!")) {
				fail("ships a script");
				continue;
			}
			try {
				const text = values.resolve(mount.content, "file:" + path, path, true);
				const data = Buffer.from(text.parts.join(""));
				bytes += data.length;
				characters += Math.ceil(data.length / 3) * 4;
				if (
					data.length > MAX_FILE_BYTES ||
					bytes > MAX_TOTAL_BYTES ||
					characters > MAX_BASE64
				)
					fail("ships too much file data");
				else
					files.push({
						path: "files/" + path,
						base64: data.toString("base64"),
					});
			} catch (e) {
				if (!(e instanceof Unresolved)) throw e;
				fail(e.message);
			}
		}
		// a seeded file is written as it is and cannot be filled in at install time: it may not hold a secret neo would replace
		const inFiles = new Set<string>();
		for (const name of values.fileVariables)
			values.reaches("${" + name + "}", inFiles);
		const secretInFile =
			[...inFiles].some((name) => {
				const text = variables.get(name) ?? "";
				return (
					(looksSecret(name, text) &&
						text !== "" &&
						!/^(?:true|false|yes|no|on|off)$/i.test(text)) ||
					isPlaceholder(text)
				);
			}) ||
			envEntries.some(
				([key, raw]) =>
					looksSecret(key) &&
					typeof raw === "string" &&
					[...values.reaches(raw)].some((name) => inFiles.has(name)),
			) ||
			files.some((f) =>
				appearsIn(Buffer.from(f.base64, "base64").toString(), values.replaced),
			);
		if (secretInFile) fail("has a file that uses a secret");
		const paths = files.map((f) => f.path.slice(6));
		if (
			new Set(paths).size !== paths.length ||
			paths.some((a) => paths.some((b) => a !== b && a.startsWith(b + "/")))
		)
			fail("has mounted files that lie inside one another");

		// the compose text: the values written in, and ../files as the project's own files/
		const odd = { form: null as string | null };
		const rewritten = (function walk(node: unknown): unknown {
			if (typeof node === "string") return substitute(node, env, odd);
			if (Array.isArray(node)) return node.map(walk);
			if (node && typeof node === "object")
				return Object.fromEntries(
					Object.entries(node).map(([k, v]) => [k, walk(v)]),
				);
			return node;
		})(compose) as Obj;
		if (odd.form) fail(odd.form);
		// a secret neo took out is still written in a command or a URL: one secret in two places, and only one of them is neo's
		if (appearsIn(rewritten, values.replaced))
			fail("uses a password in more than one place");

		const seeds = new Set<string>();
		const own = (source: string): string | null => {
			if (source !== "../files" && !source.startsWith("../files/")) return null;
			const rel = source.slice(8).replace(/^\/+|\/+$/g, "");
			const parts = rel === "" ? [] : rel.split("/");
			if (parts.some((p) => !FILE_PART.test(p) || p === "." || p === "..")) {
				fail("mounts a path outside the app's files");
				return source;
			}
			if (
				!paths.some((p) => rel === "" || p === rel || p.startsWith(rel + "/"))
			)
				fail("missing source files");
			const target = rel === "" ? "./files" : "./files/" + rel;
			seeds.add(target);
			return target;
		};
		for (const service of Object.values(object(rewritten.services))) {
			const s = object(service);
			if (!Array.isArray(s.volumes)) continue;
			s.volumes = s.volumes.map((entry: unknown) => {
				if (typeof entry === "string") {
					const [head = "", ...tail] = splitShort(entry);
					const moved = own(head);
					return moved === null ? entry : [moved, ...tail].join(":");
				}
				const mount = object(entry);
				const moved =
					typeof mount.source === "string" ? own(mount.source) : null;
				return moved === null ? entry : { ...mount, source: moved };
			});
		}
		if (JSON.stringify(rewritten).includes("../files"))
			fail("uses the template's files outside a volume");

		// the address of the app
		let web: CatalogApp["web"] = null;
		const notes: string[] = [];
		for (const raw of array(config.domains)) {
			const domain = object(raw);
			const service =
				typeof domain.serviceName === "string" ? domain.serviceName : "";
			const port = Number(domain.port);
			if (
				!Object.hasOwn(services, service) ||
				!Number.isInteger(port) ||
				port < 1 ||
				port > 65535
			) {
				fail(
					`names a domain for ${plain(service, 60) || "a service"} that the compose file does not serve`,
				);
				continue;
			}
			if (web === null) web = { service, port };
			else notes.push(`Also serves ${service} on port ${port}`);
		}

		const tags = array(meta.tags)
			.map((t) => plain(t, 40))
			.filter(Boolean)
			.slice(0, 20);
		const links = object(meta.links);
		const app = manifest(
			source,
			input,
			rewritten,
			{
				name: meta.name,
				summary: meta.description,
				category: tags[0] ?? "",
				version: meta.version,
				web,
				seeds,
				...(manual ? { manual } : {}),
			},
			refused,
		);
		app.tags = tags;
		app.documentation = webAddress(plain(links.docs, 300));
		const repo =
			typeof links.github === "string"
				? repoIn(links.github.slice(0, 500))
				: null;
		app.repoHints = repo ? [repo] : [];
		if (notes.length > 0) app.notes = [...notes, ...(app.notes ?? [])];

		// the settings: what the helpers make replaces what the compose references would have asked for
		app.fields = app.fields
			.filter((f) => f.key !== ADDRESS)
			.map((f) => {
				const made = values.fields.get(f.key);
				return made ? { ...made, label: plain(made.label, 120) } : f;
			});
		if (
			app.level === "basic" &&
			app.fields.some((f) => values.fields.has(f.key))
		)
			app.level = "guided";
		if (files.length > 0 && app.level !== "manual") {
			app.extraFiles = files;
			app.requiresProjectBackup = true;
		}
		return app;
	});
}
