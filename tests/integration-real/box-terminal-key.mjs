// Throwaway helper for box-terminal.test.ts. It is not shipped and not a CLI command: neo never hands out a private key. Run it inside
// the dev target as the neo user (only neo may read secret.key and the database); it prints the secret of the given name, decrypted,
// to stdout. The test redirects that into a 0600 file in the container and deletes the file afterwards.
// Argument: the name of the secret (`box/<id>/terminal` or `box/<id>/ssh`).
import { createRequire } from "node:module";

const app = "/opt/neo/current/app";
const Database = createRequire(`${app}/package.json`)("better-sqlite3");
const { loadKeyFile } = await import(`${app}/dist/secrets/keyfile.js`);
const { decrypt } = await import(`${app}/dist/secrets/cipher.js`);

const name = process.argv[2] ?? "";
if (!/^box\/box-[0-9a-f]{8}\/(terminal|ssh)$/.test(name))
	throw new Error("not the name of a box key");
const db = new Database("/var/lib/neo/neo.db", { readonly: true });
const row = db
	.prepare("select blob from sealed_secret where name = ?")
	.get(name);
if (!row) throw new Error("no such secret");
process.stdout.write(
	decrypt(loadKeyFile("/var/lib/neo/secret.key"), row.blob, name),
);
