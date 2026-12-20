import { readFileSync } from "node:fs";
import type { CatalogApp } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { composeIndex, convertCompose } from "./compose.js";
import { convertCoolify, parseYaml } from "./coolify.js";
import type { SourceFiles } from "./source.js";

const fixture = (name: string) =>
	readFileSync(
		new URL(`../test-fixtures/compose/examples/notes/${name}`, import.meta.url),
		"utf8",
	);
/** The index entry of the fixture, as the reader hands it over (synthetic text). */
const entry = composeIndex(
	"- [Notes](examples/notes) - A small notes app for testing the importer.\n",
	"examples",
).get("notes");
const notes: SourceFiles = {
	id: "notes",
	config: fixture("README.md"),
	compose: fixture("docker-compose.yml"),
	meta: JSON.stringify(entry),
};
const NOTE =
	"neod guessed these settings from a plain Compose file. Check them before installing.";

function convert(
	input: SourceFiles,
	refused?: Parameters<typeof convertCompose>[1],
): CatalogApp {
	const app = convertCompose(input, refused);
	if ("skip" in app) throw Error(app.skip);
	return app;
}
/** The compose file of the app, parsed, with its services by name. */
const services = (app: CatalogApp) =>
	parseYaml(app.compose).services as Record<string, Record<string, unknown>>;
/** One plain service with the given compose text in it. */
const one = (body: string, id = "notes") =>
	convertCompose({
		id,
		config: "",
		compose: `services:\n  app:\n    image: example/app:1\n${body}`,
	});
const refusesEtc = (value: Record<string, unknown>) =>
	JSON.stringify(value).includes("/etc") ? "host path" : null;

describe("the Haxxnet-shaped fixture", () => {
	test("converts to haxxnet.notes with the README's name, summary and the note", () => {
		const app = convert(notes);
		expect(app).toMatchObject({
			key: "haxxnet.notes",
			source: "haxxnet",
			appId: "notes",
			name: "Notes",
			summary: "A small notes app for testing the importer.",
			level: "basic",
			manualReason: null,
			notes: [NOTE],
		});
	});

	test("turns the storage folder into the app's own folder and writes no host path", () => {
		const app = convert(notes);
		expect(app.folders).toEqual([
			expect.objectContaining({
				service: "notes",
				target: "/data",
				kind: "app",
			}),
		]);
		expect(services(app).notes?.volumes).toEqual(["notes-data:/data"]);
		expect(app.compose).not.toContain("DOCKER_VOLUME_STORAGE");
		expect(app.compose).not.toContain("/mnt/docker-volumes");
	});

	test("makes POSTGRES_PASSWORD a generated 32-character secret and keeps the placeholder out", () => {
		const app = convert(notes);
		expect(app.fields).toContainEqual({
			key: "POSTGRES_PASSWORD",
			label: "Postgres password",
			type: "generated",
			required: false,
			default: null,
			generator: "PASSWORD_64",
			length: 32,
		});
		expect(app.compose).not.toContain("pls-changeme");
		expect(services(app).notes?.environment).toEqual([
			"POSTGRES_PASSWORD=${POSTGRES_PASSWORD}",
			"SITE_TITLE=My notes",
		]);
	});

	test("the web address is port 8080 and neod's proxy takes the published port; container_name is removed", () => {
		const app = convert(notes);
		expect(app.web).toEqual({ service: "notes", port: 8080 });
		expect(services(app).notes?.ports).toBeUndefined();
		expect(services(app).notes).not.toHaveProperty("container_name");
	});

	test("without an index entry or a README the folder id names it, title-cased; the summary is empty", () => {
		const app = convert({ ...notes, config: "", meta: undefined });
		expect(app.name).toBe("Notes");
		expect(app.summary).toBe("");
	});
});

describe("refusals and manual apps", () => {
	test("a /etc bind is refused by the caller's refusal, with its reason", () => {
		const app = convertCompose(
			{
				...notes,
				compose: notes.compose.replace(
					"${DOCKER_VOLUME_STORAGE:-/mnt/docker-volumes}/notes/data:/data",
					"/etc:/etc",
				),
			},
			refusesEtc,
		);
		expect(app).toMatchObject({ level: "manual", manualReason: "host path" });
	});

	test("/var/run/docker.sock gets the same level and reason as Coolify's converter", () => {
		const compose = `services:
  notes:
    image: example/notes:1
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
`;
		const refused = (value: Record<string, unknown>) =>
			JSON.stringify(value).includes("docker.sock") ? "docker socket" : null;
		const ours = convert({ id: "notes", config: "", compose }, refused);
		const coolify = convertCoolify(
			{ file: "notes.yaml", text: compose },
			refused,
		);
		if ("skip" in coolify) throw Error(coolify.skip);
		expect(ours.level).toBe("manual");
		expect({ level: ours.level, reason: ours.manualReason }).toEqual({
			level: coolify.level,
			reason: coolify.manualReason,
		});
	});

	test("a build makes the app manual, with the reason builds an image", () => {
		const app = one("    build: .\n");
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "builds an image",
		});
	});

	test("a folder without a compose file is a skip", () => {
		expect(
			convertCompose({ id: "empty", config: "# Empty\n", compose: "" }),
		).toEqual({
			skip: "no services",
		});
	});

	test("a bind that climbs out of the app's folder is manual", () => {
		const app = convert({
			...notes,
			compose: notes.compose.replace(
				"notes/data:/data",
				"notes/../../etc:/data",
			),
		});
		expect(app.level).toBe("manual");
		expect(app.manualReason).toContain("outside");
	});

	test("a host path outside the storage folder stays as written and is not a folder", () => {
		const app = one("    volumes:\n      - /srv/notes:/data\n");
		expect(services(app).app?.volumes).toEqual(["/srv/notes:/data"]);
		expect(app.folders).toEqual([]);
	});
});

describe("settings", () => {
	test("a placeholder under a name that is not a secret is a required text without default", () => {
		const app = one("    environment:\n      - NOTES_MODE=changeme\n");
		expect(app.fields).toContainEqual({
			key: "NOTES_MODE",
			label: "Notes mode",
			type: "text",
			required: true,
			default: null,
			generator: null,
		});
		expect(services(app).app?.environment).toEqual([
			"NOTES_MODE=${NOTES_MODE}",
		]);
	});

	test("equal secret literals under two names share one generated field and one value", () => {
		const app = one(
			"    environment:\n      MYSQL_PASSWORD: dbpass\n      DB_PASSWORD: dbpass\n      ADMIN_PASSWORD: other\n",
		);
		const secrets = app.fields.filter((f) => f.type === "generated");
		expect(secrets.map((f) => f.key)).toEqual([
			"MYSQL_PASSWORD",
			"ADMIN_PASSWORD",
		]);
		expect(services(app).app?.environment).toEqual({
			MYSQL_PASSWORD: "${MYSQL_PASSWORD}",
			DB_PASSWORD: "${MYSQL_PASSWORD}",
			ADMIN_PASSWORD: "${ADMIN_PASSWORD}",
		});
		expect(app.compose).not.toContain("dbpass");
	});

	test("a secret default written as ${NAME:-literal} is generated, and the literal is never kept", () => {
		const app = one(
			"    environment:\n      - DB_PASS=${PG_PASS:-authentik}\n",
		);
		expect(app.fields).toContainEqual(
			expect.objectContaining({
				key: "PG_PASS",
				type: "generated",
				generator: "PASSWORD_64",
				length: 32,
			}),
		);
		expect(app.compose).not.toContain("authentik");
		expect(services(app).app?.environment).toEqual(["DB_PASS=${PG_PASS}"]);
	});

	test("a flag under a secret-looking name stays as written", () => {
		const app = one(
			"    environment:\n      - PASSWORD_RESET=true\n      - TZ=Europe/Berlin\n",
		);
		expect(services(app).app?.environment).toEqual([
			"PASSWORD_RESET=true",
			"TZ=Europe/Berlin",
		]);
		expect(app.fields.filter((f) => f.type !== "text" || f.required)).toEqual(
			[],
		);
	});

	test("an empty name in a map is a setting with a name neod can use", () => {
		const app = one('    environment:\n      "": changeme\n');
		expect(app.fields.map((f) => f.key)).toEqual(["SETTING"]);
		expect(services(app).app?.environment).toEqual({ "": "${SETTING}" });
	});

	test("a flag as the default of a secret-looking variable stays as written", () => {
		const app = one(
			"    environment:\n      - ALLOW_EMPTY_PASSWORD=${ALLOW_EMPTY_PASSWORD:-yes}\n",
		);
		expect(app.fields.map((f) => f.key)).toEqual(["ALLOW_EMPTY_PASSWORD"]);
		expect(app.fields[0]).toMatchObject({ type: "secret", default: "yes" });
		expect(app.compose).toContain("${ALLOW_EMPTY_PASSWORD:-yes}");
	});

	test("the same storage folder written with the default and with the literal path is one folder", () => {
		const app = one(
			"    volumes:\n      - ${DOCKER_VOLUME_STORAGE:-/mnt/docker-volumes}/notes/data:/data\n      - /mnt/docker-volumes/notes/data:/copy\n",
		);
		expect(app.folders.map((f) => f.target)).toEqual(["/data", "/copy"]);
		expect(app.folders.map((f) => f.volume)).toEqual([
			"notes-data",
			"notes-data",
		]);
	});

	test("the web address is a usual web port before any other published port", () => {
		const app = one('    ports:\n      - "5000:5000"\n      - "8081:80"\n');
		expect(app.web).toEqual({ service: "app", port: 80 });
	});

	test("a published port that no usual web port uses is still the address when it is the only one", () => {
		const app = one(
			'    ports:\n      - "5000:5000/udp"\n      - "6000:6001"\n',
		);
		expect(app.web).toEqual({ service: "app", port: 6001 });
	});
});

describe("the name and summary of an app", () => {
	const plainApp = (id: string, config: string, meta?: string) =>
		convert({
			id,
			config,
			compose: "services:\n  app:\n    image: example/app:1\n",
			meta,
		});

	test("the index entry's name and summary come first, over the README's heading", () => {
		const app = plainApp(
			"notes",
			"# Heading Name\n\nA paragraph.\n",
			JSON.stringify({ name: "Index Name", summary: "Index summary." }),
		);
		expect(app).toMatchObject({
			name: "Index Name",
			summary: "Index summary.",
		});
	});

	test("without an index entry, the README's first heading names it", () => {
		expect(plainApp("notes", "# Notes\n\nA paragraph.\n")).toMatchObject({
			name: "Notes",
			summary: "",
		});
	});

	test("a README whose heading is References names the app by its folder id", () => {
		const app = plainApp(
			"adguard-home",
			"# References\n\n- https://example.invalid/project\n",
		);
		expect(app).toMatchObject({ name: "Adguard Home", summary: "" });
		expect(plainApp("my_app", "# references \n")).toMatchObject({
			name: "My App",
		});
	});

	test("an index entry with no summary leaves the summary empty", () => {
		expect(
			plainApp("notes", "", JSON.stringify({ name: "Notes" })),
		).toMatchObject({
			name: "Notes",
			summary: "",
		});
	});

	test.each(["{", "[]", "null", "42", '{"name": 7, "summary": ["x"]}'])(
		"malformed or odd index data %s is ignored, not a throw",
		(meta) => {
			expect(plainApp("notes", "# Notes\n", meta)).toMatchObject({
				name: "Notes",
				summary: "",
			});
		},
	);
});

describe("the index of a repository", () => {
	test("reads each link's name and description, with - or en dash, a trailing slash or none", () => {
		const index = composeIndex(
			[
				"# Apps",
				"- [Notes](examples/notes) - A notes app.",
				"- [Wiki](examples/wiki/) – A wiki with an en dash.",
				"* [Plain](examples/plain)",
				"- [Other](https://example.invalid/notes) - Not an example.",
				"- [Nested](examples/a/b) - Not an app folder.",
				"- [Text](examples/text) with no separator",
				"",
			].join("\n"),
			"examples",
		);
		expect([...index.entries()]).toEqual([
			["notes", { name: "Notes", summary: "A notes app." }],
			["wiki", { name: "Wiki", summary: "A wiki with an en dash." }],
			["plain", { name: "Plain", summary: "" }],
		]);
	});

	test("the first line of an id wins", () => {
		const index = composeIndex(
			"- [First](examples/notes) - one\n- [Second](examples/notes) - two\n",
			"examples",
		);
		expect(index.get("notes")).toEqual({ name: "First", summary: "one" });
	});

	test("a long line of brackets and spaces is read in linear time", () => {
		const start = performance.now();
		composeIndex(
			`- [${"[".repeat(60000)}](examples/x) - ${" ".repeat(60000)}`,
			"examples",
		);
		composeIndex(`- [a](examples/x)${" ".repeat(200000)}`, "examples");
		expect(performance.now() - start).toBeLessThan(2000);
	});
});

describe("credentials the owner gets from a provider", () => {
	test("an API token is a required secret without default, and the literal is not kept", () => {
		const app = one(
			"    environment:\n      - CLOUDFLARE_API_TOKEN=changeme\n",
		);
		expect(app.fields).toContainEqual({
			key: "CLOUDFLARE_API_TOKEN",
			label: "Cloudflare api token",
			type: "secret",
			required: true,
			default: null,
			generator: null,
		});
		expect(services(app).app?.environment).toEqual([
			"CLOUDFLARE_API_TOKEN=${CLOUDFLARE_API_TOKEN}",
		]);
		expect(app.compose).not.toContain("changeme");
	});

	test("an OIDC client secret is required, also when it has a literal default", () => {
		const app = one(
			"    environment:\n      - OG_OIDC_CLIENT_SECRET=${OG_OIDC_CLIENT_SECRET:-mysecret}\n",
		);
		expect(
			app.fields.find((f) => f.key === "OG_OIDC_CLIENT_SECRET"),
		).toMatchObject({
			type: "secret",
			required: true,
			default: null,
		});
		expect(app.compose).not.toContain("mysecret");
	});

	test("a secret-looking key with a literal value that is a credential is typed, not generated", () => {
		const app = one("    environment:\n      SRCDS_TOKEN: abc123\n");
		expect(app.fields.find((f) => f.key === "SRCDS_TOKEN")).toMatchObject({
			type: "secret",
			required: true,
		});
	});

	test("a password, a salt or a JWT secret stays a generated secret, and a POSTGRES_PASSWORD placeholder too", () => {
		const app = one(
			"    environment:\n      - POSTGRES_PASSWORD=changeme\n      - JWT_SECRET=abc\n      - ENCRYPTION_SALT_KEY=xyz\n",
		);
		expect(
			app.fields.filter((f) => f.type === "generated").map((f) => f.key),
		).toEqual(["POSTGRES_PASSWORD", "JWT_SECRET", "ENCRYPTION_SALT_KEY"]);
		expect(app.fields.find((f) => f.key === "POSTGRES_PASSWORD")).toMatchObject(
			{
				generator: "PASSWORD_64",
				length: 32,
			},
		);
	});

	test("an OIDC setting that is not a secret stays as written", () => {
		const app = one(
			"    environment:\n      - KUTT_OIDC_SCOPE=openid profile\n",
		);
		expect(services(app).app?.environment).toEqual([
			"KUTT_OIDC_SCOPE=openid profile",
		]);
	});
});

describe("a bare storage folder", () => {
	test("a bind of the storage folder itself is the app's folder named after it, not the project folder", () => {
		const app = one(
			"    volumes:\n      - ${DOCKER_VOLUME_STORAGE:-/mnt/docker-volumes}/grafana:/var/lib/grafana\n      - /mnt/docker-volumes/grafana2:/copy\n",
		);
		expect(app.level).toBe("basic");
		expect(app.folders.map((f) => [f.volume, f.target])).toEqual([
			["notes-grafana", "/var/lib/grafana"],
			["notes-grafana2", "/copy"],
		]);
	});
});

describe("two storage folders of one name", () => {
	test("two storage folders that would become one folder make the app manual", () => {
		const app = one(
			"    volumes:\n      - ${DOCKER_VOLUME_STORAGE:-/mnt/docker-volumes}/confluence/data:/a\n      - ${DOCKER_VOLUME_STORAGE:-/mnt/docker-volumes}/jira/data:/b\n",
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "two storage folders would become one folder of the app",
		});
	});

	test("the same storage folder twice is one folder, not a conflict", () => {
		const app = one(
			"    volumes:\n      - /mnt/docker-volumes/jira/data:/a\n      - /mnt/docker-volumes/jira/data:/b\n",
		);
		expect(app.level).toBe("basic");
	});
});

describe("placeholders and empty values", () => {
	test("a placeholder of the shared forms under a name that is not a secret is a required text", () => {
		const app = one("    environment:\n      - SITE=<your-site>\n");
		expect(app.fields.find((f) => f.type === "text")).toMatchObject({
			required: true,
			default: null,
		});
		expect(JSON.stringify(app)).not.toContain("your-site");
	});

	test("a credential with a placeholder is a required secret", () => {
		const app = one("    environment:\n      - RD_API_TOKEN=YOUR_TOKEN_HERE\n");
		expect(app.fields.find((f) => f.type === "secret")).toMatchObject({
			required: true,
			default: null,
		});
		expect(JSON.stringify(app)).not.toContain("YOUR_TOKEN_HERE");
	});
});

describe("an empty value", () => {
	test.each([
		["a literal", "    environment:\n      - FOO=\n"],
		["a default", "    environment:\n      - FOO=${FOO:-}\n"],
	])("%s is one the owner confirms, not a required setting", (_how, body) => {
		const app = one(body);
		expect(app.fields.find((f) => f.key === "FOO")).toMatchObject({
			required: false,
			default: null,
			emptyNeedsConfirm: true,
		});
	});
});

describe("a literal secret is never kept", () => {
	test("a digit-only password and one with a $ are generated, not kept", () => {
		const app = one(
			"    environment:\n      - DB_PASSWORD=123456\n      - ADMIN_PASS=pa$$$$w0rd\n",
		);
		expect(app.level).not.toBe("manual");
		expect(app.compose).not.toContain("123456");
		expect(app.compose).not.toContain("w0rd");
		expect(
			app.fields.filter((f) => f.type === "generated").map((f) => f.key),
		).toEqual(["DB_PASSWORD", "ADMIN_PASS"]);
	});

	test("a reference as a password is still a reference", () => {
		const app = one(
			"    environment:\n      - DB_PASSWORD=${DB_PASSWORD}\n      - ADMIN_PASS=$ADMIN\n",
		);
		expect(services(app).app?.environment).toEqual([
			"DB_PASSWORD=${DB_PASSWORD}",
			"ADMIN_PASS=$ADMIN",
		]);
		expect(app.fields.filter((f) => f.type === "generated")).toEqual([]);
	});

	test("a digit-only value of a name that is not a password stays", () => {
		const app = one(
			"    environment:\n      - API_KEY_LENGTH=32\n      - SECRET_ROUNDS=12\n",
		);
		expect(app.compose).toContain("API_KEY_LENGTH=32");
	});

	test("a password also written in a command makes the app manual", () => {
		const app = one(
			"    command: redis-server --requirepass changeme\n    environment:\n      - REDIS_PASSWORD=changeme\n",
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "uses a password in more than one place",
		});
	});

	test("a password also written in a URL makes the app manual", () => {
		const app = one(
			"    environment:\n      - DB_PASSWORD=changeme\n      - DATABASE_URL=postgres://u:changeme@db/app\n",
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "uses a password in more than one place",
		});
	});

	test("a default of ${NAME:-secret} that is also written in a command makes the app manual", () => {
		const app = one(
			"    command: serve --pass changeme\n    environment:\n      - DB_PASSWORD=${DB_PASSWORD:-changeme}\n",
		);
		expect(app.manualReason).toBe("uses a password in more than one place");
	});

	test("a password written twice as the same setting is one field and no problem", () => {
		const app = one(
			"    environment:\n      - A_PASSWORD=changeme\n      - B_PASSWORD=changeme\n",
		);
		expect(app.level).not.toBe("manual");
		expect(app.fields.filter((f) => f.type === "generated")).toHaveLength(1);
	});

	test("a credential the owner types is looked for elsewhere like any secret: its text written twice is manual", () => {
		const app = one(
			"    environment:\n      - CLIENT_ID=XXX-XXX\n      - CLIENT_SECRET=XXX-XXX\n",
		);
		expect(app.manualReason).toMatch(/more than one place/);
		const clean = one(
			"    environment:\n      - CLIENT_ID=my-id\n      - CLIENT_SECRET=XXX-XXX\n",
		);
		expect(clean.manualReason).toBeNull();
	});

	test("a short password is not looked for in other text", () => {
		const app = one(
			"    command: serve --user abc\n    environment:\n      - DB_PASSWORD=abc\n",
		);
		expect(app.level).not.toBe("manual");
	});
});

describe("a secret in a multi-line string", () => {
	test("a config whose first line is a user still counts for the password on a later line", () => {
		const app = convertCompose({
			id: "notes",
			config: "",
			compose:
				"services:\n  app:\n    image: example/app:1\n    environment:\n      - DB_PASSWORD=hunter2hunter2\nconfigs:\n  x:\n    content: |\n      POSTGRES_USER=app\n      POSTGRES_PASSWORD=hunter2hunter2\n",
		});
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "uses a password in more than one place",
		});
	});

	test("a block-scalar command is read per line too", () => {
		const app = one(
			"    command: |\n      DB_USER=app\n      serve --pass hunter2hunter2\n    environment:\n      - DB_PASSWORD=hunter2hunter2\n",
		);
		expect(app.manualReason).toBe("uses a password in more than one place");
	});
});

describe("an AUTH setting that is a switch or a mode", () => {
	test.each([
		"SMTP_AUTH=login",
		"DISABLE_AUTH=none",
		"ENABLE_AUTH=true",
		"SKIP_AUTH=yes",
		"USE_AUTH=on",
		"PROXY_AUTH=none",
		"NO_AUTH=1",
	])("%s stays as written", (entry) => {
		const app = one(`    environment:\n      - ${entry}\n`);
		expect(app.fields.filter((f) => f.type === "generated")).toEqual([]);
		expect(app.compose).toContain(entry);
	});

	test("REDIS_AUTH and BASIC_AUTH with a value are generated", () => {
		const app = one(
			"    environment:\n      - REDIS_AUTH=s3cr3tvalue\n      - BASIC_AUTH=basicvalue\n",
		);
		expect(
			app.fields.filter((f) => f.type === "generated").map((f) => f.key),
		).toEqual(["REDIS_AUTH", "BASIC_AUTH"]);
		expect(app.compose).not.toContain("s3cr3tvalue");
	});
});

test("a desktop keeps its no-login note beside the note about guessed settings", () => {
	const app = convertCompose({
		id: "desk",
		config: "",
		compose:
			"services:\n  desk:\n    image: lscr.io/linuxserver/firefox\n    ports:\n      - 3000:3000\n      - 3001:3001\n",
	});
	if ("skip" in app) throw Error(app.skip);
	expect(app.desktop).toBe(true);
	expect(app.notes?.[0]).toBe(NOTE);
	expect(app.notes?.some((n) => /no login of its own/.test(n))).toBe(true);
});
