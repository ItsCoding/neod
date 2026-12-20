import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { openDb } from "./db.ts";

const port = Number(process.env.PORT ?? 3000);
const db = openDb(process.env.DB_PATH ?? "/data/app.db");

const server = serve({
	fetch: createApp(db, process.env.WEB_ROOT ?? "./dist/web").fetch,
	port,
	hostname: "0.0.0.0",
});
console.log(`listening on 0.0.0.0:${port}`);

for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.on(signal, () => {
		server.close();
		db.close();
		process.exit(0);
	});
