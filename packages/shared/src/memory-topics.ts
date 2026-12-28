import { memoryLine } from "./memory-fence.js";
import { removeSecrets } from "./memory-secrets.js";

// Topics: general subjects that facts are about. A name comes out of collected text, so what may be one is decided here:
// a few words of plain text, never an address, a path or a secret.

/** Characters of a topic's name. */
export const MEMORY_TOPIC_MAX = 32;
/** Words of a topic's name. */
const WORDS_MAX = 3;
/** Topics of one fact. */
export const MEMORY_FACT_TOPICS = 3;
/** Days after which a fact that was only true for a while fades. */
export const MEMORY_FADE_DAYS = 14;

/** Letters, digits and the little a subject's name needs. No slash, colon, at sign or underscore. */
const PLAIN = /^[\p{L}\p{M}\p{N} &'+.#-]+$/u;
const HOST =
	/\bwww\.|\.(com|org|net|io|de|dev|app|local|lan|home|internal|ts\.net|uk|ch|at|eu|fr|nl|it|es|se|pl|info|xyz|cloud)\b/i;
const ADDRESS = /\b\d{1,3}(\.\d{1,3}){3}\b/;

/** The name as it is kept; null when the value is no name for a topic. */
export function topicName(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 200) return null;
	if (removeSecrets(value).removed > 0) return null;
	const name = memoryLine(value).replace(/\s+/g, " ").trim();
	const length = [...name].length;
	if (length < 2 || length > MEMORY_TOPIC_MAX) return null;
	if (name.split(" ").length > WORDS_MAX) return null;
	if (!PLAIN.test(name) || !/\p{L}/u.test(name)) return null;
	if (HOST.test(name) || ADDRESS.test(name)) return null;
	return name;
}

const singular = (word: string) =>
	word.length > 4 && word.endsWith("ies")
		? `${word.slice(0, -3)}y`
		: word.length > 3 && word.endsWith("s") && !word.endsWith("ss")
			? word.slice(0, -1)
			: word;

/** What two names are the same by: case, spacing, dashes and a plural's end aside. */
export function topicKey(name: string): string {
	return name
		.normalize("NFKC")
		.toLowerCase()
		.split(/[\s\-_]+/)
		.map(singular)
		.join("")
		.replace(/[.'’&+]/g, "");
}
