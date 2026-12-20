// Run as the neo user inside the dev target, from /opt/neo/current/app (so better-sqlite3 resolves):
//   node public-hostname-scenario.mjs put <stack-id> <hostname> <service> <port>
//   node public-hostname-scenario.mjs remove <hostname>
// Writes the public_hostname table of the running neo directly: the router that owns it is card 3.11. 3.8 only reads the
// rows (they decide what Caddy's tunnel server serves), and neo reads them again when it starts.
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";

const [command, a, b, service, port] = process.argv.slice(2);
const db = new Database("/var/lib/neo/neo.db");
db.pragma("busy_timeout = 5000");

if (command === "put") {
	db.prepare("delete from public_hostname where hostname = ?").run(b);
	db.prepare(
		"insert into public_hostname (id, stack_id, kind, hostname, zone, service, port, access, enabled, dns_state, created_at) values (?, ?, 'stack', ?, 'pub.example.test', ?, ?, ?, 1, 'ok', ?)",
	).run(
		randomBytes(9).toString("hex").slice(0, 12),
		a,
		b,
		service,
		Number(port),
		JSON.stringify({ mode: "public" }),
		Date.now(),
	);
	console.log(`put ${b}`);
} else if (command === "remove") {
	db.prepare("delete from public_hostname where hostname = ?").run(a);
	console.log(`removed ${a}`);
} else {
	console.error("usage: put|remove");
	process.exit(2);
}
