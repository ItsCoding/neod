import type { ResultPair, ToolResultView } from "@neo/shared";
import type { ViewFacts } from "./index.js";
import { quoted } from "./spoken.js";
import { unfenced } from "./text.js";

/** A word of a field name that is written another way. */
const WORDS: Record<string, string> = {
	acme: "ACME",
	ca: "CA",
	dns: "DNS",
	id: "ID",
	ids: "IDs",
	ipv4: "IPv4",
	ipv6: "IPv6",
	lan: "LAN",
	nas: "NAS",
	neo: "neod",
	ssh: "SSH",
	totp: "two-factor",
	url: "URL",
};

/** `autoUpdate` as "Auto update". A key that is not a field's name is left as it is. */
function fieldName(key: string): string {
	if (!/^[a-z][A-Za-z0-9]*$/.test(key)) return key;
	const said = key
		.split(/(?=[A-Z])/)
		.map((word) => WORDS[word.toLowerCase()] ?? word.toLowerCase())
		.join(" ");
	return said.startsWith("neod")
		? said
		: said.charAt(0).toUpperCase() + said.slice(1);
}

const plain = (value: unknown): string => {
	if (value === true) return "yes";
	if (value === false) return "no";
	return value === null ? "none" : String(value);
};

/** A JSON answer as pairs. Deeper than the page folds, a value stays as JSON text. */
function fold(value: unknown, depth: number): Omit<ResultPair, "name"> {
	if (typeof value !== "object" || value === null)
		return { value: plain(value) };
	const entries = Array.isArray(value)
		? value.map((item) => [undefined, item] as const)
		: Object.entries(value);
	if (depth >= 3 || entries.length === 0)
		return { value: JSON.stringify(value) };
	return {
		pairs: entries.map(([name, item]) => ({
			...(name !== undefined && { name: fieldName(name) }),
			...fold(item, depth + 1),
		})),
	};
}

function json(text: string): ResultPair[] | undefined {
	if (!/^\s*[[{]/.test(text)) return undefined;
	try {
		return fold(JSON.parse(text), 0).pairs;
	} catch {
		return undefined;
	}
}

/** `Name: value`, where the name reads like one: short, starting with a capital, a few words. */
const NAMED = /^([A-Z][\w/-]*(?: [\w/-]+){0,3}): (.+)$/;

function prose(text: string): ResultPair[] {
	const out: ResultPair[] = [];
	let section: ResultPair[] | undefined;
	for (const line of unfenced(text)) {
		const heading = /^## (.*)$/.exec(line)?.[1];
		if (heading !== undefined) {
			section = [];
			out.push({ name: heading, pairs: section });
			continue;
		}
		if (line === "") continue;
		const named = NAMED.exec(line);
		(section ?? out).push(
			named
				? { name: named[1] as string, value: named[2] as string }
				: { value: line },
		);
	}
	return out;
}

/** Of the pairs a tool made, those whose values the text has too: the view holds nothing the text did not. */
function inText(pairs: readonly ResultPair[], text: string): ResultPair[] {
	return pairs.flatMap((pair) => {
		if (pair.pairs) {
			const kept = inText(pair.pairs, text);
			return kept.length > 0 ? [{ ...pair, pairs: kept }] : [];
		}
		return quoted(text, pair.value) !== undefined ? [pair] : [];
	});
}

export function pairsView(text: string, facts?: ViewFacts): ToolResultView {
	const made = inText(facts?.pairs ?? [], text);
	return {
		kind: "pairs",
		pairs: made.length > 0 ? made : (json(text) ?? prose(text)),
	};
}
