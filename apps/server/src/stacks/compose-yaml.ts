// The YAML of a compose file as neod reads it before Compose does. Compose has a parser of its own (Go's, an older or a newer
// one by its version), so what the two may take differently is refused here, not imitated. So is a file that would keep the
// server busy: what aliases and merge keys stand for is added up before anything is built from it.
import {
	isAlias,
	isMap,
	isPair,
	isScalar,
	isSeq,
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
	| { why: string; line: number | null; grows?: true };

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

const TOO_MUCH = {
	why: "its aliases and merge keys stand for more than neod reads. Write the repeated parts out less often",
	line: null,
	grows: true,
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

export function composeYaml(text: string, room = MAX_GROWN): ComposeYaml {
	if (READ_DIFFERENTLY.test(text))
		return {
			why: "it holds an unusual line break or is not UTF-8. Save it as plain UTF-8 text",
			line: null,
		};
	const plain = text.replace(/\r\n?/g, "\n");
	const lineAt = (offset: number) => plain.slice(0, offset).split("\n").length;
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
				doc.directives?.yaml.explicit ||
				Object.keys(tags).length !== 1 ||
				tags["!!"] !== YAML_TAG
			)
				return {
					why: "it starts with a %YAML or %TAG line, which changes how it is read. Take the line away",
					line: null,
				};

			let refused: { why: string; line: number | null } | null = null;
			const refuse = (why: string, node: unknown) => {
				const at = (node as { range?: [number] } | null)?.range?.[0];
				const line = at === undefined ? null : lineAt(at);
				refused = {
					why: line === null ? why : why.replace("{line}", `line ${line}`),
					line,
				};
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
					if (name !== undefined && !ANCHOR.test(name))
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
					}
					return undefined;
				},
			});
			if (refused) return refused;
			// what else the library warns of is a shape it is not sure about itself (a tag is judged above)
			if (doc.warnings.some((w) => w.code !== "TAG_RESOLVE_FAILED"))
				return {
					why: "it is written in a way YAML readers take differently. Write it plainly",
					line: null,
				};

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
				return {
					why: "an alias stands inside what it names. Take it out",
					line: null,
				};
			grown += Math.max(0, whole.all + whole.copied - written);
			if (grown > room) return TOO_MUCH;
			// (the library's own limit walks the document once for every anchor; what it guards against is measured above)
			docs.push(doc.toJS({ maxAliasCount: -1 }));
		}
		return { docs, folded, grown };
	} catch {
		return {
			why: "it is not YAML neod can read (an alias to nothing, or nested too deep). Fix that",
			line: null,
		};
	}
}
