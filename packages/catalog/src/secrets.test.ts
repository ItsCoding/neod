import { describe, expect, test } from "vitest";
import { appearsIn, isPasswordName, looksSecret } from "./secrets.js";

describe("a name that holds a secret", () => {
	test.each([
		"db_pass",
		"postgres_password",
		"admin_password",
		"api_key",
		"jwt_secret",
		"app_token",
		"POSTGRES_PASSWORD",
		"mariadb-pass",
		"encryption_salt",
		"salt",
		"db_pw",
		"auth",
		"basic_auth",
		"redis_auth",
	])("%s is a secret", (name) => {
		expect(looksSecret(name.replaceAll("-", "_"))).toBe(true);
	});
});

describe("a name that holds a version, an architecture, a user or a flag", () => {
	test.each([
		"keycloak_version",
		"keycloak_admin",
		"keydb_version",
		"keydb_architecture",
		"supertokens_version",
		"valkey_version",
		"jwt_token_expire_in",
		"password_reset_disabled",
		"secret_enable",
		"auth_apple_private_key_filepath",
		"auth_enabled",
		"auth_url",
		"auth_type",
		"auth_provider",
		"salt_length",
		"pw_min",
		"authority",
	])("%s is not a secret", (name) => {
		expect(looksSecret(name)).toBe(false);
	});
});

describe("a name whose last word is a password word", () => {
	test.each([
		"DB_PASSWORD",
		"DB_PASS",
		"DB_PWD",
		"DB_PASSWD",
		"MY_PASSPHRASE",
		"db_pw",
		"PASSWORD",
	])("%s is a password", (name) => {
		expect(isPasswordName(name)).toBe(true);
	});
	test.each(["API_KEY", "JWT_SECRET", "PASSWORD_FILE", "PASS_LENGTH", "AUTH"])(
		"%s is not",
		(name) => {
			expect(isPasswordName(name)).toBe(false);
		},
	);
});

describe("a text that is still written somewhere in a document", () => {
	test("finds a text of four or more characters in any string, never in a key", () => {
		const doc = { services: { app: { command: "serve --pass hunter22 x" } } };
		expect(appearsIn(doc, ["hunter22"])).toBe(true);
		expect(appearsIn(doc, ["other"])).toBe(false);
		expect(appearsIn({ hunter22: 1 }, ["hunter22"])).toBe(false);
		expect(appearsIn({ a: "abc" }, ["abc"])).toBe(false);
	});

	test("a secret inside a longer name, a path or a host is not written on its own", () => {
		for (const text of [
			"chevereto-db",
			"traefik.http.middlewares.chevereto.x",
			"jdbc:postgresql://db:5432/sonar",
			"/data/sonar/files",
			"chevereto_data",
		])
			expect(appearsIn({ a: text }, ["chevereto", "sonar"])).toBe(false);
		for (const text of [
			"redis-server --requirepass chevereto",
			"postgres://u:chevereto@db/app",
			"--password=chevereto",
			"chevereto",
		])
			expect(appearsIn({ a: text }, ["chevereto"])).toBe(true);
	});

	test("a name that is the same word is not a second place: an image, a user, a database", () => {
		const doc = {
			services: {
				db: {
					image: "postgres",
					environment: [
						"POSTGRES_USER=postgres",
						"POSTGRES_DB=postgres",
						"sonar.jdbc.username=postgres",
					],
					volumes: ["postgres:/var/lib/postgresql/data"],
					depends_on: ["postgres"],
					labels: ["traefik.http.routers.postgres.rule=Host(`postgres`)"],
				},
				app: { environment: { DB_USER: "postgres" } },
			},
		};
		expect(appearsIn(doc, ["postgres"])).toBe(false);
		expect(
			appearsIn({ environment: ["URL=postgres://u:postgres@db"] }, [
				"postgres",
			]),
		).toBe(true);
	});
});

describe("a name that ends in AUTH", () => {
	test.each([
		"enable_auth",
		"disable_auth",
		"skip_auth",
		"use_auth",
		"no_auth",
	])("%s is a switch, not a secret", (name) => {
		expect(looksSecret(name)).toBe(false);
	});

	test.each([
		["SMTP_AUTH", "login"],
		["DISABLE_AUTH", "none"],
		["PROXY_AUTH", "none"],
		["SMTP_AUTH", "PLAIN"],
		["MAIL_AUTH", "Bearer"],
		["LDAP_AUTH", "ldap"],
		["WEB_AUTH", "oidc"],
		["WEB_AUTH", "oauth"],
		["WEB_AUTH", "digest"],
		["WEB_AUTH", "basic"],
		["WEB_AUTH", "true"],
		["WEB_AUTH", "Off"],
		["WEB_AUTH", "0"],
		["WEB_AUTH", "1"],
		["WEB_AUTH", "yes"],
		["WEB_AUTH", ""],
	])("%s=%s is a mode or a flag, not a secret", (name, value) => {
		expect(looksSecret(name, value)).toBe(false);
	});

	test.each([
		["REDIS_AUTH", "s3cr3tvalue"],
		["BASIC_AUTH", "user:pass"],
		["AUTH", "s3cr3tvalue"],
	])("%s=%s is a secret", (name, value) => {
		expect(looksSecret(name, value)).toBe(true);
	});

	test("the value only matters for a name that is a secret by AUTH alone", () => {
		expect(looksSecret("DB_PASSWORD", "none")).toBe(true);
		expect(looksSecret("API_KEY", "true")).toBe(true);
	});
});

describe("a text written in a multi-line string", () => {
	test("only the line of a name is excluded, the other lines are read", () => {
		const text = "DB_USER=hunter2hunter2\nDB_PASSWORD=hunter2hunter2\n";
		expect(appearsIn({ a: text }, ["hunter2hunter2"])).toBe(true);
		expect(
			appearsIn({ a: "DB_USER=hunter2hunter2\nPORT=80\n" }, ["hunter2hunter2"]),
		).toBe(false);
		expect(
			appearsIn({ a: "POSTGRES_USER=app\nPOSTGRES_PASSWORD=hunter2hunter2" }, [
				"hunter2hunter2",
			]),
		).toBe(true);
		expect(
			appearsIn({ a: "line one\r\nDB_PASSWORD=hunter2hunter2" }, [
				"hunter2hunter2",
			]),
		).toBe(true);
	});
});
