// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are Compose variables
// The literal passwords of templates: the shapes in which replacing one side of a password would break an app that worked
// as the template wrote it. Each is a synthetic copy of a real app; where neo cannot prove the replacement complete the app
// is manual.
import { describe, expect, test } from "vitest";
import { convertCasaOS } from "./casaos.js";
import { convertRuntipi } from "./runtipi.js";
import { convertUmbrel } from "./umbrel.js";

const casa = (services: string) => {
	const result = convertCasaOS({
		id: "App",
		config: "",
		compose: `services:\n${services}\nx-casaos:\n  main: app\n  title: {en_US: App}\n  port_map: '8080'\n`,
	});
	if ("skip" in result) throw Error(result.skip);
	return result;
};
const app = (env: string, extra = "") =>
	`  app:\n    image: acme/app\n    ports: ['8080:8080']\n    environment:\n${env}\n${extra}`;
const manual = (a: { level: string; manualReason?: string | null }) => ({
	level: a.level,
	reason: a.manualReason ?? "",
});

describe("the other side of a password is not in the template", () => {
	test("a database whose password only the app's image default knows is manual (paperless-ngx)", () => {
		const a = casa(`${app("      PAPERLESS_REDIS: redis://broker:6379")}  db:
    image: postgres:17
    environment:
      POSTGRES_DB: paperless
      POSTGRES_USER: paperless
      POSTGRES_PASSWORD: paperless
`);
		expect(manual(a)).toEqual({
			level: "manual",
			reason: expect.stringContaining("database password"),
		});
	});

	test("the same database with the password written on the app's side too stays guided, as one field", () => {
		const a = casa(`${app("      DB_PASSWORD: paperless")}  db:
    image: postgres:17
    environment:
      POSTGRES_PASSWORD: paperless
`);
		expect(a.level).toBe("guided");
		expect(a.fields.filter((f) => f.type === "generated")).toHaveLength(1);
	});

	test("a root password only the database reads is fine", () => {
		const a = casa(`${app("      DB_HOST: db")}  db:
    image: mariadb:11
    environment:
      MYSQL_ROOT_PASSWORD: rootsecret1
`);
		expect(a.level).toBe("guided");
	});

	test("a database that is the whole app is fine", () => {
		const a = casa(`  app:
    image: postgres:17
    ports: ['8080:5432']
    environment:
      POSTGRES_PASSWORD: postgres
`);
		expect(a.level).toBe("guided");
	});
});

describe("the password is written in an address", () => {
	test("a short password inside a connection string is manual (Qui)", () => {
		const a =
			casa(`${app("      QUI__DATABASE_DSN: postgres://qui:qui@qui-postgres:5432/qui")}  qui-postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: qui
      POSTGRES_PASSWORD: qui
      POSTGRES_DB: qui
`);
		expect(manual(a)).toEqual({
			level: "manual",
			reason: expect.stringContaining("more than one place"),
		});
	});

	test("a password in a setting whose name ends in DB is read (Umbrel nocodb)", () => {
		const a = convertUmbrel({
			id: "nocodb",
			config: "name: NocoDB\ncategory: files",
			compose: `
services:
  app_proxy:
    environment: {APP_HOST: nocodb_web_1, APP_PORT: 8080}
  web:
    image: nocodb/nocodb
    environment:
      NC_DB: "pg://nocodb_postgres_1:5432?u=nocodb&p=itworkslocally&d=nocodb"
  postgres:
    image: postgres:18
    environment:
      POSTGRES_PASSWORD: itworkslocally
`,
		});
		if ("skip" in a) throw Error(a.skip);
		expect(manual(a)).toEqual({
			level: "manual",
			reason: expect.stringContaining("more than one place"),
		});
	});

	test("a user name that equals the password is no second place", () => {
		const a = casa(
			`${app("      DB_USER: casaos1\n      DB_PASSWORD: casaos1")}`,
		);
		expect(a.level).toBe("guided");
	});
});

describe("equal texts", () => {
	test("short equal texts under two names, written as defaults or as text, are manual", () => {
		for (const services of [
			`${app("      DB_PASS: ${DB_PASS:-db}")}  pg:
    image: postgres
    environment:
      POSTGRES_PASSWORD: \${PG_PASS:-db}
`,
			`${app("      DB_PASS: pw1")}  pg:
    image: postgres
    environment:
      POSTGRES_PASSWORD: pw1
`,
		])
			expect(manual(casa(services))).toEqual({
				level: "manual",
				reason: expect.stringContaining("more than one place"),
			});
	});

	test("a typed credential and a generated secret of one text are linked or manual (AWS key and bundled MinIO)", () => {
		const a =
			casa(`${app("      AWS_SECRET_ACCESS_KEY: minio123secret\n      AWS_ACCESS_KEY_ID: minio")}  minio:
    image: minio/minio
    environment:
      MINIO_ROOT_PASSWORD: minio123secret
`);
		expect(manual(a)).toEqual({
			level: "manual",
			reason: expect.stringContaining("more than one place"),
		});
	});

	test("a placeholder key that stays written in a command is manual", () => {
		const a = casa(
			`${app("      NB_SETUP_KEY: changeme", "    command: run --key changeme\n")}`,
		);
		expect(a.level).toBe("manual");
	});

	test("a typed credential written once is fine", () => {
		const a = casa(`${app("      NB_SETUP_KEY: changeme")}`);
		expect(a.level).toBe("guided");
		expect(a.fields.find((f) => f.key === "NB_SETUP_KEY")).toMatchObject({
			type: "secret",
			required: true,
		});
	});
});

describe("values neo cannot make", () => {
	test.each([
		[
			"an escaped bcrypt hash",
			"ADMIN_PASSWORD: '$$2y$$10$$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy'",
		],
		[
			"an argon2 hash",
			"ADMIN_PASSWORD: '$$argon2id$$v=19$$m=65540,t=3,p=4$$abc$$def'",
		],
		[
			"a SHA-256 digest",
			"ADMIN_PASSWORD_SHA256: 5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8",
		],
		[
			"a hex digest under a password name",
			"ADMIN_PASSWORD: 5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8",
		],
	])("%s is manual", (_, line) => {
		expect(manual(casa(app(`      ${line}`)))).toEqual({
			level: "manual",
			reason: expect.stringContaining("hash"),
		});
	});

	test("a salt or a key beside the word hash is generated, not manual", () => {
		const a = casa(
			app(
				"      HASH_SALT: abcdefgh12345678\n      SESSION_HASH_KEY: f00dfeedbeefcafe",
			),
		);
		expect(a.level).toBe("guided");
		expect(a.fields.filter((f) => f.type === "generated")).toHaveLength(2);
	});

	test("a hex secret under a name that is no password name is generated", () => {
		const a = casa(
			app(
				"      SECRET_KEY: 5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8",
			),
		);
		expect(a.level).toBe("guided");
	});

	test.each(["NEO4J_AUTH: neo4j/password1", "BASIC_AUTH: admin:hunter22"])(
		"a user and password in one value (%s) is manual",
		(line) => {
			expect(manual(casa(app(`      ${line}`)))).toEqual({
				level: "manual",
				reason: expect.stringContaining("user and password"),
			});
		},
	);

	test("an empty value in the list form is an empty setting, asked", () => {
		const a = casa(
			app("      - SCREENSCRAPER_PASSWORD=\"\"\n      - IGDB_CLIENT_SECRET=''"),
		);
		expect(a.fields.some((f) => f.type === "generated")).toBe(false);
		expect(
			a.fields.find((f) => f.key === "SCREENSCRAPER_PASSWORD"),
		).toMatchObject({
			emptyNeedsConfirm: true,
		});
	});

	test("the Turnstile test keys stay as written, and SECRET_KEY placeholders are generated", () => {
		const a = casa(
			app(`      CF_TURNSTILE_SITE_KEY: 1x00000000000000000000AA
      CF_TURNSTILE_SECRET_KEY: 1x0000000000000000000000000000000AA
      SECRET_KEY: your_secret_key_here
      APP_KEY: change-me`),
		);
		expect(a.compose).toContain(
			"CF_TURNSTILE_SECRET_KEY: 1x0000000000000000000000000000000AA",
		);
		expect(a.fields.find((f) => f.key === "SECRET_KEY")).toMatchObject({
			type: "generated",
		});
		expect(a.fields.find((f) => f.key === "APP_KEY")).toMatchObject({
			type: "generated",
		});
	});
});

describe("Runtipi", () => {
	test("a database password only the database writes is manual (paperless-ngx shape)", () => {
		const a = convertRuntipi({
			id: "paperless",
			config: JSON.stringify({ name: "Paperless", form_fields: [] }),
			compose: JSON.stringify({
				schemaVersion: 2,
				services: [
					{
						name: "paperless",
						isMain: true,
						internalPort: 8000,
						image: "acme/paperless",
					},
					{
						name: "db",
						image: "postgres:17",
						environment: [{ key: "POSTGRES_PASSWORD", value: "paperless" }],
					},
				],
			}),
		});
		if ("skip" in a) throw Error(a.skip);
		expect(manual(a).level).toBe("manual");
	});
});
