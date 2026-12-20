// Throwaway helper for the real-host tests. It is not shipped and not a CLI command: neo never hands out its private key.
// Run it inside the dev target as the neo user (only neo may read secret.key and the database); it prints the default
// SSH key, decrypted, to stdout. The test redirects that into a 0600 file and deletes the file afterwards.
import { createRequire } from "node:module";

const app = "/opt/neo/current/app";
const Database = createRequire(`${app}/package.json`)("better-sqlite3");
const { loadKeyFile } = await import(`${app}/dist/secrets/keyfile.js`);
const { decrypt } = await import(`${app}/dist/secrets/cipher.js`);

const db = new Database("/var/lib/neo/neo.db", { readonly: true });
const row = db
	.prepare("select name, private_key_enc from ssh_key where is_default = 1")
	.get();
if (!row) throw new Error("no default ssh key");
process.stdout.write(
	decrypt(
		loadKeyFile("/var/lib/neo/secret.key"),
		row.private_key_enc,
		row.name,
	),
);
