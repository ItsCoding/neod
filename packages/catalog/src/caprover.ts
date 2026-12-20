// A CapRover one-click app (`public/v5/apps/<id>.yml`, one file) to neo's manifest. The file is a compose file with
// CapRover's own `$$cap_*` text: `$$cap_appname` is the app, `$$cap_root_domain` and `$$cap_appname.$$cap_root_domain` its
// address, and each name that `caproverOneClickApp.variables` declares is a setting. Here that text is worked out once: the
// address becomes `${APP_DOMAIN}`, which neo fills in when it renders; a setting becomes `${CAP_<NAME>}` and a field; CapRover's
// host name `srv-captain--<name>` becomes `<name>`. Whatever neo does not know makes the app manual, named, and its compose
// keeps a plain `${CAP_...}` reference in place of the CapRover text.

import { type CatalogApp, type CatalogSource, ServiceName } from "@neo/shared";
import { type Refusal, Skip } from "./coolify.js";
import { isPlaceholder } from "./placeholders.js";
import { appearsIn, isCredential, looksSecret } from "./secrets.js";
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

/** The install address as a variable of the stack, the way Dokploy's `APP_DOMAIN` is: neo fills it when it renders. */
const ADDRESS = "APP_DOMAIN";
/** Settings one file may declare. */
const MAX_SETTINGS = 256;
/** `$$cap_appname.$$cap_root_domain` as a whole, or `$$cap_<name>` with the name as far as it goes. */
const TOKEN =
	/\$\$cap_appname\.\$\$cap_root_domain(?![A-Za-z0-9_])|\$\$cap_([A-Za-z0-9_-]*)/g;
const GENERATOR = /^\$\$cap_gen_random_hex\((\d{1,4})\)$/;
const SETTING_NAME = /^\$\$cap_([A-Za-z0-9_-]{1,80})$/;
/** Names CapRover sets itself: a setting may not take them. */
const BUILT_IN = new Set(["appname", "root_domain"]);
const APP_ID = /^[a-z0-9][a-z0-9_-]{0,62}$/;

const clamp = (n: number, min: number, max: number) =>
	Math.min(max, Math.max(min, n));
/** `${NAME}`: a reference to a setting or the address of the stack. */
const reference = (name: string) => "${" + name + "}";
const textOf = (v: unknown): string =>
	typeof v === "string" || typeof v === "number" || typeof v === "boolean"
		? String(v)
		: "";

/** The variables a parsed file names; past the shared limit the file is a skip, as the other formats' are. */
function variablesOf(value: unknown): string[] {
	try {
		return referencesOf(value).map((r) => r.name);
	} catch (e) {
		throw e instanceof VariableLimit ? new Skip(e.message) : e;
	}
}

/** The key of a name in the stack: `CAP_<NAME>`, with any character but a letter, a digit or `_` as `_`. */
const keyName = (name: string) =>
	("CAP_" + name.toUpperCase().replace(/[^A-Z0-9_]/g, "_")).slice(0, 80);

/** A key of the stack that the file does not use: `CAP_<NAME>`, with `_2`, `_3`... when another setting took it. */
function claim(taken: Set<string>, name: string): string {
	const base = keyName(name);
	let key = base;
	for (let n = 2; taken.has(key); n++) key = `${base}_${n}`;
	taken.add(key);
	return key;
}

type Setting = { key: string; label: string };
/** The placeholders of one file: the app's name and address, and its settings by name. */
class Names {
	readonly settings = new Map<string, Setting>();
	/** The first `$$cap_` text neo does not know: the app is manual, with that text as the reason. */
	unknown: string | null = null;
	/** A name (a service, a key) that came out with a `$` in it: a setting may not be a name. */
	badName = false;

	constructor(private readonly id: string) {}

	/** The setting a name stands for: the name itself, or a declared name followed by `-` (the rest stays as text, as in an image tag). */
	private settingOf(name: string): { setting: Setting; rest: string } | null {
		const exact = this.settings.get(name);
		if (exact) return { setting: exact, rest: "" };
		let best: { declared: string; setting: Setting } | null = null;
		for (const [declared, setting] of this.settings)
			if (
				name.startsWith(`${declared}-`) &&
				(best === null || declared.length > best.declared.length)
			)
				best = { declared, setting };
		return (
			best && { setting: best.setting, rest: name.slice(best.declared.length) }
		);
	}

	/** `text` with every placeholder worked out. A compose file gets references; a note gets words. */
	text(text: string, mode: "compose" | "note"): string {
		const compose = mode === "compose";
		const out = text.replace(TOKEN, (token, name: string | undefined) => {
			if (name === undefined)
				return compose ? reference(ADDRESS) : "[install address]";
			if (name === "appname") return this.id;
			if (name === "root_domain")
				return compose ? reference(ADDRESS) : "[install address]";
			// a declared name wins over the app's name: a declared `$$cap_appname-downloads` is a setting
			const found = this.settingOf(name);
			if (found)
				return (
					(compose
						? reference(found.setting.key)
						: `[${found.setting.label}]`) + found.rest
				);
			// `$$cap_appname-cache` is the app's name with the rest of the text as it is
			if (name.startsWith("appname-"))
				return this.id + name.slice("appname".length);
			this.unknown ??= token;
			// a plain reference neo never fills: the app is manual, and the compose text has no CapRover text
			return compose ? reference(keyName(name)) : token;
		});
		return compose ? out.replaceAll("srv-captain--", "") : out;
	}
}

/** Every string of a parsed file worked out, and every name too. */
function walk(node: unknown, names: Names): unknown {
	if (typeof node === "string") return names.text(node, "compose");
	if (Array.isArray(node)) return node.map((item) => walk(item, names));
	if (node && typeof node === "object")
		return Object.fromEntries(
			Object.entries(node).map(([key, value]) => {
				const name = names.text(key, "compose");
				if (name.includes("$")) names.badName = true;
				return [name, walk(value, names)];
			}),
		);
	return node;
}

/** The field of one setting. A default with CapRover text in it is not read; a secret name never keeps a literal default. */
function settingField(
	key: string,
	label: string,
	name: string,
	text: string,
	fail: (reason: string) => void,
	/** The template says in so many words that the default is empty (`defaultValue: ''`). */
	emptyDefault = false,
): Field {
	const generator = GENERATOR.exec(text);
	if (generator)
		return {
			key,
			label,
			type: "generated",
			required: false,
			default: null,
			generator: "HEX_128",
			length: clamp(Number(generator[1]), 8, 128),
		};
	const reads = !text.includes("$$cap_");
	if (!reads) fail(`${label} has a default that neod cannot read`);
	const shown = reads ? plain(text, 500) : "";
	const literal = shown !== "";
	// a placeholder is no value: the owner types one
	const placeholder = literal && isPlaceholder(shown);
	// `-` is read as `_` so that `mariadb-pass` says what `mariadb_pass` says
	const secretName = name.replaceAll("-", "_");
	if (looksSecret(secretName, text)) {
		// a literal default is never stored: neo makes a secret of 32 characters instead, unless it is a credential of a
		// provider that only a placeholder stands for
		if (literal && !(placeholder && isCredential(secretName)))
			return {
				key,
				label,
				type: "generated",
				required: false,
				default: null,
				generator: "PASSWORD_64",
				length: 32,
			};
		return {
			key,
			label,
			type: "secret",
			required: true,
			default: null,
			generator: null,
		};
	}
	if (placeholder)
		return {
			key,
			label,
			type: "text",
			required: true,
			default: null,
			generator: null,
		};
	return {
		key,
		label,
		type: "text",
		required: false,
		default: reads ? plain(text, 500) || null : null,
		generator: null,
		...(reads && emptyDefault && !literal ? { emptyNeedsConfirm: true } : {}),
	};
}

export function convertCaprover(
	input: SourceFiles,
	refused?: Refusal,
	source: CatalogSource = "caprover",
) {
	return attempt(() => {
		// the app is named by its file, in lower case: `$$cap_appname` is that name
		const id = input.id.toLowerCase();
		if (!APP_ID.test(id)) throw new Skip("the file name is not an app id");
		const doc = documentOf(input.compose);
		if (doc.captainVersion !== 5)
			throw new Skip("not a CapRover version 5 template");
		const compose: Obj = { ...doc };
		// CapRover's own keys, and `version`, which Compose 2 ignores and refuses when it is a number
		for (const key of [
			"captainVersion",
			"caproverOneClickApp",
			"caproverLegacyStartup",
			"version",
		])
			delete compose[key];
		const one = object(doc.caproverOneClickApp);
		const variables = array(one.variables);
		if (variables.length > MAX_SETTINGS)
			throw new Skip("it asks for too many settings");

		let manual: string | null = null;
		const fail = (reason: string) => {
			manual ??= reason;
		};
		const taken = new Set(variablesOf(compose));

		// the settings: a name, a label and a field each
		const names = new Names(id);
		const fields = new Map<string, Field>();
		/** The literal defaults neo replaced with a generated secret. */
		const replaced = new Set<string>();
		for (const raw of variables) {
			const v = object(raw);
			const name =
				typeof v.id === "string" ? SETTING_NAME.exec(v.id)?.[1] : undefined;
			if (
				name === undefined ||
				BUILT_IN.has(name) ||
				names.settings.has(name)
			) {
				fail("a setting is declared twice or has a name neod cannot use");
				continue;
			}
			const key = claim(taken, name);
			const label = plain(v.label, 120) || name;
			names.settings.set(name, { key, label });
			const field = settingField(
				key,
				label,
				name,
				textOf(v.defaultValue),
				fail,
				v.defaultValue === "",
			);
			fields.set(key, field);
			const text = textOf(v.defaultValue);
			if (
				field.type === "generated" &&
				!GENERATOR.test(text) &&
				!text.includes("$$cap_")
			)
				replaced.add(text).add(plain(text, 500));
		}

		// the notes: the start and the end of the template's instructions
		const instructions = object(one.instructions);
		const notes = [instructions.start, instructions.end]
			.filter((t): t is string => typeof t === "string")
			.map((t) => plain(names.text(t, "note"), 1000))
			.filter(Boolean);

		// the services: the app's own service is the web address; a name neo cannot use is renamed and makes the app manual
		const hasOwnService = Object.hasOwn(
			object(compose.services),
			"$$cap_appname",
		);
		// the names first, so that a renamed service never takes the name of a later one
		const rawServices = Object.entries(object(compose.services)).map(
			([rawName, raw]) => {
				const name = names.text(rawName, "compose");
				if (name.includes("$")) names.badName = true;
				return { name, raw };
			},
		);
		const serviceNames = new Set(rawServices.map((s) => s.name));
		const extras = new Map<string, Obj>();
		const renamed = new Map<string, string>();
		const services: Obj = {};
		const seen = new Set<string>();
		let spare = 0;
		for (const { name, raw } of rawServices) {
			// two services with one name after substitution: one would be lost, so the app is manual
			if (seen.has(name)) {
				fail("two services get the same name");
				continue;
			}
			seen.add(name);
			const service = object(walk(raw, names));
			const extra = object(service.caproverExtra);
			delete service.caproverExtra;
			// CapRover's note on the image (`documentation: Taken from ...`); Compose refuses the key
			delete service.documentation;
			if (extra.dockerfileLines !== undefined)
				fail("builds its image from Dockerfile lines");
			let key = name;
			if (!ServiceName.safeParse(name).success) {
				fail("a service name is too long or not a name neod can use");
				do {
					key = "service-" + ++spare;
				} while (serviceNames.has(key));
				serviceNames.add(key);
				renamed.set(name, key);
			}
			services[key] = service;
			extras.set(key, extra);
		}

		// the rest of the file (its volumes, networks...), worked out the same way
		const rest: Obj = { ...compose };
		delete rest.services;
		const walked = object(walk(rest, names));

		let web: CatalogApp["web"] = null;
		if (hasOwnService) {
			const extra = extras.get(id) ?? {};
			const hidden =
				extra.notExposeAsWebApp === true || extra.notExposeAsWebApp === "true";
			if (!hidden && extra.containerHttpPort !== undefined) {
				const port = Number(extra.containerHttpPort);
				if (Number.isInteger(port) && port >= 1 && port <= 65535)
					web = { service: id, port };
				else fail("names a web port neod cannot read");
			}
		}

		// the legacy startup: a command or an entrypoint is set on its service; a Dockerfile is manual
		for (const [name, raw] of Object.entries(
			object(walk(object(doc.caproverLegacyStartup), names)),
		)) {
			const setting = object(raw);
			if (setting.dockerfileLines !== undefined)
				fail("builds its image from Dockerfile lines");
			const target = renamed.get(name) ?? name;
			if (!Object.hasOwn(services, target)) continue;
			const service = object(services[target]);
			for (const key of ["command", "entrypoint"])
				if (setting[key] !== undefined) service[key] = setting[key];
		}

		// a service that depends on one the file does not define: Compose refuses the whole file
		for (const service of Object.values(services)) {
			const depends = object(service).depends_on;
			const targets = Array.isArray(depends)
				? depends.map(String)
				: Object.keys(object(depends));
			for (const target of targets)
				if (!Object.hasOwn(services, renamed.get(target) ?? target))
					fail(
						`depends on ${plain(target, 60)}, which the template does not define`,
					);
		}

		if (names.unknown) fail(`uses ${names.unknown}, which neod does not know`);
		if (names.badName) fail("uses a CapRover setting in a name");

		const result: Obj = { ...walked, services };
		// a default neo replaced is still written in a command or a URL: one secret in two places, and only one of them is neo's
		if (appearsIn(result, replaced))
			fail("uses a password in more than one place");
		// the shared limit on references, as a skip (manifest() would throw it past the adapter's own catch)
		variablesOf(result);
		const app = manifest(
			source,
			input,
			result,
			{
				name: one.displayName,
				summary: one.description,
				category: "",
				version: undefined,
				web,
				guided: fields.size > 0,
				seeds: new Set(),
				...(manual ? { manual } : {}),
			},
			refused,
		);

		// the settings: what the template's placeholders stand for replaces what the compose references would have asked
		app.fields = app.fields
			.filter((f) => f.key !== ADDRESS)
			.map((f) => fields.get(f.key) ?? f);
		if (notes.length > 0) app.notes = [...notes, ...(app.notes ?? [])];
		return app;
	});
}
