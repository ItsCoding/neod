import { expect, test } from "vitest";
import { createApp } from "./app.ts";
import { openDb } from "./db.ts";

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
