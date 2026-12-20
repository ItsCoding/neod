// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are Compose variables
import { readFileSync } from "node:fs";
import type { CatalogApp } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { convertCoolify } from "./coolify.js";
import { renderApp } from "./render.js";

function counter(): (bytes: number) => Uint8Array {
	let next = 0;
	return (bytes) => Uint8Array.from({ length: bytes }, () => next++ % 256);
}

function convert(text: string, file = "demo.yaml"): CatalogApp {
	const result = convertCoolify({ file, text });
	if ("skip" in result) throw new Error(`skipped: ${result.skip}`);
	return result;
}
const gallery = () =>
	convert(
		readFileSync(
			new URL("../test-fixtures/coolify/demo-gallery.yaml", import.meta.url),
			"utf8",
		),
		"demo-gallery.yaml",
	);

const address = {
	primaryUrl: "https://photos.example.org",
	primaryHost: "photos.example.org",
};
const render = (
	app: CatalogApp,
	choice: Partial<Parameters<typeof renderApp>[1]> = {},
) =>
	renderApp(
		app,
		{
			values: { ADMIN_EMAIL: "owner@example.org" },
			folders: [],
			address,
			...choice,
		},
		counter(),
	);
const envOf = (result: ReturnType<typeof renderApp>) =>
	Object.fromEntries(result.env.map((e) => [e.key, [e.kind, e.value]]));

describe("fields", () => {
	test("generated values and variables become fields", () => {
		expect(gallery().fields).toEqual([
			{
				key: "ADMIN_EMAIL",
				label: "Admin email",
				type: "text",
				required: true,
				default: null,
				generator: null,
			},
			{
				key: "TITLE",
				label: "Title",
				type: "text",
				required: false,
				default: "My gallery",
				generator: null,
			},
			{
				key: "SERVICE_PASSWORD_POSTGRES",
				label: "Postgres password",
				type: "generated",
				required: false,
				default: null,
				generator: "PASSWORD",
			},
			{
				key: "SERVICE_HEX_32_SESSION",
				label: "Session key",
				type: "generated",
				required: false,
				default: null,
				generator: "HEX_32",
			},
		]);
	});

	test("a secret by name, a required one and a nested default", () => {
		const app = convert(`services:
  web:
    image: a
    environment:
      - 'API_TOKEN=\${API_TOKEN}'
      - 'B=\${DB_HOST:-\${FALLBACK_HOST}}'
      - 'C=\${STRICT?say something}'
      - 'D=$PLAIN and $$NOT'
`);
		expect(app.fields.map((f) => [f.key, f.type, f.required])).toEqual([
			["API_TOKEN", "secret", false],
			["DB_HOST", "text", false],
			["FALLBACK_HOST", "text", false],
			["STRICT", "text", true],
			["PLAIN", "text", false],
		]);
	});

	test("the content of a file is not read for variables", () => {
		const app = convert(`services:
  web:
    image: a
    volumes:
      - type: bind
        source: ./a.sh
        target: /a.sh
        content: 'echo \${NOT_A_FIELD}'
`);
		expect(app.fields).toEqual([]);
	});
});

describe("renderApp", () => {
	test("fills the address, the generated secrets and what the owner typed", () => {
		const result = render(gallery());
		const env = envOf(result);
		expect(env.SERVICE_URL_GALLERY).toEqual(["plain", address.primaryUrl]);
		expect(env.SERVICE_FQDN_GALLERY).toEqual(["plain", address.primaryHost]);
		expect(env.ADMIN_EMAIL).toEqual(["plain", "owner@example.org"]);
		expect(env.SERVICE_PASSWORD_POSTGRES?.[0]).toBe("secret");
		expect(env.SERVICE_PASSWORD_POSTGRES?.[1]).toMatch(/^[A-Za-z0-9]{32}$/);
		expect(env.SERVICE_HEX_32_SESSION?.[1]).toMatch(/^[0-9a-f]{32}$/);
		// one value for one name, however often it is used
		expect(
			result.env.filter((e) => e.key === "SERVICE_PASSWORD_POSTGRES"),
		).toHaveLength(1);
		// an unchanged default stays in the compose file
		expect(env.TITLE).toBeUndefined();
		// no value is written into the compose text
		expect(result.compose).not.toContain("owner@example.org");
		expect(result.compose).not.toContain(
			env.SERVICE_PASSWORD_POSTGRES?.[1] as string,
		);
	});

	test("writes a default only when it was changed", () => {
		expect(
			envOf(
				render(gallery(), {
					values: { ADMIN_EMAIL: "a@b.example", TITLE: "My gallery" },
				}),
			).TITLE,
		).toBeUndefined();
		expect(
			envOf(
				render(gallery(), {
					values: { ADMIN_EMAIL: "a@b.example", TITLE: "Holidays" },
				}),
			).TITLE,
		).toEqual(["plain", "Holidays"]);
	});

	test("a $ in a value stays literal: it is only ever a variable's value", () => {
		const result = render(gallery(), {
			values: { ADMIN_EMAIL: "a$b${c}@example.org" },
		});
		expect(envOf(result).ADMIN_EMAIL).toEqual(["plain", "a$b${c}@example.org"]);
		expect(result.compose).toContain("ADMIN_EMAIL=${ADMIN_EMAIL:?}");
	});

	test.each(["a\nb", "a\rb"])("refuses a value with a newline", (value) => {
		expect(() =>
			render(gallery(), { values: { ADMIN_EMAIL: value } }),
		).toThrow();
	});

	test("refuses a missing required value and an unknown one", () => {
		expect(() => render(gallery(), { values: {} })).toThrow(/Admin email/);
		expect(() => render(gallery(), { values: { ADMIN_EMAIL: "" } })).toThrow();
		for (const key of ["OTHER", "SERVICE_PASSWORD_POSTGRES", "__proto__"])
			expect(() =>
				render(gallery(), {
					values: Object.fromEntries([
						["ADMIN_EMAIL", "a@b.example"],
						[key, "x"],
					]),
				}),
			).toThrow();
	});

	test("a folder choice replaces the volume with a bind of the folder", () => {
		const result = render(gallery(), {
			folders: [{ id: "gallery:/usr/src/photos", path: "/srv/data/a b" }],
		});
		const compose = parse(result.compose) as {
			services: { gallery: { volumes: unknown[] } };
			volumes: Record<string, unknown>;
		};
		expect(compose.services.gallery.volumes).toEqual([
			{
				type: "bind",
				source: "/srv/data/a b",
				target: "/usr/src/photos",
				bind: { create_host_path: true },
			},
			"gallery-data:/var/lib/gallery",
		]);
		expect(Object.keys(compose.volumes)).toEqual([
			"gallery-data",
			"gallery-db",
		]);
	});

	test("folders that share a volume share the choice, read-only is kept", () => {
		const app = convert(`services:
  a:
    image: x
    volumes:
      - shared:/data
  b:
    image: y
    volumes:
      - shared:/in:ro
  c:
    image: z
    volumes:
      - type: volume
        source: shared
        target: /also
        read_only: true
        volume:
          nocopy: true
`);
		const result = renderApp(
			app,
			{
				values: {},
				folders: [{ id: "a:/data", path: "/mnt/neo/media/x" }],
				address,
			},
			counter(),
		);
		const compose = parse(result.compose) as {
			services: Record<string, { volumes: Record<string, unknown>[] }>;
			volumes?: unknown;
		};
		for (const name of ["a", "b", "c"])
			expect(compose.services[name]?.volumes[0]).toMatchObject({
				type: "bind",
				source: "/mnt/neo/media/x",
			});
		expect(compose.services.a?.volumes[0]).not.toHaveProperty("read_only");
		expect(compose.services.b?.volumes[0]).toMatchObject({ read_only: true });
		expect(compose.services.c?.volumes[0]).toMatchObject({ read_only: true });
		expect(compose.services.c?.volumes[0]).not.toHaveProperty("volume");
		expect(compose.volumes).toBeUndefined();
	});

	test("refuses two different folders for one volume, and an unknown folder", () => {
		const app = convert(`services:
  a:
    image: x
    volumes: ['shared:/a']
  b:
    image: y
    volumes: ['shared:/b']
`);
		const go = (folders: { id: string; path: string | null }[]) =>
			renderApp(app, { values: {}, folders, address }, counter());
		expect(() =>
			go([
				{ id: "a:/a", path: "/srv/x" },
				{ id: "b:/b", path: "/srv/y" },
			]),
		).toThrow();
		expect(() => go([{ id: "a:/nope", path: "/srv/x" }])).toThrow();
		expect(() => go([{ id: "a:/a", path: null }])).not.toThrow();
	});

	test("a $ in a folder is not a variable for Compose", () => {
		const result = render(gallery(), {
			folders: [{ id: "gallery:/var/lib/gallery", path: "/srv/a$b" }],
		});
		expect(result.compose).toContain("/srv/a$$b");
	});

	test("does not change the app it was given", () => {
		const app = gallery();
		const before = structuredClone(app);
		render(app, {
			folders: [{ id: "gallery:/usr/src/photos", path: "/srv/x" }],
		});
		expect(app).toEqual(before);
	});
});

describe("the owner of app data", () => {
	const app = (compose: string): CatalogApp => ({
		...gallery(),
		compose,
		fields: [],
		folders: [
			{
				id: "web:/data",
				label: "Data",
				service: "web",
				target: "/data",
				volume: "app-data",
				kind: "app",
			},
		],
	});
	interface Service {
		image: string;
		user?: string;
		command?: string[];
		volumes?: unknown[];
		depends_on?: unknown;
		network_mode?: string;
		restart?: string;
		labels?: Record<string, string>;
	}
	const run = (
		compose: string,
		choice: Partial<Parameters<typeof renderApp>[1]> = {},
	) =>
		(
			parse(
				renderApp(
					app(compose),
					{ values: {}, folders: [], address, ...choice },
					counter(),
				).compose,
			) as { services: Record<string, Service> }
		).services;
	const one = (web: string, rest = "") => `
services:
  web:
    image: example/web:1
${web}
${rest}
volumes:
  app-data:
`;

	test("a service with a user gets its volumes owned before it starts", () => {
		const services = run(
			one(
				`    user: "1000:1000"
    volumes: ["app-data:/data"]
    depends_on: [db]`,
				`  db:
    image: postgres:17
    volumes: ["db-data:/var/lib/postgresql/data"]`,
			) + "  db-data:\n",
		);
		expect(services["neo-owner-web"]).toEqual({
			image: expect.stringMatching(/^busybox:[\d.]+@sha256:[0-9a-f]{64}$/),
			user: "0:0",
			command: ["chown", "-R", "-h", "1000:1000", "/neo-volumes/0"],
			volumes: ["app-data:/neo-volumes/0"],
			network_mode: "none",
			restart: "no",
			labels: { "neo.oneshot": "true" },
		});
		expect(services.web?.depends_on).toEqual({
			db: { condition: "service_started" },
			"neo-owner-web": { condition: "service_completed_successfully" },
		});
		expect(Object.keys(services)).toEqual(["web", "db", "neo-owner-web"]);
	});

	test.each([
		[
			"PUID in a list",
			`    environment: ["PUID=1000", "PGID=100"]`,
			"1000:100",
		],
		["PUID in a map", "    environment: {PUID: 1001}", "1001"],
		[
			"a variable with a default, kept as written",
			`    environment: ["PUID=\${PUID:-1000}"]`,
			"${PUID:-1000}",
		],
		[
			"root first, then PUID",
			`    user: root\n    environment: ["PUID=1000"]`,
			"1000",
		],
		["a user by number", "    user: 101:101", "101:101"],
	])("%s", (_, web, owner) => {
		const services = run(one(`${web}\n    volumes: ["app-data:/data"]`));
		expect(services["neo-owner-web"]?.command?.[3]).toBe(owner);
	});

	test.each([
		["no user", ""],
		["root", "    user: 0:0"],
		["PUID of root", `    environment: ["PUID=0"]`],
		["a name busybox cannot know", "    user: postgres"],
		["a made-up user name", "    user: ${SERVICE_USER_POSTGRESQL}"],
		["a variable nobody set", `    environment: ["PUID=\${PUID}"]`],
		["a group that is no number", `    user: "1000:users"`],
		["a value that is no number", `    user: "\${WHO:-1000 /}"`],
	])("leaves it alone: %s", (_, web) => {
		const services = run(one(`${web}\n    volumes: ["app-data:/data"]`));
		expect(Object.keys(services)).toEqual(["web"]);
	});

	test("never mounts a folder the owner chose", () => {
		const web = `    user: "1000"
    volumes: ["app-data:/data", "cache:/cache", "/srv/x:/x"]`;
		const compose = `${one(web)}  cache:\n`;
		const moved = run(compose, {
			folders: [{ id: "web:/data", path: "/srv/data/photos" }],
		});
		expect(moved["neo-owner-web"]?.volumes).toEqual(["cache:/neo-volumes/0"]);
		expect(
			run(one(`    user: "1000"\n    volumes: ["app-data:/data"]`), {
				folders: [{ id: "web:/data", path: "/srv/data/photos" }],
			}),
		).not.toHaveProperty("neo-owner-web");
	});

	test("mounts only volumes of this app that the service writes", () => {
		const services = run(`
services:
  web:
    image: example/web:1
    user: "1000"
    volumes:
      - app-data:/data
      - read:/read:ro
      - {type: volume, source: long, target: /long}
      - {type: volume, source: sealed, target: /sealed, read_only: true}
      - /anonymous
      - ./relative:/relative
      - \${HOST_DIR}:/var
      - {type: bind, source: /etc, target: /etc-host}
      - theirs:/theirs
      - named:/named
      - device:/device
      - undeclared:/undeclared
volumes:
  app-data:
  read:
  long: {}
  sealed:
  theirs: {external: true}
  named: {name: another_app_data}
  device: {driver_opts: {type: none, o: bind, device: /etc}}
`);
		expect(services["neo-owner-web"]?.volumes).toEqual([
			"app-data:/neo-volumes/0",
			"long:/neo-volumes/1",
		]);
	});

	test("leaves a volume that two users share", () => {
		const services = run(`
services:
  web:
    image: example/web:1
    user: "1000"
    volumes: ["app-data:/data", "own:/own"]
  worker:
    image: example/web:1
    user: "1001"
    volumes: ["app-data:/data"]
volumes:
  app-data:
  own:
`);
		expect(services["neo-owner-web"]?.volumes).toEqual(["own:/neo-volumes/0"]);
		expect(services).not.toHaveProperty("neo-owner-worker");
	});
});

describe("the owner of a folder the app's files move to", () => {
	const app = (compose: string): CatalogApp => ({
		...gallery(),
		compose,
		fields: [],
		folders: [
			{
				id: "web:/downloads",
				label: "Downloads",
				service: "web",
				target: "/downloads",
				volume: "downloads",
				kind: "user",
			},
		],
	});
	const ownersOf = (services: string, path: string | null = "/srv/data/a/d") =>
		renderApp(
			app(`services:\n${services}volumes:\n  downloads:\n`),
			{
				values: {},
				folders: [{ id: "web:/downloads", path }],
				address,
			},
			counter(),
		).folderOwners;
	const web = (more: string, mount = "downloads:/downloads") =>
		`  web:\n    image: a\n${more}    volumes: ["${mount}"]\n`;

	test("is the one user that writes it, as numbers", () => {
		expect(
			ownersOf(web(`    environment: ["PUID=\${PUID:-1000}", "PGID=100"]\n`)),
		).toEqual({ downloads: "1000:100" });
		expect(ownersOf(web("    user: '101'\n"))).toEqual({ downloads: "101" });
	});

	test.each([
		["nobody says who", web("")],
		["it is root", web("    user: 0:0\n")],
		["it is only read", web("    user: '101'\n", "downloads:/downloads:ro")],
		[
			"two users write it",
			`${web("    user: '101'\n")}  two:\n    image: a\n    user: '102'\n    volumes: ["downloads:/d"]\n`,
		],
	])("is none when %s", (_, services) => {
		expect(ownersOf(services)).toEqual({});
	});

	test("is none for a volume that stays a volume", () => {
		expect(ownersOf(web("    user: '101'\n"), null)).toEqual({});
	});
});

describe("an empty setting the template left empty", () => {
	const app = convert(
		"# port: 80\nservices:\n  web:\n    image: nginx\n    environment:\n      - 'NOTE=${NOTE:-}'\n      - 'NAME=${NAME:-x}'\n",
	);

	test("is refused until the owner confirms it", () => {
		expect(() => render(app, { values: {} })).toThrow(/Note is empty/);
		expect(() =>
			render(app, { values: {}, confirmedEmpty: ["OTHER"] }),
		).toThrow(/Note is empty/);
	});

	test("is accepted when confirmed, and writes no value for it", () => {
		const out = render(app, { values: {}, confirmedEmpty: ["NOTE"] });
		expect(out.env.map((e) => e.key)).not.toContain("NOTE");
	});

	test("is accepted with a value, whether confirmed or not", () => {
		expect(envOf(render(app, { values: { NOTE: "hi" } })).NOTE).toEqual([
			"plain",
			"hi",
		]);
		expect(
			envOf(render(app, { values: { NOTE: "hi" }, confirmedEmpty: ["NOTE"] }))
				.NOTE,
		).toEqual(["plain", "hi"]);
	});

	test("a confirmed name that is no field is ignored", () => {
		expect(() =>
			render(app, { values: { NOTE: "x" }, confirmedEmpty: ["NOPE"] }),
		).not.toThrow();
	});

	test("a required field is not met by confirming it", () => {
		const required = convert(
			"# port: 80\nservices:\n  web:\n    image: nginx\n    environment:\n      - 'T=${T:-changeme}'\n",
		);
		expect(() =>
			render(required, { values: {}, confirmedEmpty: ["T"] }),
		).toThrow(/T is needed/);
	});
});
