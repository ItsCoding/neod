import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parseDotenv } from "./dotenv.js";
import { envFileLine, envFileValue, writeEnvFile } from "./envfile.js";
import { expectGolden } from "./golden.js";
import { HOSTILE_VALUES } from "./hostile-values.js";

const { LONG: _long, ...GOLDEN_VALUES } = HOSTILE_VALUES;

describe("envFileLine", () => {
	test("the golden file holds the encoding of the hostile values", () => {
		const text = Object.entries(GOLDEN_VALUES)
			.map(([k, v]) => `${envFileLine(k, v)}\n`)
			.join("");
		expectGolden("hostile.env", text);
	});

	test("every line is one line and one assignment", () => {
		for (const [key, value] of Object.entries(HOSTILE_VALUES)) {
			const line = envFileLine(key, value);
			expect(line.split("\n"), key).toHaveLength(1);
			expect(line.startsWith(`${key}="`), key).toBe(true);
			expect(line.endsWith('"'), key).toBe(true);
		}
	});

	test("the escapes are exactly backslash, quote, dollar, newline, carriage return and tab", () => {
		expect(envFileValue('a\\b"c$d\ne\rf\tg')).toBe(
			'"a\\\\b\\"c\\$d\\ne\\rf\\tg"',
		);
		expect(envFileValue("")).toBe('""');
	});

	test("our own reader gives the original value back for every hostile value", () => {
		for (const [key, value] of Object.entries(HOSTILE_VALUES)) {
			const parsed = parseDotenv(`${envFileLine(key, value)}\n`);
			expect(parsed.skipped, key).toEqual([]);
			expect(parsed.entries, key).toEqual([{ key, value }]);
		}
	});

	test("a NUL and broken Unicode are INVALID with the reason", () => {
		expect(() => envFileLine("A", "a\0b")).toThrow(/NUL/);
		expect(() => envFileLine("A", "a\uD800b")).toThrow(/valid Unicode/);
	});

	test("a hostile key is INVALID before anything is written", () => {
		for (const key of [
			"",
			"1A",
			"A-B",
			"A B",
			"A=B",
			"A\nB",
			"$(x)",
			"a".repeat(129),
		])
			expect(() => envFileLine(key, "v"), key).toThrow(
				/not a valid variable name/,
			);
	});
});

describe("writeEnvFile", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "neo-envfile-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("writes 0600 atomically and replaces the file", () => {
		const path = join(dir, "state", "secrets.env");
		writeEnvFile(path, [{ key: "A", value: "1" }]);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "state")).mode & 0o777).toBe(0o700);
		writeEnvFile(path, [{ key: "B", value: "2" }]);
		expect(readFileSync(path, "utf8")).toBe('B="2"\n');
	});

	test("a refused value writes nothing", () => {
		const path = join(dir, "x.env");
		expect(() => writeEnvFile(path, [{ key: "A", value: "\0" }])).toThrow();
		expect(() => statSync(path)).toThrow();
	});
});
