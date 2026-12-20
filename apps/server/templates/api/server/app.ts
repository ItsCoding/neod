import { Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";

/** The HTTP app. It takes the database so a test can pass an in-memory one. */
export function createApp(db: DatabaseSync): Hono {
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

	return app;
}
