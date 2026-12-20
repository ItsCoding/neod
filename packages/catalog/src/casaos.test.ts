import { describe, expect, test } from "vitest";
import { convertCasaOS } from "./casaos.js";

const compose = `
services:
  notes:
    image: acme/notes
    ports: ['9000:80','22:22']
    volumes: ['/DATA/AppData/$AppID:/db','/DATA/Docs:/docs']
    environment: {UID: "$PUID", GID: "$PGID", ZONE: "$TZ"}
    x-casaos:
      volumes: [{container: /docs,description: {en_US: Documents}}]
x-casaos:
  main: notes
  title: {en_US: Notes}
  port_map: 9000
  tips: {before_install: {en_US: Read first}}
`;
test("maps storage, port, identity and notes", () => {
	const app = convertCasaOS({ id: "Notes", config: "", compose });
	if ("skip" in app) throw Error(app.skip);
	expect(app).toMatchObject({
		name: "Notes",
		level: "guided",
		notes: ["Read first"],
		web: { service: "notes", port: 80 },
	});
	expect(app.folders).toMatchObject([
		{ kind: "app" },
		{ kind: "user", label: "Documents" },
	]);
	expect(app.compose).not.toContain("9000");
	expect(app.compose).toContain("22:22");
	expect(app.fields.map((f) => f.default)).toEqual(["1000", "1000", "UTC"]);
});
test("dotted directory id has a valid source key", () => {
	expect(
		convertCasaOS({ id: "notes.demo", config: "", compose }),
	).toMatchObject({ key: "casaos.notes-demo" });
});

test("keeps repository identity when another catalog uses the CasaOS format", () => {
	expect(
		convertCasaOS(
			{ id: "Firefox", config: "", compose },
			undefined,
			"linuxserver",
		),
	).toMatchObject({
		key: "linuxserver.firefox",
		source: "linuxserver",
		appId: "firefox",
	});
});

const desktop = (image: string, port = 3000) => `
services:
  app:
    image: ${image}
    shm_size: 1gb
    security_opt: [seccomp:unconfined]
    devices: ['/dev/dri:/dev/dri']
    ports: [{target: ${port}, published: ${port}, protocol: tcp}]
    volumes: ['/DATA/AppData/$AppID/config:/config']
x-casaos:
  main: app
  title: {en_US: Firefox}
  port_map: '${port}'
`;
const NO_LOGIN =
	"This desktop has no login of its own. Anyone who can reach its address gets the whole desktop, so keep the neod login in front of it.";

test("a LinuxServer desktop is converted and warns that it has no login", () => {
	for (const image of [
		"lscr.io/linuxserver/firefox:latest",
		"ghcr.io/linuxserver/gimp:1.0",
		"linuxserver/steam:latest",
	]) {
		const app = convertCasaOS(
			{ id: "Firefox", config: "", compose: desktop(image) },
			undefined,
			"linuxserver",
		);
		if ("skip" in app) throw Error(app.skip);
		expect(app.level).not.toBe("manual");
		expect(app.web).toEqual({ service: "app", port: 3000 });
		expect(app.notes).toEqual([NO_LOGIN]);
		expect(app.desktop).toBe(true);
	}
});

test("the no-login note follows the first note and the CasaOS format, not the source name", () => {
	const app = convertCasaOS({
		id: "Firefox",
		config: "",
		compose: desktop("lscr.io/linuxserver/firefox").replace(
			"x-casaos:\n  main",
			"x-casaos:\n  tips: {before_install: {en_US: Read first}}\n  main",
		),
	});
	if ("skip" in app) throw Error(app.skip);
	expect(app.notes).toEqual(["Read first", NO_LOGIN]);
});

test("the note is for LinuxServer desktops on port 3000 or 3001 only", () => {
	const notesOf = (image: string, port: number) => {
		const app = convertCasaOS({
			id: "App",
			config: "",
			compose: desktop(image, port),
		});
		if ("skip" in app) throw Error(app.skip);
		return app.notes ?? [];
	};
	expect(notesOf("linuxserver/firefox", 3001)).toEqual([NO_LOGIN]);
	expect(notesOf("linuxserver/firefox", 8080)).toEqual([]);
	expect(notesOf("acme/firefox", 3000)).toEqual([]);
	// any registry: the repository part says LinuxServer, and the wrong guess only costs a tick
	expect(notesOf("evil.example/linuxserver/firefox", 3000)).toEqual([NO_LOGIN]);
	expect(notesOf("lscr.io/notlinuxserver/firefox", 3000)).toEqual([]);
});

test("only a LinuxServer desktop is marked as one", () => {
	const marked = (image: string, port: number) => {
		const app = convertCasaOS({
			id: "App",
			config: "",
			compose: desktop(image, port),
		});
		if ("skip" in app) throw Error(app.skip);
		return app.desktop;
	};
	expect(marked("lscr.io/linuxserver/firefox", 3001)).toBe(true);
	expect(marked("linuxserver/firefox", 8080)).toBeUndefined();
	expect(marked("acme/firefox", 3000)).toBeUndefined();
});

const twoPorts = (image = "lscr.io/linuxserver/firefox") => `
services:
  app:
    image: ${image}
    ports: ['3000:3000', '3001:3001', '4713:4713']
    volumes: ['/DATA/AppData/$AppID/config:/config']
x-casaos:
  main: app
  title: {en_US: Firefox}
  port_map: '3000'
`;

test("a desktop that publishes 3000 and 3001 keeps neither open on the host", () => {
	const app = convertCasaOS(
		{ id: "Firefox", config: "", compose: twoPorts() },
		undefined,
		"linuxserver",
	);
	if ("skip" in app) throw Error(app.skip);
	expect(app.desktop).toBe(true);
	expect(app.web).toEqual({ service: "app", port: 3000 });
	expect(app.compose).not.toContain("3000");
	expect(app.compose).not.toContain("3001");
	// other published ports are still the owner's to confirm, as in any stack
	expect(app.compose).toContain("4713:4713");
});

test("an app that is no desktop keeps its second published port", () => {
	const app = convertCasaOS({
		id: "Notes",
		config: "",
		compose: twoPorts("acme/notes"),
	});
	if ("skip" in app) throw Error(app.skip);
	expect(app.desktop).toBeUndefined();
	expect(app.compose).toContain("3001:3001");
});

const withPasswords = `
services:
  db:
    image: mariadb
    environment:
      MYSQL_ROOT_PASSWORD: casaos
      MYSQL_USER: casaos
  app:
    image: acme/notes
    ports: ['9000:80']
    environment:
      - PASSWORD=casaos
      - DB_PASSWORD=casaos
      - TZ=$TZ
x-casaos:
  main: app
  title: {en_US: Notes}
  port_map: '9000'
`;

test("a default password of the template is generated, in CasaOS and LinuxServer alike", () => {
	for (const source of ["casaos", "linuxserver"] as const) {
		const app = convertCasaOS(
			{ id: "Notes", config: "", compose: withPasswords },
			undefined,
			source,
		);
		if ("skip" in app) throw Error(app.skip);
		expect(app.level).not.toBe("manual");
		// the text is gone from the compose, except as the user name it also is
		expect(app.compose).not.toMatch(/PASSWORD[:=] ?casaos/);
		const generated = app.fields.filter((f) => f.type === "generated");
		// equal texts are one field
		expect(generated.map((f) => f.key)).toEqual(["MYSQL_ROOT_PASSWORD"]);
		expect(app.compose).toContain("${MYSQL_ROOT_PASSWORD}");
		expect(app.compose).toContain("MYSQL_USER: casaos");
	}
});

test("a default password also written in a connection URL makes the app manual", () => {
	const app = convertCasaOS({
		id: "Notes",
		config: "",
		compose: withPasswords.replace(
			"- TZ=$TZ",
			"- DB_URL=mysql://root:casaos@db/notes",
		),
	});
	expect(app).toMatchObject({
		level: "manual",
		manualReason: expect.stringContaining("more than one place"),
	});
});

describe("settings with a secret-like name", () => {
	const app = (env: string) => {
		const result = convertCasaOS(
			{
				id: "Code",
				config: "",
				compose: `
services:
  app:
    image: lscr.io/linuxserver/code-server
    ports: ['8443:80']
    environment:
${env}
x-casaos:
  main: app
  title: {en_US: Code}
  port_map: '8443'
`,
			},
			undefined,
			"linuxserver",
		);
		if ("skip" in result) throw Error(result.skip);
		return result;
	};
	const field = (a: ReturnType<typeof app>, key: string) =>
		a.fields.find((f) => f.key === key);

	test("empty values stay settings the owner fills in or leaves empty, one each", () => {
		const a = app(`      PASSWORD: ""
      HASHED_PASSWORD: ""
      SUDO_PASSWORD: ""
      SPOTIFY_SECRET: ""
      NB_SETUP_KEY: ""
      PASSWORD_ACCESS: ""`);
		expect(a.level).not.toBe("manual");
		expect(a.fields.some((f) => f.type === "generated")).toBe(false);
		for (const key of [
			"PASSWORD",
			"HASHED_PASSWORD",
			"SUDO_PASSWORD",
			"SPOTIFY_SECRET",
			"NB_SETUP_KEY",
			"PASSWORD_ACCESS",
		])
			expect(field(a, key)).toMatchObject({ emptyNeedsConfirm: true });
		expect(a.compose).toContain("HASHED_PASSWORD: ${HASHED_PASSWORD:-}");
	});

	test("one default written as ${NAME:-pw} and as text is one generated secret, never two", () => {
		const a = app(`      DB_PASS: \${DB_PASS:-hunter22}
      DB_PASSWORD: hunter22`);
		expect(a.level).not.toBe("manual");
		expect(a.fields.filter((f) => f.type === "generated")).toHaveLength(1);
		expect(a.compose).not.toContain("hunter22");
		expect(a.compose).toContain("DB_PASSWORD: ${DB_PASS}");
	});

	test("one default under two names is a password in more than one place", () => {
		const a = app(`      A_PASS: \${A_PASS:-hunter22}
      B_PASS: \${B_PASS:-hunter22}`);
		expect(a).toMatchObject({
			level: "manual",
			manualReason: expect.stringContaining("more than one place"),
		});
	});

	test("very short equal texts under two names are manual: neither merging nor splitting them is safe", () => {
		const a = app(`      DB_PASSWORD: pw1
      ADMIN_PASSWORD: pw1`);
		expect(a).toMatchObject({
			level: "manual",
			manualReason: expect.stringContaining("more than one place"),
		});
	});

	test("a password hash cannot be made, so a template with one written out is manual", () => {
		const a = app("      SUDO_PASSWORD_HASH: sha256hashvalue");
		expect(a).toMatchObject({
			level: "manual",
			manualReason: expect.stringContaining("password hash"),
		});
	});

	test("public site keys, Turnstile's test keys and user_provided markers are kept, provider placeholders are asked", () => {
		const a = app(`      CF_TURNSTILE_SITE_KEY: 1x00000000000000000000AA
      OPENAI_API_KEY: user_provided
      NB_SETUP_KEY: "<your key>"
      TURNSTILE_SECRET_KEY: real-turnstile-secret-9`);
		expect(a.compose).toContain(
			"CF_TURNSTILE_SITE_KEY: 1x00000000000000000000AA",
		);
		expect(a.compose).toContain("OPENAI_API_KEY: user_provided");
		expect(field(a, "NB_SETUP_KEY")).toMatchObject({
			type: "secret",
			required: true,
		});
		expect(field(a, "TURNSTILE_SECRET_KEY")).toMatchObject({
			type: "secret",
			required: true,
		});
		expect(a.fields.some((f) => f.type === "generated")).toBe(false);
	});
});
