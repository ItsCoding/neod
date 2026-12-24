// The YAML of a compose file as neod reads it before Compose does. Compose has a parser of its own (Go's, an older or a newer
// one by its version), so what the two may take differently is refused here, not imitated: `include` and `extends`, which no
// second check covers, are taken only in the few plain forms below. So is a file that would keep the server busy: what aliases
// and merge keys stand for is added up before anything is built from it.
import {
	isAlias,
	isMap,
	isPair,
	isScalar,
	isSeq,
	type Node,
	parseAllDocuments,
	visit,
} from "yaml";

/**
 * A file neod reads as YAML, in the server process: the largest app template of the public stores is 149 kB, the editor
 * takes 256 kB, and a file of this size made to be slow takes neod about two seconds.
 */
export const MAX_YAML = 512 * 1024;
/** How much aliases and merge keys may add to what is written, for all files of one stack: far above any app template. */
export const MAX_GROWN = 200_000;
/** Each alias costs a walk over its document. The app templates of the public stores have a few dozen. */
const MAX_ALIASES = 2000;

export type ComposeYaml =
	| {
			docs: unknown[];
			/** Values written over more than one line. */
			folded: Set<string>;
			/** What aliases and merge keys add, in values. */
			grown: number;
	  }
	| { why: string; line: number | null; code?: "env-file" };

/** Line breaks only Compose's parser takes for one, and encodings only it decodes: the two would read different files. */
const READ_DIFFERENTLY = /[\0\u0085\u2028\u2029]|(?!^)\uFEFF|^\uFFFD/;
const PLAIN_TAG = /^tag:yaml\.org,2002:(?:str|int|float|bool|null|map|seq)$/;
const YAML_TAG = "tag:yaml.org,2002:";
/** Go ends an anchor's name at any other character, and reads on from there. */
const ANCHOR = /^[\w-]+$/;
/** The keys of a service under which `!reset` and `!override` cannot change which file is read. */
const OVERRIDABLE = new Set(
	`cap_add cap_drop command configs depends_on deploy devices dns entrypoint environment expose extra_hosts healthcheck
	image labels networks ports restart secrets volumes`.split(/\s+/),
);

// ---- the forms of `include` and `extends` that are taken ----

/**
 * A path below the stack's folder as neod and every Compose take it: nothing that is filled in, fetched or expanded. (`@`
 * begins a folder's name, as in `packages/@example/api`: elsewhere it is part of an address.)
 */
const PATH =
	/^(?!\/|.*(?:[^/]@|(?:^|\/)github\.com(?:\/|$)|\.git(?:\/|$)))[\w.@+/-](?:[\w.@+ /-]{0,510}[\w.@+/-])?$/i;
const SERVICE = /^[\w.-]{1,128}$/;
/** Without quotes a number, a date or a word of its own for one YAML reader or another: everything made of what those hold. */
const NOT_TEXT =
	/^(?:(?=.*\d)[-+.\d][\da-fotxz_:.+ -]*|y|n|yes|no|on|off|true|false|null)$/i;

const INCLUDE =
	"an include is not written in a form neod takes ({line}). Write a list of plain paths below the stack's folder (./sub/compose.yaml), or of entries with only path, env_file and project_directory, each such a path: letters without accents (a to z), digits, spaces and . _ - + only, an @ only where a name begins, no address, no variable, and a name that looks like a number in quotes";
const EXTENDS =
	"an extends is not written in a form neod takes ({line}). Write the name of a service, or service and file, the file as a plain path below the stack's folder (./common.yaml): letters without accents (a to z), digits, spaces and . _ - + only, an @ only where a name begins, no address, no variable, and a name that looks like a number in quotes";

/** Whether `node` is a text that fits `form`, written on one line just as it is, so that every YAML reader has the same. */
const isText = (node: unknown, form: RegExp, plain: string): boolean => {
	if (!isScalar(node) || node.tag || !node.range) return false;
	const { value } = node;
	if (typeof value !== "string" || !form.test(value)) return false;
	const written = plain.slice(node.range[0], node.range[1]);
	return written === value
		? !NOT_TEXT.test(value)
		: written === `"${value}"` || written === `'${value}'`;
};

/** Whether `node` is a mapping with `needed` and no other keys than those of `parts`, each value in its form. */
const isEntry = (
	node: unknown,
	needed: string,
	parts: Record<string, (value: unknown) => boolean>,
): boolean =>
	isMap(node) &&
	!node.tag &&
	node.has(needed) &&
	node.items.every(
		({ key, value }) =>
			isScalar(key) &&
			typeof key.value === "string" &&
			Object.hasOwn(parts, key.value) &&
			parts[key.value]?.(value),
	);

function isInclude(node: unknown, plain: string): boolean {
	const path = (value: unknown) => isText(value, PATH, plain);
	const paths = (value: unknown) =>
		isSeq(value) ? !value.tag && value.items.every(path) : path(value);
	return (
		isSeq(node) &&
		!node.tag &&
		node.items.every(
			(item) =>
				path(item) ||
				isEntry(item, "path", {
					path: (value) =>
						paths(value) && !(isSeq(value) && value.items.length === 0),
					env_file: paths,
					project_directory: path,
				}),
		)
	);
}

function isExtends(node: unknown, plain: string): boolean {
	const service = (value: unknown) => isText(value, SERVICE, plain);
	return (
		service(node) ||
		isEntry(node, "service", {
			service,
			file: (value) => isText(value, PATH, plain),
		})
	);
}

// ---- reading ----

const TOO_MUCH = {
	why: "its aliases and merge keys stand for more than neod reads. Write the repeated parts out less often",
	line: null,
} as const;

interface Size {
	/** Values once every alias is written out. */
	all: number;
	/** Keys that merging copies. */
	copied: number;
	/** Keys of this mapping, merged ones included (of a list: of all its items). */
	keys: number;
}
const ONE: Size = { all: 1, copied: 0, keys: 0 };
const NONE: Size = { all: 0, copied: 0, keys: 0 };

const isMergeKey = (key: unknown): boolean =>
	isScalar(key) &&
	(typeof key.value === "symbol" ||
		(key.value === "<<" && (!key.type || key.type === "PLAIN")));

/**
 * What a compose text asks for, for a look at one thing in it (a bind, a label): read as leniently as YAML allows, and no
 * longer than a compose file neod deploys may take. Null when it is not one YAML document or stands for too much.
 */
export function looseYaml(text: string): { doc: unknown } | null {
	const docs = looseDocuments(text);
	return docs && docs.length <= 1 ? { doc: docs[0] } : null;
}

/** The same for a file of any number of documents, up to `max` characters. */
export function looseDocuments(text: string, max = MAX_YAML): unknown[] | null {
	if (text.length > max) return null;
	const read = readYaml(text, MAX_GROWN, false);
	return "why" in read ? null : read.docs;
}

/** A compose file neod judges before Compose reads it: anything the two may take differently is refused. */
export const composeYaml = (text: string, room = MAX_GROWN): ComposeYaml =>
	READ_DIFFERENTLY.test(text)
		? {
				why: "it holds an unusual line break or is not UTF-8. Save it as plain UTF-8 text",
				line: null,
			}
		: readYaml(text, room, true);

function readYaml(text: string, room: number, strict: boolean): ComposeYaml {
	const plain = text.replace(/\r\n?/g, "\n");
	const lineAt = (offset: number) => plain.slice(0, offset).split("\n").length;
	const refusal = (why: string, node?: unknown, code?: "env-file") => {
		const at = (node as Node | null | undefined)?.range?.[0];
		const line = at === undefined ? null : lineAt(at);
		return {
			why: why.replace(" ({line})", line === null ? "" : ` (line ${line})`),
			line,
			...(code ? { code } : {}),
		};
	};
	try {
		// (no duplicate-key check of the library: it is quadratic; the keys are checked below)
		const parsed = parseAllDocuments(plain, {
			merge: true,
			uniqueKeys: false,
			prettyErrors: false,
		});
		const docs: unknown[] = [];
		const folded = new Set<string>();
		let grown = 0;
		for (const doc of Array.isArray(parsed) ? parsed : []) {
			const broken = doc.errors[0];
			if (broken) {
				const line = lineAt(broken.pos[0]);
				return {
					why: `it is not YAML neod can read (line ${line}). Fix that line`,
					line,
				};
			}
			const tags = doc.directives?.tags ?? {};
			if (
				strict &&
				(doc.directives?.yaml.explicit ||
					Object.keys(tags).length !== 1 ||
					tags["!!"] !== YAML_TAG)
			)
				return refusal(
					"it starts with a %YAML or %TAG line, which changes how it is read. Take the line away",
				);

			let refused: Exclude<ComposeYaml, { docs: unknown[] }> | null = null;
			const refuse = (why: string, node: unknown, code?: "env-file") => {
				refused = refusal(why, node, code);
				return visit.BREAK;
			};
			const anchors = new Map<string, unknown>();
			const targets = new Map<unknown, unknown>();
			let written = 0;
			visit(doc, {
				Node(_key, node, path) {
					written += 1;
					const { tag, anchor } = node as { tag?: string; anchor?: string };
					const name = isAlias(node) ? node.source : anchor;
					if (strict && name !== undefined && !ANCHOR.test(name))
						return refuse(
							"an anchor or alias name holds other characters than letters, digits, - and _ ({line}). Rename it",
							node,
						);
					if (isAlias(node)) {
						targets.set(node, anchors.get(node.source));
						if (targets.size > MAX_ALIASES) {
							refused = TOO_MUCH;
							return visit.BREAK;
						}
						return undefined;
					}
					if (anchor !== undefined) anchors.set(anchor, node);
					if (!strict) return undefined;

					if (tag && !PLAIN_TAG.test(tag)) {
						// only at a key of a service: document, map, `services`, map, the service, map, the key
						const [, , top, , , , pair] = path;
						const ok =
							(tag === "!reset" || tag === "!override") &&
							!anchor &&
							path.length === 7 &&
							isPair(top) &&
							isScalar(top.key) &&
							top.key.value === "services" &&
							isPair(pair) &&
							pair.value === node &&
							isScalar(pair.key) &&
							OVERRIDABLE.has(String(pair.key.value));
						if (!ok)
							return refuse(
								"it uses a YAML tag neod does not judge ({line}). Take the tag away",
								node,
							);
					}

					if (isScalar(node)) {
						if (
							node.type === "PLAIN" &&
							/^[?:]/.test(node.source ?? "") &&
							path.some((p) => (isMap(p) || isSeq(p)) && p.flow)
						)
							return refuse(
								"it starts a word with ? or : inside { } or [ ] ({line}). Put the word in quotes",
								node,
							);
						const range = node.range;
						if (
							typeof node.value === "string" &&
							range &&
							plain.slice(range[0], range[1]).trimEnd().includes("\n")
						)
							folded.add(node.value);
						return undefined;
					}

					if (!isMap(node)) return undefined;
					const keys = new Set<string>();
					for (const item of node.items) {
						const key = item.key;
						if (key === null || key === undefined) continue;
						if (!isScalar(key))
							return refuse(
								"a key is a list, a map or an alias ({line}). Write it as a plain word",
								key,
							);
						if (
							key.tag &&
							(typeof key.value === "symbol" || key.value === "<<")
						)
							return refuse(
								"it holds a merge key with a tag ({line}). Write it as <<",
								key,
							);
						const word = String(key.value);
						if (keys.has(word))
							return refuse(
								"it names a key twice ({line}), which Compose does not allow. Keep one",
								key,
							);
						keys.add(word);
						// (wherever it stands: a merge key can bring it into a service)
						if (word === "extends" && !isExtends(item.value, plain))
							return refuse(EXTENDS, key, "env-file");
					}
					return undefined;
				},
			});
			if (refused) return refused;
			// what else the library warns of is a shape it is not sure about itself (a tag is judged above)
			if (strict && doc.warnings.some((w) => w.code !== "TAG_RESOLVE_FAILED"))
				return refusal(
					"it is written in a way YAML readers take differently. Write it plainly",
				);

			// the aliases are measured, not followed: a few lines can stand for more than any memory holds
			const sizes = new Map<unknown, Size | "open">();
			let looped = false;
			const measure = (node: unknown): Size => {
				// (a key without a value is not a value written)
				if (node === null || node === undefined) return NONE;
				const found = isAlias(node) ? targets.get(node) : node;
				if (!isMap(found) && !isSeq(found) && !isPair(found)) return ONE;
				const known = sizes.get(found);
				if (known === "open") looped = true;
				if (known) return known === "open" ? ONE : known;
				sizes.set(found, "open");
				const size = { all: 1, copied: 0, keys: 0 };
				const add = (child: unknown) => {
					const of = measure(child);
					size.all += of.all;
					size.copied += of.copied;
					return of;
				};
				const pair = (key: unknown, value: unknown) => {
					add(key);
					const of = add(value);
					if (isMergeKey(key)) {
						size.copied += of.keys;
						size.keys += of.keys;
					} else size.keys += 1;
				};
				if (isPair(found)) pair(found.key, found.value);
				else if (isMap(found))
					for (const item of found.items) pair(item.key, item.value);
				else
					for (const item of found.items) {
						const of = add(item);
						size.keys += of.keys;
					}
				sizes.set(found, size);
				return size;
			};
			const whole = measure(doc.contents);
			if (looped)
				return refusal("an alias stands inside what it names. Take it out");
			grown += Math.max(0, whole.all + whole.copied - written);
			if (grown > room) return TOO_MUCH;
			// (the library's own limit walks the document once for every anchor; what it guards against is measured above)
			const value = doc.toJS({ maxAliasCount: -1 });
			// (judged where it is written: one that a merge key brings in has no place of its own)
			const include = isMap(doc.contents)
				? doc.contents.get("include", true)
				: undefined;
			if (strict && (value?.include ?? null) !== null)
				if (!isInclude(include, plain))
					return refusal(INCLUDE, include, "env-file");
			docs.push(value);
		}
		return { docs, folded, grown };
	} catch {
		return {
			why: "it is not YAML neod can read (an alias to nothing, or nested too deep). Fix that",
			line: null,
		};
	}
}
