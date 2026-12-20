import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { EnvKey, NeoError } from "@neo/shared";
import { writeFileAtomic } from "./compose-file.js";

/**
 * The one serialiser of a line of an env file that Compose reads (`--env-file`, D3). Always `KEY="value"`: in double
 * quotes Compose keeps spaces and `#`, and the escapes below are exactly the ones its dotenv parser undoes (proved
 * against the pinned Compose in `tests/integration-real/envfile.test.ts`, on the values of the golden file):
 *
 * - `\` becomes `\\`, `"` becomes `\"`, `$` becomes `\$` (an unescaped `$` would be interpolated, `$$` collapses to `$`),
 * - a line feed, carriage return and tab become `\n`, `\r`, `\t` (a raw newline would end the entry).
 *
 * Every other character, control characters and any Unicode included, passes unchanged. A value Compose cannot carry
 * (a NUL, text that is not valid Unicode) is INVALID with the reason.
 */
const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Whether `text` is valid Unicode (no lone surrogate, which UTF-8 cannot carry). */
export const isWellFormedText = (text: string): boolean =>
	!LONE_SURROGATE.test(text);

export function envFileValue(value: string): string {
	if (value.includes("\0"))
		throw new NeoError("INVALID", "a value must not contain a NUL character");
	if (!isWellFormedText(value))
		throw new NeoError("INVALID", "a value must be valid Unicode text");
	return `"${value
		.replaceAll("\\", "\\\\")
		.replaceAll('"', '\\"')
		.replaceAll("$", "\\$")
		.replaceAll("\n", "\\n")
		.replaceAll("\r", "\\r")
		.replaceAll("\t", "\\t")}"`;
}

export function envFileLine(key: string, value: string): string {
	if (!EnvKey.safeParse(key).success)
		throw new NeoError("INVALID", "not a valid variable name");
	return `${key}=${envFileValue(value)}`;
}

/** An env file at `path`, written atomically with mode `mode` (default 0600) in a folder of 0700. */
export function writeEnvFile(
	path: string,
	entries: { key: string; value: string }[],
	mode = 0o600,
): void {
	const text = entries.map((e) => `${envFileLine(e.key, e.value)}\n`).join("");
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	writeFileAtomic(path, text, { mode, dirMode: 0o700 });
}
