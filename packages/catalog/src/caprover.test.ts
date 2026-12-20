import { readFileSync } from "node:fs";
import type { CatalogApp } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { convertCaprover } from "./caprover.js";
import { renderApp } from "./render.js";
import type { SourceFiles } from "./source.js";

const fixture: SourceFiles = {
	id: "notes",
	config: "",
	compose: readFileSync(
		new URL(
			"../test-fixtures/caprover/public/v5/apps/notes.yml",
			import.meta.url,
		),
		"utf8",
	),
};
const named = (id: string, compose: string): SourceFiles => ({
	id,
	config: "",
	compose,
});
function convert(input: SourceFiles): CatalogApp {
	const app = convertCaprover(input);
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
		(bytes) => Uint8Array.from({ length: bytes }, (_, i) => (i * 7) % 256),
	);

/**
 * A template whose app (`$$cap_appname`, web port 3000) uses `image`, with `lines` more lines at the service's level and
 * the `caproverOneClickApp` block `settings`. Built without `String.replace`, which reads `$$` in a replacement as one `$`.
 */
const template = (image: string, lines = "", settings = "") =>
	`captainVersion: 5
services:
    $$cap_appname:
        image: ${image}
        caproverExtra:
            containerHttpPort: '3000'
${lines}${settings}`;
/** One setting of `caproverOneClickApp.variables`. */
const variable = (id: string, label: string, defaultValue?: string) =>
	`        - id: ${id}
          label: ${label}
${defaultValue === undefined ? "" : `          defaultValue: ${defaultValue}\n`}`;
const settings = (...variables: string[]) =>
	`caproverOneClickApp:
    variables:
${variables.join("")}`;

describe("the template in neo's terms", () => {
	test("the fixture converts to caprover.notes: the web address, a text setting, a generated secret and the notes", () => {
		const app = convert(fixture);
		expect(app).toMatchObject({
			key: "caprover.notes",
			source: "caprover",
			appId: "notes",
			name: "Notes",
			summary: "A synthetic notes app that exists only for neo's tests.",
			web: { service: "notes", port: 8081 },
			level: "guided",
			manualReason: null,
			notes: [
				"Notes is a synthetic app that exists only for neo's tests.",
				"Your notes are at http://[install address]",
			],
		});
		expect(app.services.map((s) => s.name)).toEqual(["notes", "notes-cache"]);
		expect(app.fields).toEqual([
			{
				key: "CAP_NOTES_VERSION",
				label: "Notes Version",
				type: "text",
				required: false,
				default: "1.2.3",
				generator: null,
			},
			{
				key: "CAP_NOTES_SECRET",
				label: "Notes Secret",
				type: "generated",
				required: false,
				default: null,
				generator: "HEX_128",
				length: 32,
			},
		]);
		// the placeholders are worked out: the address is a reference, the cache is reached by its own name
		expect(app.compose).toContain("${APP_DOMAIN}");
		expect(app.compose).toContain("${CAP_NOTES_VERSION}");
		expect(app.compose).toContain("notes-cache:6379");
		expect(app.compose).toContain("- notes-cache");
		expect(app.compose).toContain("notes-data:/data");
		expect(app.compose).not.toContain("$$cap_");
		expect(app.compose).not.toContain("srv-captain");
		expect(app.compose).not.toContain("caproverExtra");
		expect(app.compose).not.toContain("captainVersion");
		expect(app.compose).not.toContain("caproverOneClickApp");
	});

	test("renders the address and the settings into the stack", () => {
		const app = convert(fixture);
		const { env, compose } = render(app, { CAP_NOTES_VERSION: "2.0.0" });
		expect(env).toEqual(
			expect.arrayContaining([
				{ key: "APP_DOMAIN", value: "notes.home.example", kind: "plain" },
				{ key: "CAP_NOTES_VERSION", value: "2.0.0", kind: "plain" },
			]),
		);
		const secret = env.find((e) => e.key === "CAP_NOTES_SECRET");
		expect(secret).toMatchObject({ kind: "secret" });
		expect(secret?.value).toHaveLength(32);
		expect(compose).toContain("${APP_DOMAIN}");
	});

	test("a secret-named setting with a literal default becomes a generated secret; the literal is never stored (Review Focus 4)", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_db_pass",
					"",
					settings(variable("$$cap_db_pass", "Database Password", "changeme")),
				),
			),
		);
		expect(app.fields).toEqual([
			{
				key: "CAP_DB_PASS",
				label: "Database Password",
				type: "generated",
				required: false,
				default: null,
				generator: "PASSWORD_64",
				length: 32,
			},
		]);
		expect(JSON.stringify(app)).not.toContain("changeme");
	});

	test("a version, an architecture, a user or a flag is not a secret, though its name has a secret word in it", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_valkey_version",
					"",
					settings(
						variable("$$cap_valkey_version", "Valkey Version", "'8'"),
						variable("$$cap_keycloak_admin", "Admin", "admin"),
						variable("$$cap_password_reset_disabled", "Reset", "'false'"),
					),
				),
			),
		);
		expect(app.fields.map((f) => [f.key, f.type, f.default])).toEqual([
			["CAP_VALKEY_VERSION", "text", "8"],
		]);
		const more = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_keycloak_admin$$cap_password_reset_disabled",
					"",
					settings(
						variable("$$cap_keycloak_admin", "Admin", "admin"),
						variable("$$cap_password_reset_disabled", "Reset", "'false'"),
					),
				),
			),
		);
		expect(more.fields.map((f) => [f.key, f.type, f.default])).toEqual([
			["CAP_KEYCLOAK_ADMIN", "text", "admin"],
			["CAP_PASSWORD_RESET_DISABLED", "text", "false"],
		]);
	});

	test("a hyphenated secret name is a secret: mariadb-pass is mariadb_pass", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_mariadb-pass",
					"",
					settings(variable("$$cap_mariadb-pass", "DB Password", "changeme")),
				),
			),
		);
		expect(app.fields).toEqual([
			{
				key: "CAP_MARIADB_PASS",
				label: "DB Password",
				type: "generated",
				required: false,
				default: null,
				generator: "PASSWORD_64",
				length: 32,
			},
		]);
	});

	test("two services that get one name after $$cap_appname are manual, not one of them lost", () => {
		const app = convert(
			named(
				"notes",
				`captainVersion: 5
services:
    $$cap_appname:
        image: acme/notes
    notes:
        image: acme/other
`,
			),
		);
		expect(app.level).toBe("manual");
		expect(app.manualReason).toBe("two services get the same name");
	});

	test("a generated default on a secret name is generated, never a literal", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_admin_password",
					"",
					settings(
						variable(
							"$$cap_admin_password",
							"Admin Password",
							"$$cap_gen_random_hex(20)",
						),
					),
				),
			),
		);
		expect(app.fields).toEqual([
			{
				key: "CAP_ADMIN_PASSWORD",
				label: "Admin Password",
				type: "generated",
				required: false,
				default: null,
				generator: "HEX_128",
				length: 20,
			},
		]);
	});

	test("a generated default takes its length from the generator, clamped to 8 to 128", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_a$$cap_b$$cap_c",
					"",
					settings(
						variable("$$cap_a", "Small", "$$cap_gen_random_hex(10)"),
						variable("$$cap_b", "Huge", "$$cap_gen_random_hex(200)"),
						variable("$$cap_c", "Tiny", "$$cap_gen_random_hex(2)"),
					),
				),
			),
		);
		expect(app.fields.map((f) => [f.key, f.length])).toEqual([
			["CAP_A", 10],
			["CAP_B", 128],
			["CAP_C", 8],
		]);
	});

	test("a secret-named setting without a default is required; a plain one is optional and empty", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_api_token$$cap_tz",
					"",
					settings(
						variable("$$cap_api_token", "API Token", "''"),
						variable("$$cap_tz", "Time Zone"),
					),
				),
			),
		);
		expect(app.fields).toEqual([
			{
				key: "CAP_API_TOKEN",
				label: "API Token",
				type: "secret",
				required: true,
				default: null,
				generator: null,
			},
			{
				key: "CAP_TZ",
				label: "Time Zone",
				type: "text",
				required: false,
				default: null,
				generator: null,
			},
		]);
	});

	test("two names that differ only in case get keys of their own", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_pg_version-$$cap_PG_VERSION",
					"",
					settings(
						variable("$$cap_pg_version", "Lower", "'15'"),
						variable("$$cap_PG_VERSION", "Upper", "'16'"),
					),
				),
			),
		);
		expect(app.fields.map((f) => f.key)).toEqual([
			"CAP_PG_VERSION",
			"CAP_PG_VERSION_2",
		]);
		expect(app.fields.map((f) => f.default)).toEqual(["15", "16"]);
	});

	test("the app's own service is the web address on its port; notExposeAsWebApp leaves none", () => {
		const hidden = convert(
			named(
				"notes",
				`captainVersion: 5
services:
    $$cap_appname:
        image: acme/notes
        caproverExtra:
            notExposeAsWebApp: true
`,
			),
		);
		expect(hidden).toMatchObject({ web: null, level: "basic" });
		const exposed = convert(named("notes", template("acme/notes")));
		expect(exposed.web).toEqual({ service: "notes", port: 3000 });
	});

	test("a web port neo cannot read makes the app manual", () => {
		const app = convert(
			named(
				"notes",
				`captainVersion: 5
services:
    $$cap_appname:
        image: acme/notes
        caproverExtra:
            containerHttpPort: 'web'
`,
			),
		);
		expect(app).toMatchObject({ level: "manual" });
		expect(app.manualReason).toMatch(/web port/);
	});
});

describe("placeholders neo cannot make", () => {
	test("a leftover $$cap_ text is manual, named, and leaves no CapRover text in the compose (Review Focus 1)", () => {
		const app = convert(
			named("notes", template("acme/notes:$$cap_root_domainx")),
		);
		expect(app.level).toBe("manual");
		expect(app.manualReason).toMatch(/\$\$cap_root_domainx/);
		expect(app.compose).not.toContain("$$cap_");
	});

	test("a setting default that uses an unknown CapRover helper is manual and never shipped", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_thing",
					"",
					settings(variable("$$cap_thing", "Thing", "$$cap_mystery(3)")),
				),
			),
		);
		expect(app.level).toBe("manual");
		expect(app.manualReason).toMatch(/default/);
		expect(JSON.stringify(app)).not.toContain("$$cap_");
	});

	test("a setting name with a hyphen is a setting, its key has underscores", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_mariadb-user",
					"",
					settings(variable("$$cap_mariadb-user", "Database User", "notes")),
				),
			),
		);
		expect(app.fields).toEqual([
			{
				key: "CAP_MARIADB_USER",
				label: "Database User",
				type: "text",
				required: false,
				default: "notes",
				generator: null,
			},
		]);
		expect(app.compose).toContain("${CAP_MARIADB_USER}");
	});

	test("a declared name with the app's name in front is that setting, not the app's volume", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes",
					"        volumes:\n            - $$cap_appname-downloads:/downloads\n",
					settings(
						variable("$$cap_appname-downloads", "Downloads", "/downloads"),
					),
				),
			),
		);
		expect(app.level).toBe("manual");
		expect(app.manualReason).toMatch(/variable/);
		expect(app.compose).toContain("${CAP_APPNAME_DOWNLOADS}");
	});

	test("a declared name followed by a dash and a tag is that setting, the tag stays as text", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes:$$cap_redis_version-alpine",
					"",
					settings(variable("$$cap_redis_version", "Redis", "'7'")),
				),
			),
		);
		expect(app.compose).toContain(
			"image: acme/notes:${CAP_REDIS_VERSION}-alpine",
		);
		expect(app.fields.map((f) => [f.key, f.default])).toEqual([
			["CAP_REDIS_VERSION", "7"],
		]);
	});

	test("an app file with a capital or an underscore is named in lower case, as neo names apps", () => {
		const app = convert(named("Home_Assistant", template("acme/ha")));
		expect(app).toMatchObject({
			key: "caprover.home_assistant",
			appId: "home_assistant",
			web: { service: "home_assistant", port: 3000 },
		});
		expect(app.services[0]?.name).toBe("home_assistant");
	});

	test("CapRover's own notes (a service's documentation, a numeric version) are not written into the compose", () => {
		const app = convert(
			named(
				"notes",
				`captainVersion: 5
version: 3.3
services:
    $$cap_appname:
        documentation: Taken from https://hub.docker.com/_/notes
        image: acme/notes
`,
			),
		);
		expect(app.level).toBe("basic");
		expect(app.compose).not.toContain("documentation");
		expect(app.compose).not.toContain("version");
	});

	test("a service that depends on one the template does not define is manual, not a compose error", () => {
		const app = convert(
			named(
				"notes",
				`captainVersion: 5
services:
    $$cap_appname:
        image: acme/notes
        depends_on:
            - $$cap_appname-redis
`,
			),
		);
		expect(app.level).toBe("manual");
		expect(app.manualReason).toMatch(/depends on notes-redis/);
	});

	test("a Dockerfile build in caproverExtra is manual", () => {
		const app = convert(
			named(
				"notes",
				`captainVersion: 5
services:
    $$cap_appname:
        image: acme/notes
        caproverExtra:
            containerHttpPort: '3000'
            dockerfileLines:
                - FROM alpine
`,
			),
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "builds its image from Dockerfile lines",
		});
	});

	test("a Dockerfile build in the legacy startup is manual", () => {
		const app = convert(
			named(
				"notes",
				`captainVersion: 5
services:
    $$cap_appname:
        image: acme/notes
caproverLegacyStartup:
    $$cap_appname:
        dockerfileLines:
            - FROM alpine
`,
			),
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "builds its image from Dockerfile lines",
		});
	});

	test("a volume that escapes the project through $$cap_appname is never written as a host path (Review Focus 3)", () => {
		for (const volume of [
			"            - ../$$cap_appname:/data\n",
			"            - $$cap_appname/../../etc:/etc\n",
		]) {
			const app = convertCaprover(
				named("notes", template("acme/notes", `        volumes:\n${volume}`)),
			);
			if ("skip" in app) expect(app.skip).toMatch(/volume/);
			else expect(app).toMatchObject({ level: "manual" });
		}
	});

	test("a service name that neo cannot use is manual, not skipped", () => {
		const app = convert(
			named(
				"a".repeat(40),
				`captainVersion: 5
services:
    $$cap_appname:
        image: acme/notes
    $$cap_appname-migration-delete-me-after-install:
        image: acme/notes
`,
			),
		);
		expect(app).toMatchObject({ level: "manual" });
		expect(app.manualReason).toMatch(/service name/);
		expect(app.services).toHaveLength(2);
	});

	test("the legacy startup command is set on its service", () => {
		const app = convert(
			named(
				"notes",
				`captainVersion: 5
services:
    $$cap_appname:
        image: acme/notes
    $$cap_appname-cache:
        image: redis:7
caproverLegacyStartup:
    $$cap_appname-cache:
        command: ['redis-server', '--appendonly', 'yes']
`,
			),
		);
		expect(app.compose).toContain("command:");
		expect(app.compose).toContain("- --appendonly");
	});

	test("a template that is not CapRover version 5 is a skip, and so is an app id neo cannot use", () => {
		expect(
			convertCaprover(
				named(
					"notes",
					template("acme/notes").replace(
						"captainVersion: 5",
						"captainVersion: 4",
					),
				),
			),
		).toHaveProperty("skip");
		expect(
			convertCaprover(named("Notes.Old", template("acme/notes"))),
		).toHaveProperty("skip");
	});
});

describe("large input", () => {
	test("reference-heavy text converts in linear time", () => {
		const started = Date.now();
		const app = convertCaprover(
			named("notes", template(`acme/notes:${"$$cap_unknown".repeat(15000)}`)),
		);
		expect(Date.now() - started).toBeLessThan(2000);
		expect(app).toEqual({ skip: "it has too many variables" });
	});
});

describe("placeholders and empty defaults", () => {
	// biome-ignore lint/suspicious/noTemplateCurlyInString: a Compose variable
	const zurg = () =>
		convert(
			named(
				"zurg",
				template(
					"example/zurg:1",
					"        environment:\n            TOKEN: $$cap_token\n            LEVEL: $$cap_level\n            NOTE: $$cap_note\n            SITE: $$cap_site\n            TAG: '${TAG:-YOUR_TAG_HERE}'\n",
					settings(
						variable(
							"$$cap_token",
							"Real-Debrid token",
							"YOUR_RD_API_TOKEN_HERE",
						),
						variable("$$cap_level", "Level", "info"),
						variable("$$cap_note", "Note", "''"),
						variable("$$cap_site", "Site", "'<your-site>'"),
					),
				),
			),
		);
	const field = (key: string) => zurg().fields.find((f) => f.key === key);

	test("a credential with a placeholder is a required secret without default", () => {
		expect(field("CAP_TOKEN")).toMatchObject({
			type: "secret",
			required: true,
			default: null,
		});
	});

	test("a plain setting with a placeholder is a required text without default", () => {
		expect(field("CAP_SITE")).toMatchObject({
			type: "text",
			required: true,
			default: null,
		});
	});

	test("a setting that is empty on purpose is confirmed by the owner; a real default is not", () => {
		expect(field("CAP_NOTE")).toMatchObject({
			required: false,
			default: null,
			emptyNeedsConfirm: true,
		});
		expect(field("CAP_LEVEL")).toMatchObject({ default: "info" });
		expect(field("CAP_LEVEL")?.emptyNeedsConfirm).toBeUndefined();
	});

	test("the placeholder text is nowhere in the app", () => {
		const text = JSON.stringify(zurg());
		expect(text).not.toContain("YOUR_RD_API_TOKEN_HERE");
		expect(text).not.toContain("YOUR_TAG_HERE");
		expect(text).not.toContain("your-site");
	});

	test("a secret that is not a credential stays generated", () => {
		const app = convert(
			named(
				"db",
				template(
					"example/db:$$cap_db-password",
					"",
					settings(variable("$$cap_db-password", "Password", "changeme")),
				),
			),
		);
		expect(app.fields[0]).toMatchObject({
			type: "generated",
			generator: "PASSWORD_64",
			length: 32,
		});
	});
});

describe("a literal secret is never kept", () => {
	test("a digit-only default of a password is generated", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes",
					"        environment:\n            DB_PASSWORD: $$cap_db_pass\n",
					settings(variable("$$cap_db_pass", "Database Password", "123456")),
				),
			),
		);
		expect(app.fields[0]).toMatchObject({ type: "generated" });
		expect(JSON.stringify(app)).not.toContain("123456");
	});

	test("a default with a $ is generated", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes",
					"        environment:\n            DB_PASSWORD: $$cap_db_pass\n",
					settings(
						variable("$$cap_db_pass", "Database Password", "'pa$$w0rd'"),
					),
				),
			),
		);
		expect(app.fields[0]).toMatchObject({ type: "generated" });
		expect(JSON.stringify(app)).not.toContain("w0rd");
	});

	test("a default that the compose text also writes makes the app manual", () => {
		const app = convert(
			named(
				"notes",
				template(
					"acme/notes",
					"        command: serve --pass changeme\n        environment:\n            DB_PASSWORD: $$cap_db_pass\n",
					settings(variable("$$cap_db_pass", "Database Password", "changeme")),
				),
			),
		);
		expect(app).toMatchObject({
			level: "manual",
			manualReason: "uses a password in more than one place",
		});
	});
});

test("a desktop keeps its no-login note beside the template's own instructions", () => {
	const app = convert(
		named(
			"desk",
			`${template("lscr.io/linuxserver/firefox")}${settings()}
    instructions:
        start: Read this first
`,
		),
	);
	expect(app.desktop).toBe(true);
	expect(app.notes?.[0]).toBe("Read this first");
	expect(app.notes?.some((n) => /no login of its own/.test(n))).toBe(true);
});
