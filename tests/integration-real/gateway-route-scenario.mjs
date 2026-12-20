// Run as the neo user inside the dev target, from /opt/neo/current/app (so better-sqlite3 resolves):
//   node gateway-route-scenario.mjs put <label> <host> <port> [https|http] [any|lan|tailnet]
//   node gateway-route-scenario.mjs remove <label>
// Writes the gateway_route table of the running neo directly: the routes of machines (2b.5) and stacks (phase 3) have no
// router yet, and the gateway reads the table whenever it applies. `network.gateway.applyNow` then loads it.
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";

const [command, label, host, port, scheme = "http", access = "any"] =
	process.argv.slice(2);
const db = new Database("/var/lib/neo/neo.db");
db.pragma("busy_timeout = 5000");

if (command === "put") {
	const id = randomBytes(9).toString("hex").slice(0, 12);
	const now = Date.now();
	db.prepare("delete from gateway_route where label = ?").run(label);
	db.prepare(
		"insert into gateway_route (id, label, owner_kind, owner_ref, listener, upstream, access, created_at, updated_at) values (?, ?, 'stack', ?, 'internal', ?, ?, ?, ?)",
	).run(
		id,
		label,
		label,
		JSON.stringify({ host, port: Number(port), scheme, tlsInsecure: false }),
		JSON.stringify({ kind: access }),
		now,
		now,
	);
	console.log(`put ${label}`);
} else if (command === "remove") {
	db.prepare("delete from gateway_route where label = ?").run(label);
	console.log(`removed ${label}`);
} else {
	console.error("usage: put|remove");
	process.exit(2);
}
