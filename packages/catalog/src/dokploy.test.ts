import { readFileSync } from "node:fs";
import type { CatalogApp } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { convertDokploy } from "./dokploy.js";
import { renderApp } from "./render.js";
import type { SourceFiles } from "./source.js";

const read = (file: string) =>
	readFileSync(
		new URL(
			"../test-fixtures/dokploy/blueprints/notes/" + file,
			import.meta.url,
		),
		"utf8",
	);
const fixture: SourceFiles = {
	id: "notes",
	config: read("template.toml"),
	compose: read("docker-compose.yml"),
	meta: read("meta.json"),
};
const meta = JSON.stringify({ id: "web", name: "Web", tags: ["tools"] });
const web = (compose: string, config: string): SourceFiles => ({
	id: "web",
	config,
	compose,
	meta,
});
/** Counts up, so that a test run is always the same. */
const counter = (start: number) => {
	let next = start;
	return (bytes: number) =>
		Uint8Array.from({ length: bytes }, () => next++ % 256);
};
/** The `environment` of the one service of SIMPLE, as a block list (a `\${` cannot start a plain value in a flow list). */
const environment = (...entries: string[]) =>
	"    environment:\n" + entries.map((e) => "      - " + e + "\n").join("");
const SIMPLE = "services:\n  web:\n    image: acme/web\n";

function convert(input: SourceFiles): CatalogApp {
	const app = convertDokploy(input);
	if ("skip" in app) throw Error(app.skip);
	return app;
}
const render = (app: CatalogApp, values: Record<string, string> = {}) =>
	renderApp(
		app,
		{
			values,
			folders: [],
			address: {
				primaryHost: "notes.home.example",
				primaryUrl: "https://notes.home.example",
			},
		},
		counter(3),
	);

describe("settings and the install address", () => {
	test("the fixture converts to dokploy.notes with typed, generated settings", () => {
		const app = convert(fixture);
		expect(app).toMatchObject({
			key: "dokploy.notes",
			source: "dokploy",
			appId: "notes",
			name: "Notes",
			summary: "A synthetic notes app that exists only for neo's tests.",
			category: "productivity",
			tags: ["productivity", "notes"],
			upstreamVersion: "1.2.3",
			documentation: "https://docs.notes.example.org/",
			repoHints: ["https://github.com/acme/notes"],
			web: { service: "notes", port: 3000 },
			level: "guided",
			manualReason: null,
		});
		expect(app.fields.find((f) => f.key === "DB_PASSWORD")).toMatchObject({
			type: "generated",
			generator: "PASSWORD_64",
			length: 32,
			required: false,
			default: null,
		});
		expect(app.fields.find((f) => f.key === "SECRET_KEY")).toMatchObject({
			type: "generated",
			generator: "REALBASE64_64",
		});
		expect(app.fields.map((f) => f.key)).not.toContain("APP_DOMAIN");
	});

	test("no Dokploy helper is left in the compose text, and the address is filled at render", () => {
		const app = convert(fixture);
		for (const left of [
			"${domain}",
			"${main_domain}",
			"${password",
			"${base64",
		])
			expect(app.compose).not.toContain(left);
		expect(app.compose).toContain("Europe/Berlin");
		const out = render(app);
		expect(out.env).toContainEqual({
			key: "APP_DOMAIN",
			value: "notes.home.example",
			kind: "plain",
		});
		expect(out.env.find((e) => e.key === "DB_PASSWORD")).toMatchObject({
			kind: "secret",
		});
		expect(out.env.find((e) => e.key === "DB_PASSWORD")?.value).toHaveLength(
			32,
		);
		// every `${NAME}` of the compose text is something render sets
		const set = new Set(out.env.map((e) => e.key));
		for (const [, name] of out.compose.matchAll(/\$\{([A-Z_]+)[}:-]/g))
			expect(set, name).toContain(name);
	});

	test("a value with text around a helper keeps the text and the stack variable", () => {
		const app = convert(fixture);
		expect(app.compose).toContain("NOTES_URL=https://${APP_DOMAIN}/app");
	});

	test("the other helpers", () => {
		const app = convert(
			web(
				SIMPLE +
					environment(
						"ID=${ID}",
						"ADMIN=${ADMIN}",
						"MAIL=${MAIL}",
						"SALT=${SALT}",
						"SHORT=${SHORT}",
						"LONG=${LONG}",
						"BIG=${BIG}",
					),
				`[config.env]
ID = "\${uuid}"
ADMIN = "\${username}"
MAIL = "\${email}"
SALT = "\${hash:300}"
SHORT = "\${password:2}"
LONG = "\${password:500}"
BIG = "\${base64:100}"
`,
			),
		);
		const field = (key: string) => app.fields.find((f) => f.key === key);
		expect(field("ID")).toMatchObject({ type: "generated", generator: "UUID" });
		expect(field("ADMIN")).toMatchObject({
			type: "generated",
			generator: "USER",
		});
		expect(field("MAIL")).toMatchObject({
			type: "text",
			format: "email",
			required: true,
			default: null,
		});
		expect(field("SALT")).toMatchObject({
			generator: "HEX_128",
			length: 128,
		});
		expect(field("SHORT")).toMatchObject({
			generator: "PASSWORD_64",
			length: 8,
		});
		expect(field("LONG")).toMatchObject({ length: 64 });
		expect(field("BIG")).toMatchObject({ generator: "REALBASE64_128" });
		const out = render(app, { MAIL: "me@example.org" });
		expect(out.env.find((e) => e.key === "ID")?.value).toMatch(
			/^[0-9a-f-]{36}$/,
		);
		expect(() => render(app)).toThrow();
	});

	test("the defaults of the helpers", () => {
		const app = convert(
			web(
				SIMPLE + environment("A=${A}", "B=${B}", "C=${C}"),
				`[config.env]
A = "\${password}"
B = "\${base64}"
C = "\${hash}"
`,
			),
		);
		const field = (key: string) => app.fields.find((f) => f.key === key);
		expect(field("A")).toMatchObject({ generator: "PASSWORD_64", length: 16 });
		expect(field("B")).toMatchObject({ generator: "REALBASE64_32" });
		// 8 bytes as Dokploy writes them: 16 hex characters
		expect(field("C")).toMatchObject({ generator: "HEX_128", length: 16 });
	});

	test("hash:N is 2N hex characters, within 8 and 128", () => {
		const app = convert(
			web(
				SIMPLE + environment("A=${A}", "B=${B}", "C=${C}"),
				`[config.env]
A = "\${hash:10}"
B = "\${hash:2}"
C = "\${hash:64}"
`,
			),
		);
		const length = (key: string) =>
			app.fields.find((f) => f.key === key)?.length;
		expect([length("A"), length("B"), length("C")]).toEqual([20, 8, 128]);
	});

	test("an array of KEY=value entries is read like a table", () => {
		const app = convert(
			web(
				SIMPLE + environment("A=${A}", "B=${B}"),
				`[variables]
pw = "\${password:20}"

[config]
env = [
  "A=\${pw}",
  "B=plain=text",
]
`,
			),
		);
		expect(app.fields.find((f) => f.key === "PW")).toMatchObject({
			type: "generated",
			length: 20,
		});
		expect(app.compose).toContain("B=plain=text");
		expect(app.compose).toContain("A=${PW}");
	});

	test("one variable is one field, however often it is used", () => {
		const app = convert(
			web(
				SIMPLE + environment("A=${A}", "B=${B}", "C=${C}"),
				`[variables]
pw = "\${password:20}"

[config.env]
A = "\${pw}"
B = "user:\${pw}@db"
C = "\${pw}\${pw}"
`,
			),
		);
		expect(app.fields.filter((f) => f.type === "generated")).toHaveLength(1);
		expect(app.compose).toContain("B=user:${PW}@db");
		expect(app.compose).toContain("C=${PW}${PW}");
	});

	test("a literal dollar in a value reaches the container as written", () => {
		const app = convert(
			web(SIMPLE + environment("A=${A}"), '[config.env]\nA = "pa$$word-$x"\n'),
		);
		expect(app.compose).toContain("A=pa$$$$word-$$x");
		expect(app.fields.map((f) => f.key)).not.toContain("A");
	});

	test("a default of the compose file is used when the value is empty", () => {
		const app = convert(
			web(
				SIMPLE + environment("A=${A:-fallback}", "B=${B:-other}"),
				'[config.env]\nA = ""\nB = "set"\n',
			),
		);
		expect(app.compose).toContain("A=fallback");
		expect(app.compose).toContain("B=set");
	});

	test("a compose variable the template does not set stays a setting of its own", () => {
		const app = convert(
			web(SIMPLE + environment("TZ=${TZ:-UTC}"), "[config]\n"),
		);
		expect(app.fields.find((f) => f.key === "TZ")).toMatchObject({
			type: "text",
			default: "UTC",
		});
	});

	test("a template without [config] has no env, no domains, no mounts", () => {
		const app = convert(
			web(SIMPLE, '[variables]\nmain_domain = "${domain}"\n'),
		);
		expect(app).toMatchObject({ level: "basic", web: null });
		expect(app).not.toHaveProperty("extraFiles");
	});

	test("only APP_DOMAIN is the install address: another Runtipi name stays a setting", () => {
		const app = convert(
			web(
				SIMPLE + environment("P=${APP_PORT:-80}", "H=${APP_HOST}"),
				"[config]\n",
			),
		);
		const out = render(app, { APP_PORT: "81" });
		expect(out.env).toEqual([{ key: "APP_PORT", value: "81", kind: "plain" }]);
	});

	test("the # dokploy: allow-host-ports comment is ignored: ports go through the normal analyzer", () => {
		const app = convert(
			web(
				"# dokploy: allow-host-ports\nservices:\n  web:\n    image: acme/web\n    ports: ['8080:80']\n",
				"[config]\n",
			),
		);
		expect(app.compose).toContain("8080:80");
		expect(app.level).toBe("basic");
	});
});

describe("secrets written as text", () => {
	const two =
		"services:\n  db:\n    image: postgres\n    environment:\n      - POSTGRES_PASSWORD=${POSTGRES_PASSWORD}\n      - POSTGRES_USER=${POSTGRES_USER}\n  app:\n    image: acme/app\n    environment:\n      - DB_PASSWORD=${POSTGRES_PASSWORD}\n";

	test('POSTGRES_PASSWORD = "postgres" is a generated field, shared by both services', () => {
		const app = convert(
			web(
				two,
				'[config.env]\nPOSTGRES_PASSWORD = "postgres"\nPOSTGRES_USER = "postgres"\n',
			),
		);
		expect(app.fields.filter((f) => f.key === "POSTGRES_PASSWORD")).toEqual([
			{
				key: "POSTGRES_PASSWORD",
				label: "Postgres password",
				type: "generated",
				required: false,
				default: null,
				generator: "PASSWORD_64",
				length: 32,
			},
		]);
		expect(app.compose).toContain("POSTGRES_PASSWORD=${POSTGRES_PASSWORD}");
		expect(app.compose).toContain("DB_PASSWORD=${POSTGRES_PASSWORD}");
		// the user name stays as written
		expect(app.compose).toContain("POSTGRES_USER=postgres");
		expect(app.level).toBe("guided");
		const out = render(app);
		const made = out.env.filter((e) => e.key === "POSTGRES_PASSWORD");
		expect(made).toHaveLength(1);
		expect(made[0]?.value).toHaveLength(32);
		expect(made[0]?.value).not.toBe("postgres");
		expect(made[0]?.kind).toBe("secret");
	});

	test.each([
		["SECRET_KEY", "changeme"],
		["JWT_SECRET", "jwt-literal"],
		["API_TOKEN", "abc"],
		["ADMIN_PASS", "admin"],
		["DB_PWD", "pwd-literal"],
		["API_KEY", "key-literal"],
		["APIKEY", "apikey-literal"],
		["SECRET_KEY_BASE", "base-literal"],
	])("%s is generated", (name, value) => {
		const app = convert(
			web(
				SIMPLE + environment(`${name}=\${${name}}`),
				`[config.env]\n${name} = "${value}"\n`,
			),
		);
		expect(app.fields.find((f) => f.key === name)).toMatchObject({
			type: "generated",
			generator: "PASSWORD_64",
			length: 32,
		});
		expect(app.compose).not.toContain(value);
	});

	test.each([
		["POSTGRES_USER", "postgres"],
		["ADMIN_USER", "admin"],
		["PASSWORD_FILE", "/run/secrets/pw"],
		["PASSWORD_AUTH", "true"],
		["PUBLIC_KEY", "pk"],
		["TOKEN_TTL", "3600"],
		["KEYCLOAK_REALM", "master"],
		["TZ", "UTC"],
		["API_URL", "http://x"],
	])("%s is written as it is", (name, value) => {
		const app = convert(
			web(
				SIMPLE + environment(`${name}=\${${name}}`),
				`[config.env]\n${name} = "${value}"\n`,
			),
		);
		expect(app.fields.map((f) => f.key)).not.toContain(name);
		expect(app.compose).toContain(`${name}=${value}`);
	});

	const generatedFields = (app: CatalogApp) =>
		app.fields.filter((f) => f.type === "generated");
	const envValue = (out: ReturnType<typeof render>, key: string) =>
		out.env.find((e) => e.key === key)?.value;

	test("a variable used by two secret entries is one field, with one value", () => {
		const app = convert(
			web(
				SIMPLE +
					environment("A_PASSWORD=${A_PASSWORD}", "B_PASSWORD=${B_PASSWORD}"),
				'[variables]\npw = "postgres"\n[config.env]\nA_PASSWORD = "${pw}"\nB_PASSWORD = "${pw}"\n',
			),
		);
		expect(generatedFields(app)).toHaveLength(1);
		const key = generatedFields(app)[0]?.key ?? "";
		expect(app.compose).toContain(`A_PASSWORD=\${${key}}`);
		expect(app.compose).toContain(`B_PASSWORD=\${${key}}`);
		const out = render(app);
		expect(out.env.filter((e) => e.key === key)).toHaveLength(1);
		expect(envValue(out, key)).toHaveLength(32);
		expect(envValue(out, key)).not.toBe("postgres");
	});

	test("the same literal under two secret names is one value, different literals are two", () => {
		const compose =
			SIMPLE +
			environment(
				"M=${MYSQL_PASSWORD}",
				"D=${DB_PASSWORD}",
				"R=${ROOT_PASSWORD}",
			);
		const same = convert(
			web(
				compose,
				'[config.env]\nMYSQL_PASSWORD = "secret1"\nDB_PASSWORD = "secret1"\nROOT_PASSWORD = "secret1"\n',
			),
		);
		expect(generatedFields(same)).toHaveLength(1);
		const key = generatedFields(same)[0]?.key ?? "";
		for (const name of ["M", "D", "R"])
			expect(same.compose).toContain(`${name}=\${${key}}`);
		const out = render(same);
		expect(out.env.filter((e) => e.key === key)).toHaveLength(1);

		const other = convert(
			web(
				compose,
				'[config.env]\nMYSQL_PASSWORD = "secret1"\nDB_PASSWORD = "secret2"\nROOT_PASSWORD = "secret1"\n',
			),
		);
		expect(generatedFields(other).map((f) => f.key)).toEqual([
			"MYSQL_PASSWORD",
			"DB_PASSWORD",
		]);
		expect(other.compose).toContain("R=${MYSQL_PASSWORD}");
		const rendered = render(other);
		expect(envValue(rendered, "MYSQL_PASSWORD")).not.toBe(
			envValue(rendered, "DB_PASSWORD"),
		);
		expect(rendered.env.map((e) => e.value)).not.toContain("secret1");
	});

	test("a secret that is already generated stays one field", () => {
		const app = convert(
			web(
				SIMPLE + environment("A_PASSWORD=${A_PASSWORD}"),
				'[config.env]\nA_PASSWORD = "${password:40}"\n',
			),
		);
		expect(app.fields.find((f) => f.key === "A_PASSWORD")).toMatchObject({
			length: 40,
		});
	});
});

describe("domains", () => {
	const two = `
[[config.domains]]
serviceName = "web"
port = 8080
host = "a.example"

[[config.domains]]
serviceName = "api"
port = 9000
host = "b.example"
`;
	const compose =
		"services:\n  web:\n    image: acme/web\n  api:\n    image: acme/api\n";

	test("the first domain is the web address, the others are notes", () => {
		const app = convert(web(compose, two));
		expect(app.web).toEqual({ service: "web", port: 8080 });
		expect(app.notes).toEqual(["Also serves api on port 9000"]);
	});

	test("one variable for the address, used again and again, is one address", () => {
		const app = convert(
			web(
				SIMPLE + environment("A=${A}", "B=${B}"),
				'[variables]\nmain = "${domain}"\n[config.env]\nA = "${main}"\nB = "https://${main}/x"\n',
			),
		);
		expect(app.level).not.toBe("manual");
		expect(app.compose).toContain("A=${APP_DOMAIN}");
		expect(app.compose).toContain("B=https://${APP_DOMAIN}/x");
	});

	test.each([
		'[variables]\nmain = "${domain}"\napi = "${domain}"\n[config.env]\nA = "${main}"\nB = "${api}"\n',
		'[config.env]\nA = "${domain}"\nB = "${domain}"\n',
		'[variables]\nmain = "${domain}"\n[config.env]\nA = "${main}"\nB = "${domain}"\n',
	])("more than one address is manual (%#)", (config) => {
		const app = convert(web(SIMPLE + environment("A=${A}", "B=${B}"), config));
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "needs more than one web address",
		});
	});

	test("a second domain variable that nothing uses is no address", () => {
		const app = convert(
			web(
				SIMPLE + environment("A=${A}"),
				'[variables]\nmain = "${domain}"\napi = "${domain}"\n[config.env]\nA = "${main}"\n',
			),
		);
		expect(app.level).not.toBe("manual");
	});

	test("a domain for a service the compose file does not have is manual", () => {
		const app = convert(web(SIMPLE, two));
		expect(app.level).toBe("manual");
		expect(app.manualReason).toContain("api");
	});
});

describe("mounted files", () => {
	const compose = `services:
  web:
    image: acme/web
    volumes:
      - ../files/config.yml:/etc/web/config.yml:ro
`;
	const toml = (path: string, content: string) =>
		`[config]\n[[config.mounts]]\nfilePath = ${JSON.stringify(path)}\ncontent = ${JSON.stringify(content)}\n`;

	test("a mount becomes a project file below files/, and ../files becomes ./files", () => {
		const app = convert(web(compose, toml("/config.yml", "listen: 3000\n")));
		expect(app.extraFiles).toEqual([
			{
				path: "files/config.yml",
				base64: Buffer.from("listen: 3000\n").toString("base64"),
			},
		]);
		expect(app.requiresProjectBackup).toBe(true);
		expect(app.compose).toContain("./files/config.yml:/etc/web/config.yml:ro");
		expect(app.compose).not.toContain("../files");
		expect(app.folders).toEqual([]);
		expect(app.level).not.toBe("manual");
	});

	test("a folder of mounted files, and a ./ in front of the path", () => {
		const app = convert(
			web(
				"services:\n  web:\n    image: acme/web\n    volumes: ['../files/conf:/etc/conf']\n",
				toml("./conf/a.conf", "a"),
			),
		);
		expect(app.extraFiles?.map((f) => f.path)).toEqual(["files/conf/a.conf"]);
		expect(app.compose).toContain("./files/conf:/etc/conf");
	});

	test("the long form of a mount is read too", () => {
		const app = convert(
			web(
				"services:\n  web:\n    image: acme/web\n    volumes:\n      - type: bind\n        source: ../files/config.yml\n        target: /c.yml\n",
				toml("config.yml", "x"),
			),
		);
		expect(app.compose).toContain("./files/config.yml");
		expect(app.folders).toEqual([]);
		expect(app.extraFiles).toHaveLength(1);
	});

	test("a compose mount without a mount of the template is manual", () => {
		const app = convert(web(compose, "[config]\n"));
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "missing source files",
		});
		expect(app).not.toHaveProperty("extraFiles");
	});

	test("a mounted file with a value of the template in it is manual", () => {
		const app = convert(
			web(
				compose,
				'[variables]\npw = "${password:9}"\n' +
					toml("config.yml", "pass: ${pw}\n").replace(
						"[config]\n",
						"[config]\n",
					),
			),
		);
		expect(app.level).toBe("manual");
		expect(app.manualReason).toContain("pw");
	});

	test("a variable that is only text is written into the file", () => {
		const app = convert(
			web(
				compose,
				'[variables]\nname = "neo"\n' +
					toml("config.yml", "name: ${name}\nkeep: ${OTHER}\n"),
			),
		);
		const text = Buffer.from(
			app.extraFiles?.[0]?.base64 ?? "",
			"base64",
		).toString();
		expect(text).toBe("name: neo\nkeep: ${OTHER}\n");
	});

	// Review Focus 2
	test.each([
		["config/start.sh", "echo hi\n"],
		["config.yml", "#!/bin/sh\necho hi\n"],
		["tools/run.py", "print(1)"],
		["tools/run.js", "1"],
		["tools/run.rb", "1"],
		["tools/run.pl", "1"],
	])("%s is a script: manual, and no file is shipped", (path, content) => {
		const app = convert(
			web(compose.replace("config.yml", path), toml(path, content)),
		);
		expect(app.level).toBe("manual");
		expect(app.manualReason).toBe("ships a script");
		expect(app).not.toHaveProperty("extraFiles");
	});

	test("more than 128 files is manual, and so is a file of the wrong size for the seed", () => {
		const many = Array.from(
			{ length: 129 },
			(_, i) => `[[config.mounts]]\nfilePath = "f${i}"\ncontent = "x"\n`,
		).join("");
		const app = convert(
			web(compose.replace("config.yml", "f1"), "[config]\n" + many),
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "ships too many files",
		});
		expect(app).not.toHaveProperty("extraFiles");
		// the whole template is at most 256 KiB, so that is the most one file can be
		const single = convert(
			web(
				compose.replace("config.yml", "f1"),
				`[config]\n[[config.mounts]]\nfilePath = "f1"\ncontent = "${"b".repeat(250000)}"\n`,
			),
		);
		expect(single.extraFiles).toHaveLength(1);
		expect(single.level).not.toBe("manual");
	});

	// Review Focus 2: what a file grows to once the variables are written into it
	test("a file that grows past the size of one file once its variables are in is manual", () => {
		const app = convert(
			web(
				compose,
				`[variables]\nv = "${"a".repeat(8000)}"\n` +
					toml("config.yml", "${v}".repeat(40)).replace(
						"[config]\n",
						"[config]\n",
					),
			),
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "ships too much file data",
		});
		expect(app).not.toHaveProperty("extraFiles");
	});

	test("files that together grow past 1 MiB once their variables are in are manual", () => {
		const files = [1, 2, 3, 4, 5]
			.map(
				(i) =>
					`[[config.mounts]]\nfilePath = "f${i}"\ncontent = "${"${v}".repeat(30)}"\n`,
			)
			.join("");
		const app = convert(
			web(
				compose.replace("config.yml", "f1"),
				`[variables]\nv = "${"a".repeat(8000)}"\n[config]\n${files}`,
			),
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "ships too much file data",
		});
		expect(app).not.toHaveProperty("extraFiles");
	});

	// Review Focus 3
	test.each([
		"../../etc/x",
		"/../etc/x",
		"a/../../x",
		"a//b",
		"a/./b",
		"a/b/c/d/e",
		"",
		"x y",
		"sp\u0000ace",
	])("the path %j of a mount is manual and never written", (path) => {
		const app = convert(web(SIMPLE, toml(path, "x")));
		expect(app.level).toBe("manual");
		expect(app).not.toHaveProperty("extraFiles");
	});

	test("a compose mount that leaves ../files is manual", () => {
		const app = convert(
			web(
				"services:\n  web:\n    image: acme/web\n    volumes: ['../files/../../etc:/x']\n",
				toml("a", "x"),
			),
		);
		expect(app.level).toBe("manual");
		expect(app).not.toHaveProperty("extraFiles");
	});

	test("two mounts that are one inside the other are manual", () => {
		const app = convert(
			web(
				SIMPLE,
				"[config]\n" +
					'[[config.mounts]]\nfilePath = "a"\ncontent = "x"\n' +
					'[[config.mounts]]\nfilePath = "a/b"\ncontent = "y"\n',
			),
		);
		expect(app.level).toBe("manual");
	});
});

// Review Focus 1
describe("helpers neo does not make", () => {
	const env = (value: string, extra = "") =>
		convert(
			web(
				SIMPLE + environment("TOKEN=${TOKEN}"),
				`${extra}[config.env]\nTOKEN = ${JSON.stringify(value)}\n`,
			),
		);

	test.each([
		["${jwt}", "jwt"],
		["${jwt:secret:{}}", "jwt"],
		["${randomPort}", "randomPort"],
		["${timestamp}", "timestamp"],
		["${timestamps}", "timestamps"],
		["${timestampms:2026-01-01}", "timestampms"],
		["${foo:1}", "foo"],
		["x-${foo}", "foo"],
	])("%s makes the app manual and names the helper", (value, name) => {
		const app = env(value);
		expect(app.level).toBe("manual");
		expect(app.manualReason).toContain(name);
		expect(app.compose).not.toContain("${jwt");
		expect(app.compose).not.toContain("${foo");
		expect(app.compose).not.toContain("${randomPort");
		expect(app.compose).not.toContain("${timestamp");
	});

	test("the manual reason says it is a Dokploy helper", () => {
		expect(env("${jwt}").manualReason).toBe("uses Dokploy's jwt helper");
	});

	test("a variable that uses such a helper makes the apps that use it manual", () => {
		const app = env("${tok}", '[variables]\ntok = "${jwt:abc}"\n');
		expect(app.level).toBe("manual");
		expect(app.manualReason).toContain("jwt");
	});
});

describe("variables", () => {
	const input = (variables: string) =>
		web(
			SIMPLE + environment("A=${A}"),
			`[variables]\n${variables}\n[config.env]\nA = "\${a}"\n`,
		);

	test("variables that refer to each other are manual", () => {
		for (const text of [
			'a = "${b}"\nb = "${a}"',
			'a = "${a}"',
			'a = "x${b}"\nb = "${c}"\nc = "${a}"',
		]) {
			const app = convert(input(text));
			expect(app).toMatchObject({
				level: "manual",
				manualReason: "variables refer to each other",
			});
		}
	});

	test("a chain of eight levels works, a longer one is manual", () => {
		const chain = (n: number) =>
			Array.from(
				{ length: n },
				(_, i) => `${i === 0 ? "a" : "v" + i} = "\${v${i + 1}}"`,
			)
				.concat([`v${n} = "end"`])
				.join("\n");
		expect(convert(input(chain(7))).compose).toContain("A=end");
		expect(convert(input(chain(30))).level).toBe("manual");
	});

	test("a value that grows beyond reason is skipped, in linear time", () => {
		const lines = ['v0 = "x"'];
		for (let i = 1; i < 8; i++)
			lines.push(`v${i} = "${("${v" + (i - 1) + "}").repeat(40)}"`);
		const start = performance.now();
		expect(convertDokploy(input(lines.join("\n") + '\na = "${v7}"'))).toEqual({
			skip: expect.any(String),
		});
		expect(performance.now() - start).toBeLessThan(2000);
	});
});

describe("refusals and limits", () => {
	test("text made of references, in the compose file, a value or a file, is read in linear time", () => {
		const compose =
			SIMPLE +
			environment("A=${A:-${A:-${A}}}") +
			"      - " +
			"$".repeat(60000) +
			"\n";
		const many = "${v}".repeat(60000);
		const start = performance.now();
		for (const config of [
			`[variables]\nv = "x"\n[config.env]\nA = "${many}"\n`,
			`[variables]\nv = "x"\n[config.env]\nA = "${"${".repeat(100000)}"\n`,
			`[variables]\nv = "x"\n[config]\n[[config.mounts]]\nfilePath = "f"\ncontent = "${many}"\n`,
			`[config]\n[[config.mounts]]\nfilePath = "f"\ncontent = "${"${unknown}".repeat(20000)}"\n`,
		])
			expect(convertDokploy(web(compose, config))).toBeTruthy();
		expect(performance.now() - start).toBeLessThan(3000);
	});

	test("the converted compose goes through the shared refusals", () => {
		const app = convertDokploy(
			web(SIMPLE + "    privileged: true\n", "[config]\n"),
			() => "no way",
		);
		expect(app).toMatchObject({ level: "manual", manualReason: "no way" });
	});

	test("a meta.json for another app is skipped", () => {
		expect(
			convertDokploy({
				...fixture,
				meta: read("meta.json").replace('"notes"', '"other"'),
			}),
		).toEqual({ skip: expect.stringContaining("meta.json") });
	});

	test("a missing meta.json or compose file is skipped, a missing template.toml is a template without [config]", () => {
		expect(convert({ ...fixture, config: "" })).toMatchObject({ web: null });
		for (const patch of [{ meta: undefined }, { meta: "" }, { compose: "" }])
			expect(convertDokploy({ ...fixture, ...patch })).toHaveProperty("skip");
	});

	test("TOML over 256 KiB is skipped, and so is TOML that does not parse", () => {
		expect(
			convertDokploy({ ...fixture, config: "# " + "x".repeat(262144) + "\n" }),
		).toEqual({ skip: "file too large" });
		for (const config of ["[config", "a = ", "[[config.mounts]]\nx = ["])
			expect(convertDokploy({ ...fixture, config })).toHaveProperty("skip");
	});

	test("TOML nested too deeply is skipped", () => {
		const config = `[${Array.from({ length: 80 }, (_, i) => "k" + i).join(".")}]\nx = 1\n`;
		expect(convertDokploy({ ...fixture, config })).toEqual({
			skip: "file nested too deeply",
		});
		expect(
			convertDokploy({ ...fixture, config: "[__proto__]\nx = 1\n" }),
		).toEqual({ skip: "unsafe key" });
	});

	test("a template with a meta.json that is not text-safe still gets clean text", () => {
		const app = convert({
			...fixture,
			meta: JSON.stringify({
				id: "notes",
				name: "No\u0000tes",
				description: "a‮b",
				tags: ["a\u0000"],
				links: {
					docs: "javascript:alert(1)",
					github: "https://evil.example/x",
				},
			}),
		});
		expect(app.name).toBe("No tes");
		expect(app.summary).not.toContain("‮");
		expect(app.documentation).toBeNull();
		expect(app.repoHints).toEqual([]);
	});
});

describe("placeholders and empty values", () => {
	const of = (name: string, value: string) =>
		convert(
			web(
				SIMPLE + environment(`${name}=\${${name}}`),
				`[config.env]\n${name} = "${value}"\n`,
			),
		);

	test("a credential with a placeholder is a required secret, not generated", () => {
		const app = of("RD_API_TOKEN", "YOUR_RD_API_TOKEN_HERE");
		expect(app.fields.find((f) => f.key === "RD_API_TOKEN")).toMatchObject({
			type: "secret",
			required: true,
			default: null,
		});
		expect(JSON.stringify(app)).not.toContain("YOUR_RD_API_TOKEN_HERE");
	});

	test("a password with a placeholder stays generated", () => {
		expect(
			of("POSTGRES_PASSWORD", "changeme").fields.find(
				(f) => f.key === "POSTGRES_PASSWORD",
			),
		).toMatchObject({
			type: "generated",
			generator: "PASSWORD_64",
			length: 32,
		});
	});

	test("another setting with a placeholder is asked for, and the text is dropped", () => {
		const app = of("SITE_NAME", "<your site>");
		expect(app.fields.find((f) => f.key === "SITE_NAME")).toMatchObject({
			required: true,
			default: null,
		});
		expect(JSON.stringify(app)).not.toContain("your site");
	});

	test("an empty value is one the owner confirms", () => {
		const app = of("EMPTY_PASSWORD", "");
		expect(app.fields.find((f) => f.key === "EMPTY_PASSWORD")).toMatchObject({
			required: false,
			emptyNeedsConfirm: true,
		});
	});
});

describe("a secret that a mounted file would keep", () => {
	const compose =
		"services:\n  web:\n    image: acme/web\n    environment:\n      - DB_PASSWORD=${DB_PASSWORD}\n    volumes:\n      - ../files/app.ini:/etc/web/app.ini:ro\n";
	const toml = (variables: string, env: string, content: string) =>
		`[variables]\n${variables}\n[config]\n[config.env]\n${env}\n[[config.mounts]]\nfilePath = "app.ini"\ncontent = ${JSON.stringify(content)}\n`;

	test("a variable that feeds a password and a file makes the app manual, and the secret is not shipped", () => {
		const app = convert(
			web(
				compose,
				toml(
					'db_pass = "changeme"',
					'DB_PASSWORD = "${db_pass}"',
					"password = ${db_pass}\n",
				),
			),
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "has a file that uses a secret",
		});
		expect(app.extraFiles).toBeUndefined();
		expect(JSON.stringify(app)).not.toContain(
			Buffer.from("password = changeme\n").toString("base64"),
		);
	});

	test("a variable that feeds a password through another variable is the same", () => {
		const app = convert(
			web(
				compose,
				toml(
					'inner = "hunter2hunter2"\nouter = "${inner}"',
					'DB_PASSWORD = "${outer}"',
					"password = ${inner}\n",
				),
			),
		);
		expect(app.manualReason).toBe("has a file that uses a secret");
	});

	test("a file with the secret written out is the same", () => {
		const app = convert(
			web(
				compose,
				toml(
					"",
					'DB_PASSWORD = "hunter2hunter2"',
					"password = hunter2hunter2\n",
				),
			),
		);
		expect(app.manualReason).toBe("has a file that uses a secret");
	});

	test("a file that starts with a user line still holds the secret on a later line", () => {
		for (const content of [
			"DB_USER=app\nDB_PASSWORD=hunter2hunter2\n",
			"PORT=80\nDB_PASSWORD=hunter2hunter2\n",
		]) {
			const app = convert(
				web(compose, toml("", 'DB_PASSWORD = "hunter2hunter2"', content)),
			);
			expect(app.level).toBe("manual");
			expect(app.manualReason).toMatch(
				/^(?:has a file that uses a secret|uses a password in more than one place)$/,
			);
			expect(app.extraFiles).toBeUndefined();
		}
	});

	test("a variable with a secret name or a placeholder value is the same, with no env entry", () => {
		for (const [variables, content] of [
			['api_key = "abcdef123456"', "key = ${api_key}\n"],
			['contact = "changeme"', "who = ${contact}\n"],
		] as const) {
			const app = convert(web(compose, toml(variables, "", content)));
			expect(app.manualReason).toBe("has a file that uses a secret");
		}
	});

	test("a variable of plain text in a file stays a seeded file", () => {
		const app = convert(
			web(
				compose,
				toml(
					'port = "8080"',
					'DB_PASSWORD = "${password:24}"',
					"listen = ${port}\n",
				),
			),
		);
		expect(app.level).not.toBe("manual");
		expect(app.extraFiles?.[0]?.path).toBe("files/app.ini");
	});
});

describe("a literal secret is never kept", () => {
	test("a digit-only password is generated", () => {
		const app = convert(
			web(
				SIMPLE +
					environment("DB_PASSWORD=${DB_PASSWORD}", "DB_PORT=${DB_PORT}"),
				'[config.env]\nDB_PASSWORD = "123456"\nDB_PORT = "5432"\n',
			),
		);
		expect(app.fields.find((f) => f.key === "DB_PASSWORD")).toMatchObject({
			type: "generated",
		});
		expect(app.compose).not.toContain("123456");
		expect(app.compose).toContain("DB_PORT=5432");
	});

	test("a password with a $ is generated", () => {
		const app = convert(
			web(
				SIMPLE + environment("ADMIN_PASS=${ADMIN_PASS}"),
				'[config.env]\nADMIN_PASS = "pa$$w0rd"\n',
			),
		);
		expect(app.fields.find((f) => f.key === "ADMIN_PASS")).toMatchObject({
			type: "generated",
		});
		expect(app.compose).not.toContain("w0rd");
	});

	test("a password also written in a command makes the app manual", () => {
		const app = convert(
			web(
				"services:\n  web:\n    image: acme/web\n    command: serve --pass changeme\n    environment:\n      - DB_PASSWORD=${DB_PASSWORD}\n",
				'[config.env]\nDB_PASSWORD = "changeme"\n',
			),
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "uses a password in more than one place",
		});
	});
});

describe("an AUTH setting that is a switch or a mode", () => {
	const cases: [string, string][] = [
		["SMTP_AUTH", "login"],
		["DISABLE_AUTH", "none"],
		["ENABLE_AUTH", "yes"],
		["SKIP_AUTH", "on"],
		["USE_AUTH", "no"],
		["PROXY_AUTH", "off"],
	];
	test.each(cases)("%s = %s stays as written", (name, value) => {
		const app = convert(
			web(
				SIMPLE + environment(`${name}=\${${name}}`),
				`[config.env]\n${name} = "${value}"\n`,
			),
		);
		expect(app.fields.filter((f) => f.type === "generated")).toEqual([]);
		expect(app.compose).toContain(`${name}=${value}`);
	});

	test("REDIS_AUTH and BASIC_AUTH with a value are generated", () => {
		const app = convert(
			web(
				SIMPLE +
					environment("REDIS_AUTH=${REDIS_AUTH}", "BASIC_AUTH=${BASIC_AUTH}"),
				'[config.env]\nREDIS_AUTH = "s3cr3tvalue"\nBASIC_AUTH = "user:pass"\n',
			),
		);
		expect(
			app.fields.filter((f) => f.type === "generated").map((f) => f.key),
		).toEqual(["REDIS_AUTH", "BASIC_AUTH"]);
		expect(app.compose).not.toContain("s3cr3tvalue");
	});
});
