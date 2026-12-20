// Throwaway helper for the real-host tests, not shipped. Run it inside the dev target as the neo user.
// Gives the default SSH key's public key another comment (argument 1), as an imported key would have one.
import { createRequire } from "node:module";

const app = "/opt/neo/current/app";
const Database = createRequire(`${app}/package.json`)("better-sqlite3");

const comment = process.argv[2];
if (!comment) throw new Error("usage: retag-ssh-key.mjs <comment>");
const db = new Database("/var/lib/neo/neo.db");
const row = db
	.prepare("select id, public_key from ssh_key where is_default = 1")
	.get();
if (!row) throw new Error("no default ssh key");
const [type, key] = row.public_key.split(" ");
db.prepare("update ssh_key set public_key = ? where id = ?").run(
	`${type} ${key} ${comment}`,
	row.id,
);
db.close();
