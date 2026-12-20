import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createApp } from "./app.ts";
import { openDb } from "./db.ts";

test("the built frontend is served, with index.html for other paths", async () => {
	const root = mkdtempSync(join(tmpdir(), "web-"));
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "index.html"), "<html>app</html>");
	const app = createApp(openDb(":memory:"), root);
	expect(await (await app.request("/")).text()).toContain("app");
	expect(await (await app.request("/somewhere")).text()).toContain("app");
});

test("GET /health answers 200", async () => {
	const res = await createApp(openDb(":memory:")).request("/health");
	expect(res.status).toBe(200);
});

test("GET /api/hello counts the calls in the database", async () => {
	const app = createApp(openDb(":memory:"));
	await app.request("/api/hello");
	const res = await app.request("/api/hello");
	expect(await res.json()).toEqual({
		message: "Hello from your API",
		visits: 2,
	});
});
