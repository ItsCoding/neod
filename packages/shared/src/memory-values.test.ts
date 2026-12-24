import { describe, expect, test } from "vitest";
import { blankAssignments, valueCutter } from "./memory-values.js";

// Made-up files and values only. No value has a shape or a name that gives it away: only the file it stands in does.

const VALUE = "VALUEq7-lantern-9";
const OTHER = "VALUE#marsh$2 wren";
const ENV = [
	"# made up",
	"INTERNAL_HOST=db-7.corp.example.com",
	`SOMETHING=${VALUE}`,
	`export PHRASE="${OTHER}"`,
	"DEBUG=true",
	"PORT=3000",
	"APP_NAME=garden-planner",
	"ADDRESS=https://example.com/api",
	"LOG_LEVEL=debug",
].join("\n");
const PEM = [
	"-----BEGIN MADE UP-----",
	"VALUEb3BlbnNzaC1rZXktdjEAAAAABG5vbmU",
	"VALUEAAAAEbm9uZQAAAAAAAAABAAAAMwAA",
	"-----END MADE UP-----",
].join("\n");
const cut = valueCutter([ENV, PEM], ["garden-planner"]);

const stays = (text: string) => expect(cut(text)).toBe(text);

const base64 = (text: string) => Buffer.from(text).toString("base64");

describe("a value of a secret file is cut wherever it stands", () => {
	test.each([
		["a diff whose header is gone", `+SOMETHING=${VALUE}\n KEEP`],
		["a diff's lines alone", `-SOMETHING=${VALUE}\n+SOMETHING=x`],
		[
			"a patch inside JSON",
			`[{"filename":"KEEP","patch":"@@ -1 +1 @@\\n-X\\n+SOMETHING=${VALUE}"}]`,
		],
		["lines without names", `${VALUE}\nKEEP`],
		["inside a sentence", `the answer is ${VALUE}, KEEP it`],
		["in quotes with a sign", `PHRASE is "${OTHER}" KEEP`],
		["shell escaping", 'echo "VALUE#marsh\\$2 wren" KEEP'],
		["JSON escaping", `{"a":${JSON.stringify(OTHER)},"b":"KEEP"}`],
		[
			"URL encoding",
			`https://h.example.com/?q=${encodeURIComponent(OTHER)}&KEEP=1`,
		],
		["base64", `KEEP ${base64(VALUE)}`],
		["base64 of the value and more", `KEEP ${base64(`${VALUE}\n`)}`],
		["base64 without its padding", `KEEP ${base64(OTHER).replace(/=+$/, "")}`],
		[
			"a key's line, wrapped in anything",
			"> VALUEb3BlbnNzaC1rZXktdjEAAAAABG5vbmU KEEP",
		],
		[
			"rg --json",
			`{"data":{"lines":{"text":"SOMETHING=${VALUE}\\n"}},"KEEP":1}`,
		],
	])("%s", (_name, text) => {
		const out = cut(text);
		expect(out).not.toContain("VALUE");
		expect(out).not.toContain(base64(VALUE).slice(0, 16));
		expect(out).toContain("[secret removed");
		if (text.includes("KEEP")) expect(out).toContain("KEEP");
	});
});

describe("ordinary words and addresses", () => {
	test.each([
		"it is true that garden-planner runs on port 3000",
		"see https://example.com/api for more, debug as you like",
		"ping db-7.corp.example.com",
		"localhost:3000 and 127.0.0.1",
	])("stay where they stand alone: %s", (text) => stays(text));

	test.each([
		["a line of the file", "DEBUG=true"],
		["behind a diff's mark", "+PORT=3000"],
		["behind a search's path", "config/x:12:APP_NAME=garden-planner"],
		["behind a number", "     7\tLOG_LEVEL=debug"],
		["a line with a host", "  INTERNAL_HOST=db-7.corp.example.com"],
	])("go as a whole line of the file: %s", (_name, text) => {
		const out = cut(`KEEP\n${text}\nKEEP2`);
		expect(out).toContain("[secret removed");
		expect(out).not.toContain(
			text
				.trim()
				.split(/\t|:12:|^\+/)
				.at(-1),
		);
		expect(out).toContain("KEEP2");
	});

	test("short words of a file are no values", () => {
		const short = valueCutter(["A=abc\n}\n{\n[x]\n"], []);
		expect(short("an abc } { [x] here")).toBe("an abc } { [x] here");
	});
});

describe("what other files hold", () => {
	test.each([
		[
			"JSON",
			'{\n  "client_secret": "VALUE-json-secret-1"\n}',
			"VALUE-json-secret-1",
		],
		[
			"netrc",
			"machine example.com login user password VALUE-netrc-2",
			"VALUE-netrc-2",
		],
		["pgpass", "db.example.com:5432:app:user:VALUE-pgpass-3", "VALUE-pgpass-3"],
		[
			"a URL with a password",
			"DATABASE_URL=postgres://app:VALUE-url-4@db.example.com/app",
			"VALUE-url-4",
		],
		["a token alone", "VALUEtokenaloneinafile5", "VALUEtokenaloneinafile5"],
		["YAML", "key:\n  password: VALUE-yaml-6 # why", "VALUE-yaml-6"],
	])("%s", (_name, file, value) => {
		expect(valueCutter([file], [])(`x ${value} y`)).toBe(
			"x [secret removed: secret file] y",
		);
	});
});

test("20 MB of conversation with 50 files of secrets is cut in a few seconds", () => {
	const files = Array.from({ length: 50 }, (_, f) =>
		Array.from(
			{ length: 30 },
			(_, k) => `NAME_${f}_${k}=VALUE-${f}-${k}-${"q7xk2".repeat(3)}`,
		).join("\n"),
	);
	const line =
		"const answer = await compute(first, second); // ordinary code\n";
	const piece = `${line.repeat(1_000)}VALUE-7-3-${"q7xk2".repeat(3)}\n`;
	const pieces = Array.from(
		{ length: Math.ceil((20 * 1024 * 1024) / piece.length) },
		() => piece,
	);
	const before = performance.now();
	const cutter = valueCutter(files, []);
	for (const text of pieces) expect(cutter(text)).not.toContain("VALUE");
	// a hook may run 10 s of its own; the whole of such a conversation is sent in many pieces
	expect(performance.now() - before).toBeLessThan(8_000);
}, 30_000);

describe("a name in capitals with its value, wherever it comes from", () => {
	test.each([
		["=", "SMTP_HOST=VALUE"],
		["a diff's line", "+A=VALUE"],
		["a removed line", "-ENCRYPTION_SALT=VALUE"],
		["a search's line", "src/a.ts:3:API_KEY=VALUE"],
		["export", 'export TOKEN="VALUE and more"'],
		["YAML", "  SIGNING_KEY: VALUE"],
		["JSON", '  "LICENSE_KEY": "VALUE",'],
		["a value of many words", "DB_PASS: VALUE with VALUE"],
		["inside a patch in JSON", '"patch":"@@ -1 +1 @@\\n+A=VALUE"'],
	])("loses the value: %s", (_name, text) => {
		const out = blankAssignments(text);
		expect(out).not.toContain("VALUE");
		expect(out).toContain("[secret removed");
		expect(blankAssignments(out)).toBe(out);
	});

	test.each([
		"ERROR: ENOENT",
		"WARNING: the file is old",
		"INFO: done",
		"TODO: later",
		"Error: not found",
		"if (A == B) {}",
		"const x=1",
		"C:\\tools\\a.exe",
		"NOTE: see README: there",
		"ERROR: file not found",
		"A=",
	])("stays: %s", (text) => {
		expect(blankAssignments(text)).toBe(text);
	});

	test("keeps the name", () => {
		expect(blankAssignments("SMTP_HOST=mail\nnext")).toBe(
			"SMTP_HOST=[secret removed: password]\nnext",
		);
	});

	test("a long line is read in one pass", () => {
		for (const unit of ["A", "A:", "A=", " ", "+ ", "a:1:", "export "]) {
			const text = unit.repeat(Math.ceil(64_000 / unit.length));
			const before = performance.now();
			blankAssignments(text);
			expect(performance.now() - before).toBeLessThan(300);
		}
	});
});
