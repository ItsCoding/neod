import { expect, test } from "vitest";
import { convertUmbrel } from "./umbrel.js";

const input = {
	id: "notes",
	config: "name: Notes\ncategory: files",
	compose: `
services:
  app_proxy:
    environment: {APP_HOST: notes_web_1, APP_PORT: 3000}
  web:
    image: acme/notes
    environment: {TOKEN: "$APP_SEED", PASS: "$APP_PASSWORD"}
    ports: ['9000:3000','4000:4000']
    volumes: ["$APP_DATA_DIR/data:/db"]
`,
};
test("remove proxy and retain secondary port and generated secrets", () => {
	const app = convertUmbrel(input);
	if ("skip" in app) throw Error(app.skip);
	expect(app).toMatchObject({
		web: { service: "web", port: 3000 },
		level: "basic",
		fields: [{ type: "generated" }, { type: "generated" }],
	});
	expect(app.compose).not.toContain("app_proxy");
	expect(app.compose).not.toContain("9000");
	expect(app.compose).toContain("4000:4000");
});
test("scripts or other apps require manual setup", () => {
	for (const patch of [{ scripts: true }, { config: "dependencies: [ledger]" }])
		expect(convertUmbrel({ ...input, ...patch })).toMatchObject({
			level: "manual",
		});
});
test("shared downloads become an owner choice", () => {
	expect(
		convertUmbrel({
			...input,
			compose: input.compose.replace(
				"$APP_DATA_DIR/data",
				"$UMBREL_ROOT/data/storage/downloads",
			),
		}),
	).toMatchObject({ level: "basic", folders: [{ kind: "user" }] });
});

test("a password the template writes as text is generated, not installed as written", () => {
	const app = convertUmbrel({
		...input,
		compose: input.compose.replace(
			'environment: {TOKEN: "$APP_SEED", PASS: "$APP_PASSWORD"}',
			'environment: {POSTGRES_PASSWORD: freedom, TOKEN: "$APP_SEED"}',
		),
	});
	if ("skip" in app) throw Error(app.skip);
	expect(app.compose).not.toContain("freedom");
	expect(app.compose).toContain("${POSTGRES_PASSWORD}");
	expect(app.fields.find((f) => f.key === "POSTGRES_PASSWORD")).toMatchObject({
		type: "generated",
	});
});

test("a password written as text in a second place makes the app manual", () => {
	const app = convertUmbrel({
		...input,
		compose: input.compose.replace(
			'environment: {TOKEN: "$APP_SEED", PASS: "$APP_PASSWORD"}',
			'environment: {POSTGRES_PASSWORD: freedom, DB_URL: "postgres://u:freedom@db"}',
		),
	});
	expect(app).toMatchObject({ level: "manual" });
});
