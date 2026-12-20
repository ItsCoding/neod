import { expect, test } from "vitest";
import { renderApp } from "./render.js";
import { convertRuntipi } from "./runtipi.js";

const config = JSON.stringify({
	name: "Notes",
	form_fields: [
		{ env_variable: "TOKEN", type: "random", min: 32 },
		{ env_variable: "COUNT", type: "number", label: "Count", default: 2 },
	],
});
const compose = JSON.stringify({
	schemaVersion: 2,
	services: [
		{
			name: "notes",
			isMain: true,
			internalPort: 80,
			image: "acme/notes",
			environment: [
				{ key: "KEY", value: "${TOKEN}" },
				{ key: "COUNT", value: "${COUNT}" },
			],
			volumes: [{ hostPath: "${APP_DATA_DIR}/data", containerPath: "/db" }],
			addPorts: [
				{ hostPort: 8080, containerPort: 80 },
				{ hostPort: 22, containerPort: 22 },
			],
		},
	],
});
const input = { id: "notes", config, compose };
test("guided settings, project seed and web port", () => {
	const app = convertRuntipi({
		...input,
		seeds: [{ path: "data/file", base64: "YQ==" }],
	});
	if ("skip" in app) throw Error(app.skip);
	expect(app.level).toBe("guided");
	expect(app.compose).not.toContain("8080");
	expect(app.compose).toContain("./data");
	expect(app.compose).toContain("22:22");
	const render = (COUNT: string) =>
		renderApp(
			app,
			{
				values: { COUNT },
				folders: [],
				address: { primaryHost: "notes", primaryUrl: "http://notes" },
			},
			(n) => new Uint8Array(n),
		);
	expect(render("2").env).toContainEqual({
		key: "COUNT",
		value: "2",
		kind: "plain",
	});
	expect(render("2").env.find((e) => e.key === "TOKEN")?.kind).toBe("secret");
	expect(() => render("two")).toThrow();
});
test("manual gates and invalid inputs", () => {
	for (const patch of [
		{ yamlOnly: true, compose: "services: {notes: {image: notes}}" },
		{ seeds: [{ path: "data/start.sh", base64: "IyEvYmluL3No" }] },
		{ compose: compose.replace("/data", "/../other/data") },
	]) {
		const app = convertRuntipi({ ...input, ...patch });
		expect(app).toMatchObject({ level: "manual" });
		expect(app).not.toHaveProperty("extraFiles");
	}
	for (const patch of [
		{ config: "[".repeat(4000000) },
		{ seeds: [{ path: "data/../evil", base64: "" }] },
		{ config: "[".repeat(5000) + "]".repeat(5000) },
	])
		expect(convertRuntipi({ ...input, ...patch })).toHaveProperty("skip");
});
test("the server rechecks form ranges and option allowlists without running source regexes", () => {
	const app = convertRuntipi({
		...input,
		config: JSON.stringify({
			name: "Notes",
			form_fields: [
				{ env_variable: "COUNT", type: "number", min: 1, max: 4 },
				{
					env_variable: "TOKEN",
					type: "text",
					options: [{ label: "Owner", value: "owner" }],
					regex: "([a]+)+$",
				},
			],
		}),
	});
	if ("skip" in app) throw Error(app.skip);
	const check = (COUNT: string, TOKEN: string) =>
		renderApp(
			app,
			{
				values: { COUNT, TOKEN },
				folders: [],
				address: { primaryHost: "notes", primaryUrl: "http://notes" },
			},
			(n) => new Uint8Array(n),
		);
	expect(() => check("2", "owner")).not.toThrow();
	expect(() => check("5", "owner")).toThrow();
	expect(() => check("3", "other")).toThrow();
});

test("keeps repository identity when another catalog uses the Runtipi format", () => {
	expect(convertRuntipi(input, undefined, "geiserx")).toMatchObject({
		key: "geiserx.notes",
		source: "geiserx",
		appId: "notes",
	});
});

test("renders Runtipi address variables for every repository using the format", () => {
	const app = convertRuntipi(
		{
			...input,
			compose: compose.replace(
				'{"key":"KEY","value":"${TOKEN}"}',
				'{"key":"APP_HOST","value":"${APP_HOST}"}',
			),
		},
		undefined,
		"geiserx",
	);
	if ("skip" in app) throw Error(app.skip);
	expect(
		renderApp(
			app,
			{
				values: { COUNT: "2" },
				folders: [],
				address: {
					primaryHost: "notes.example.test",
					primaryUrl: "https://notes.example.test",
				},
			},
			(n) => new Uint8Array(n),
		).env,
	).toContainEqual({
		key: "APP_HOST",
		value: "notes.example.test",
		kind: "plain",
	});
});

test("a placeholder default of a form field is dropped: the field is required", () => {
	const app = convertRuntipi({
		...input,
		config: JSON.stringify({
			name: "Notes",
			form_fields: [
				{
					env_variable: "COUNT",
					type: "text",
					label: "Count",
					default: "changeme",
				},
			],
		}),
	});
	if ("skip" in app) throw Error(app.skip);
	expect(app.fields.find((f) => f.key === "COUNT")).toMatchObject({
		required: true,
		default: null,
	});
	expect(JSON.stringify(app)).not.toContain("changeme");
});

test("a form field whose default is empty is confirmed by the owner, one that is required is not", () => {
	const app = convertRuntipi({
		...input,
		config: JSON.stringify({
			name: "Notes",
			form_fields: [
				{ env_variable: "COUNT", type: "text", label: "Count", default: "" },
				{
					env_variable: "TOKEN",
					type: "text",
					label: "Key",
					default: "",
					required: true,
				},
			],
		}),
	});
	if ("skip" in app) throw Error(app.skip);
	expect(app.fields.find((f) => f.key === "COUNT")).toMatchObject({
		required: false,
		default: null,
		emptyNeedsConfirm: true,
	});
	expect(
		app.fields.find((f) => f.key === "TOKEN")?.emptyNeedsConfirm,
	).toBeUndefined();
});

test("a password the template writes as text is generated, not installed as written", () => {
	const text = JSON.parse(compose);
	text.services[0].environment.push({
		key: "DB_PASSWORD",
		value: "runtipi",
	});
	const app = convertRuntipi({ ...input, compose: JSON.stringify(text) });
	if ("skip" in app) throw Error(app.skip);
	expect(app.compose).not.toContain("runtipi");
	expect(app.compose).toContain("${DB_PASSWORD}");
	expect(app.fields.find((f) => f.key === "DB_PASSWORD")).toMatchObject({
		type: "generated",
	});
});

test("a seed that repeats a password neo replaced makes the app manual", () => {
	const text = JSON.parse(compose);
	text.services[0].environment.push({
		key: "DB_PASSWORD",
		value: "tipisecret",
	});
	const seed = Buffer.from("database:\n  password: tipisecret\n").toString(
		"base64",
	);
	const app = convertRuntipi({
		...input,
		compose: JSON.stringify(text),
		seeds: [{ path: "data/config/app.yml", base64: seed }],
	});
	expect(app).toMatchObject({
		level: "manual",
		manualReason: "has a file that uses a secret",
	});
	// a seed without it stays
	const clean = convertRuntipi({
		...input,
		compose: JSON.stringify(text),
		seeds: [
			{
				path: "data/config/app.yml",
				base64: Buffer.from("a: 1\n").toString("base64"),
			},
		],
	});
	expect(clean).toMatchObject({ level: "guided" });
});
