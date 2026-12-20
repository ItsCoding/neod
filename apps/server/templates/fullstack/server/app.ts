import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";

/**
 * The HTTP app. It takes the database so a test can pass an in-memory one, and the folder of the built frontend
 * (dist/web): when that exists it is served, with index.html for every other path.
 */
export function createApp(db: DatabaseSync, webRoot?: string): Hono {
	const app = new Hono();

	app.get("/health", (c) => c.text("ok"));

	// One example route: counts the calls in the database.
	app.get("/api/hello", (c) => {
		db.prepare("INSERT INTO visits (at) VALUES (?)").run(
			new Date().toISOString(),
		);
		const row = db.prepare("SELECT COUNT(*) AS n FROM visits").get() as {
			n: number;
		};
		return c.json({ message: "Hello from your API", visits: row.n });
	});

	if (webRoot && existsSync(webRoot)) {
		app.use("*", serveStatic({ root: webRoot }));
		app.get("*", serveStatic({ root: webRoot, path: "index.html" }));
	}

	return app;
}
