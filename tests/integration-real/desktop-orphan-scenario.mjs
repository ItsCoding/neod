// Run as the neo user inside the dev target, from /opt/neo/current/app (so better-sqlite3 resolves), while neo is STOPPED:
//   node desktop-orphan-scenario.mjs put <label> <appId> <host> <port>
//   node desktop-orphan-scenario.mjs unlink <appId>
//   node desktop-orphan-scenario.mjs routes
// `put` writes a gateway_route of owner kind `app` (open to everyone) that no desktop_app row owns: what a crash between the
// route and the row leaves behind. `routes` prints "<label> <owner_kind>" for every route.
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";

const [command, label, appId, host, port] = process.argv.slice(2);
const db = new Database("/var/lib/neo/neo.db");
db.pragma("busy_timeout = 5000");

if (command === "put") {
	const id = randomBytes(9).toString("hex").slice(0, 12);
	const now = Date.now();
	db.prepare(
		"insert into gateway_route (id, label, owner_kind, owner_ref, listener, upstream, access, auth, created_at, updated_at) values (?, ?, 'app', ?, 'internal', ?, ?, 'none', ?, ?)",
	).run(
		id,
		label,
		appId,
		JSON.stringify({
			host,
			port: Number(port),
			scheme: "http",
			tlsInsecure: false,
		}),
		JSON.stringify({ kind: "any" }),
		now,
		now,
	);
	console.log(`put ${label}`);
} else if (command === "unlink") {
	// `label` is the app id here: the row forgets its route (a crash between adding a route to an app and writing the row)
	db.prepare("update desktop_app set route_id = null where id = ?").run(label);
	console.log(`unlinked ${label}`);
} else if (command === "routes") {
	for (const row of db
		.prepare("select label, owner_kind from gateway_route")
		.all())
		console.log(`${row.label} ${row.owner_kind}`);
} else {
	console.error("usage: put|routes");
	process.exit(2);
}
