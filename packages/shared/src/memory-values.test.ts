import { describe, expect, it, test } from "vitest";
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

	test("a file of quotes that do not end is read in one pass", () => {
		const before = performance.now();
		valueCutter(
			[{ text: `K=${'\\"'.repeat(80_000)}`, path: "/p/.env", settings: false }],
			[],
		);
		expect(performance.now() - before).toBeLessThan(3_000);
	});
});

const V = "VALUEq7-lantern-9";

describe("a value is found in every usual shape of a secret file", () => {
	test.each<[string, string, string?]>([
		["a plain one", `K=${V}`],
		["Windows line ends", `K=${V}\r\nZ=1\r\n`],
		["export and a comment", `export K="${V}" # what it is for`],
		["single quotes", `K='${V}'`],
		["spaces around the sign", `K = ${V}`],
		["a name with a space", `the key = ${V}`],
		["words in quotes", `K="${V} second half"`, `${V} second half`],
		[
			"quotes over two lines, the first",
			`K="${V} words here\nlast ones"`,
			`${V} words here`,
		],
		[
			"quotes over two lines, the last",
			`K="first words here\n${V} and more"`,
			`${V} and more`,
		],
		[
			"a key on one line with its line ends written out",
			`K="-----BEGIN X PRIVATE KEY-----\\n${V}abc\\n-----END X PRIVATE KEY-----"`,
			`${V}abc`,
		],
		["a dollar shown twice", "K='VALUE$q7abc'", "VALUE$$q7abc"],
		["switched off with a comment sign", `# K=${V}`],
		["a connection string", `CONN=Server=db;User Id=sa;Password=${V};`],
		["the password of an address", `URL=postgres://app:${V}@db.example.com/x`],
		[
			"the same, written as addresses write it",
			"URL=postgres://app:VALUE%23q7@db.example.com/x",
			"VALUE#q7",
		],
		["a token in an address", `URL=https://h.example.com/x?a=1&token=${V}`],
		["Laravel's base64", `APP_KEY=base64:${V}`],
		["a header", `H="Authorization: Bearer ${V}"`],
		["an option", `CMD=redis-server --requirepass ${V}`],
		[".npmrc", `//registry.example.com/:_authToken=${V}`],
		["a list in YAML", `keys:\n  - ${V}`],
		["a pair in a list in YAML", `env:\n  - name: X\n    value: ${V}`],
		["a block in YAML", `phrase: |\n  ${V} and more\nnext: 1`, `${V} and more`],
		["a folded block in YAML", `a:\n  b: >-\n    ${V} x y\n`, `${V} x y`],
		["YAML with a comment", `a:\n  password: ${V} # why`],
		["JSON", `{"a":{"b":"${V}"}}`],
		["JSON over lines", `{\n  "tokens": [\n    "${V}"\n  ]\n}`],
		["INI", `[pypi]\npassword = ${V}`],
		["properties without a sign", `spring.datasource.password ${V}`],
		["netrc", `machine h\n  login u\n  password ${V}`],
		["pgpass", `db.example.com:5432:app:user:${V}`],
		["htpasswd", `user:${V}`],
		["XML", `<pw>${V}</pw>`],
		["HCL", `m = { a = "${V}" }`],
		["PowerShell", `$env:K = '${V}'`],
		["a token alone", V],
		[
			"a private key",
			`-----BEGIN PRIVATE KEY-----\n${V}\n-----END PRIVATE KEY-----`,
		],
	])("%s", (_name, file, value = V) => {
		const cutter = valueCutter([file], []);
		const out = cutter(`KEEP it ${value} KEEP2`);
		expect(out).not.toContain("VALUE");
		expect(out).toBe("KEEP it [secret removed: secret file] KEEP2");
	});

	test.each<[string, string, string]>([
		["a number", "PIN=4821", "4821"],
		["a longer number", "DOOR_PIN=93481277", "93481277"],
		["short, of both cases and a digit", "DOOR=jaUuvysy9", "jaUuvysy9"],
		["a word", "DB_PASSWORD=sunflower", "sunflower"],
		["a short one", "password: ab12", "ab12"],
		["camelCase", '{"clientSecret":"sunflower"}', "sunflower"],
		["a name around it", "passwords:\n  db: sunflower", "sunflower"],
		[
			"what looks like a host",
			"API_TOKEN=sunflower7ab.lantern",
			"sunflower7ab.lantern",
		],
	])("under a name that says secret: %s", (_name, file, value) => {
		expect(valueCutter([file], [])(`it is ${value}, KEEP`)).toBe(
			"it is [secret removed: secret file], KEEP",
		);
	});

	test("a word that is a secret is not cut out of longer words", () => {
		const cutter = valueCutter(["PASSWORD=sunflower"], []);
		expect(cutter("sunflowers and sunflower")).toBe(
			"sunflowers and [secret removed: secret file]",
		);
	});

	test("a part from its beginning goes too", () => {
		const cutter = valueCutter(["K=VALUEq7xk2q7xk2q7xk2q7xk2"], []);
		expect(cutter("KEEP VALUEq7xk2q7x… KEEP")).toBe(
			"KEEP [secret removed: secret file]… KEEP",
		);
	});
});

describe("ordinary words stay where they are no whole line", () => {
	const TEXT =
		"Add an index to the database; the migration runs a single time, uses sqlite in Laravel tests, and the frontend settings page on eu-central-1 calls the customer-service health endpoint. The dashboard shows garden_dev, see /var/www/app and https://example.com/api, port 8080, at 2026-01-02.";
	test.each([
		[
			"Laravel",
			"SESSION_DRIVER=database\nLOG_STACK=single\nDB_CONNECTION=sqlite\nQUEUE_CONNECTION=database\nCACHE_STORE=database\nFILESYSTEM_DISK=local\nDB_PASSWORD=password\n",
		],
		[
			"comments",
			"# Stripe account dashboard\n# login settings of the frontend\n# password: ask for the database\n; Token: see the settings page\nA=1\n",
		],
		[
			"plain settings",
			"SERVICE=frontend\nREGION=eu-central-1\nDB_NAME=garden_dev\nROOT=/var/www/app\nURL=https://example.com/api\nPORT=8080\nSINCE=2026-01-02\n",
		],
		[
			"YAML",
			"spring:\n  application:\n    name: customer-service\n  include: health\n",
		],
		[
			"a public certificate",
			"-----BEGIN CERTIFICATE-----\nendpoint\nsettings\n-----END CERTIFICATE-----\n",
		],
		["a template", "API_KEY=your-api-key\nTOKEN=<token>\nSECRET=changeme\n"],
	])("%s", (_name, file) => {
		expect(valueCutter([file], ["app"])(TEXT)).toBe(TEXT);
	});

	test("and go as the lines they are", () => {
		const cutter = valueCutter(["SESSION_DRIVER=database\n"], []);
		expect(cutter("a\nSESSION_DRIVER=database\nb")).toBe(
			"a\n[secret removed: secret file]\nb",
		);
		expect(cutter("web-1  | SESSION_DRIVER=database")).toBe(
			"[secret removed: secret file]",
		);
	});

	test("of a settings file only what is surely a secret goes", () => {
		const file = {
			settings: true,
			text: "services:\n  db:\n    image: postgres:17-alpine\n    environment:\n      POSTGRES_PASSWORD: sunflower7\n      POSTGRES_DB: garden_planner_two\n",
		};
		const cutter = valueCutter([file], []);
		expect(cutter("image: postgres:17-alpine\ngarden_planner_two")).toBe(
			"image: postgres:17-alpine\ngarden_planner_two",
		);
		expect(cutter("x sunflower7 y")).toBe("x [secret removed: secret file] y");
	});
});

describe("the net for names in capitals, behind what programs put before a line", () => {
	test.each([
		"web-1  | UPSTREAM_DSN=VALUE",
		"2026-12-24T10:00:00Z UPSTREAM_DSN=VALUE",
		"++ UPSTREAM_DSN=VALUE",
		"[dev] UPSTREAM_DSN=VALUE",
		"    - UPSTREAM_DSN=VALUE",
		"| UPSTREAM_DSN | VALUE |",
		"env UPSTREAM_DSN=VALUE",
		"#5 [2/3] ENV UPSTREAM_DSN=VALUE",
		"    Environment=UPSTREAM_DSN=VALUE",
		"-e UPSTREAM_DSN=VALUE",
		"$env:UPSTREAM_DSN = 'VALUE'",
		"UPSTREAM_DSN='VALUE old VALUE'",
		"UPSTREAM_DSN=first VALUE",
		'UPSTREAM_DSN="first\nVALUE"',
		"run with UPSTREAM_DSN=VALUE now",
	])("%s", (text) => {
		const out = blankAssignments(text);
		expect(out).not.toContain("VALUE");
		expect(out).toContain("UPSTREAM_DSN");
		expect(blankAssignments(out)).toBe(out);
	});
});

describe("less usual shapes", () => {
	it.each([
		[
			"Kubernetes, in base64",
			"/p/secrets.yaml",
			"data:\n  DB_PASS: UXY3dHVsaXA5eA==\n",
			"Qv7tulip9x",
		],
		[
			"Docker's settings, user and password in base64",
			"/h/.docker/config.json",
			'{"auths":{"r.example.com":{"auth":"bWU6UXY3dHVsaXA5eA=="}}}',
			"Qv7tulip9x",
		],
		["fish", "/p/.env", "set -gx DB_PASS Qv7tulip9x", "Qv7tulip9x"],
		[
			"fish, with signs",
			"/p/.env",
			"set -gx DB_PASS Qv7:tulip=9x==",
			"Qv7:tulip=9x==",
		],
		["PHP", "/p/secrets.txt", "'api_key' => 'Qv7tulip9x',", "Qv7tulip9x"],
		[
			"XML",
			"/p/secrets.xml",
			"<a><password>Qv7&amp;&lt;tulip&gt;</password></a>",
			"Qv7&<tulip>",
		],
		[
			"XML, as an attribute",
			"/p/secrets.xml",
			'<add key="DB_PASS" value="Qv7&quot;tulip" />',
			'Qv7"tulip',
		],
		[
			"YAML with a quote in it",
			"/p/secrets.yaml",
			"a:\n  pass: 'Qv7''tulip'\n",
			"Qv7'tulip",
		],
		[
			"an address with signs that belong escaped",
			"/p/.env",
			"X=postgres://me:Qv7'tu/li@p9@db.example.com/x",
			"Qv7'tu/li@p9",
		],
		[
			"a connection string with signs",
			"/p/.env",
			'X="Server=db;Password=Qv7&<tulip>;Encrypt=true"',
			"Qv7&<tulip>",
		],
		["a number", "/p/token.txt", "870216092131\n", "870216092131"],
		[
			"a number under a name that says nothing",
			"/p/.env",
			"ACCOUNT=870216092131",
			"870216092131",
		],
		[
			"a list of passwords",
			"/p/.htpasswd",
			"me:870216092131\n",
			"870216092131",
		],
		["a token with a colon", "/p/token.txt", "43Aqx:erLb5V\n", "43Aqx:erLb5V"],
		[
			"PostgreSQL's list, with a quote",
			"/h/.pgpass",
			"db.example.com:5432:app:me:Qv7'tulip\n",
			"Qv7'tulip",
		],
	])("%s", (_name, path, text, value) => {
		const cut = valueCutter([{ text, path }], []);
		expect(cut(`it is ${value}.`)).toBe("it is [secret removed: secret file].");
	});
});
