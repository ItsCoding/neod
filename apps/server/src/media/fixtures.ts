import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type MediaProbe, parseProbe } from "./probe.js";

const DIR = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures");

/** The raw ffprobe JSON of a fixture (test helper). */
export function fixtureJson(name: string): unknown {
	return JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8"));
}

/** A fixture parsed into a probe (test helper). */
export function fixtureProbe(name: string): MediaProbe {
	return parseProbe(fixtureJson(name));
}
