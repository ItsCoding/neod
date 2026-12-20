import {
	chmod,
	mkdtemp,
	open,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDefaultKey, type VaultEnv } from "./keys.js";
import {
	assertSafeHost,
	recordNewHostKeys,
	seedKnownHosts,
} from "./knownhosts.js";

export { isHostKeyChanged } from "./knownhosts.js";

export interface SshIdentityTarget {
	host: string;
	port: number;
	user: string;
}

export interface OpenedSshIdentity {
	/** The default vault key, mode 0600. */
	keyFile: string;
	/** A known_hosts file seeded from the vault, mode 0600. */
	knownHostsFile: string;
	/** Records new host keys, then shreds and removes the files. Safe to call after a failure. */
	dispose(): Promise<void>;
}

/**
 * Lends the vault's default key and known hosts to one `ssh` invocation. Owned by the vault (V1).
 *
 * `open` writes the default vault key and a seeded known_hosts into a private 0700 directory (under
 * `RUNTIME_DIRECTORY` or a private temp dir) with files 0600. `dispose` reads back the known_hosts file,
 * records NEW host keys in the vault (trust on first use), shreds and removes the files.
 * The real terminal driver uses it per `ssh` invocation with
 * `-o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=<file> -o BatchMode=yes`.
 *
 * A host whose key differs from a stored one is refused by ssh itself (the file is seeded with the stored keys):
 * the caller recognises it with `isHostKeyChanged(stderr)`.
 */
export interface SshIdentity {
	open(target: SshIdentityTarget): Promise<OpenedSshIdentity>;
}

export interface SshIdentityDeps extends VaultEnv {
	/** Where the private directory is made. Default: the first entry of `RUNTIME_DIRECTORY`, else the temp dir. */
	baseDir?: string;
}

const ACTOR = { actor: "terminal" };

/** Overwrites the files with zeros, unlinks them and removes the directory. Best effort on the overwrite. */
async function shred(dir: string, files: string[]): Promise<void> {
	for (const file of files) {
		try {
			const { size } = await stat(file);
			const handle = await open(file, "r+");
			try {
				await handle.write(Buffer.alloc(size));
				await handle.sync();
			} finally {
				await handle.close();
			}
		} catch {
			// Missing or unwritable: the removal below is what counts.
		}
	}
	await rm(dir, { recursive: true, force: true });
}

async function readIfExists(file: string): Promise<string> {
	try {
		return await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}

export function createSshIdentity(deps: SshIdentityDeps): SshIdentity {
	return {
		async open(target) {
			assertSafeHost(target.host, target.port);
			const seeded = seedKnownHosts(deps.db, target.host, target.port);
			// Opens (and audits) the key before any file exists, so a missing key leaves nothing behind.
			const key = openDefaultKey(deps, ACTOR);
			const base =
				deps.baseDir ??
				process.env.RUNTIME_DIRECTORY?.split(":")[0] ??
				tmpdir();
			// mkdtemp creates the directory 0700.
			const dir = await mkdtemp(join(base, "neo-ssh-"));
			const keyFile = join(dir, "id");
			const knownHostsFile = join(dir, "known_hosts");
			try {
				await chmod(dir, 0o700);
				// Exclusive create with the final mode: never readable by others, not even for a moment.
				await writeFile(keyFile, key.privateKey, { flag: "wx", mode: 0o600 });
				await writeFile(knownHostsFile, seeded, { flag: "wx", mode: 0o600 });
			} catch (error) {
				await shred(dir, [keyFile, knownHostsFile]);
				throw error;
			}

			let disposed: Promise<void> | undefined;
			return {
				keyFile,
				knownHostsFile,
				dispose() {
					disposed ??= (async () => {
						try {
							recordNewHostKeys(
								deps.db,
								deps.now(),
								target.host,
								target.port,
								await readIfExists(knownHostsFile),
							);
						} finally {
							await shred(dir, [keyFile, knownHostsFile]);
						}
					})();
					return disposed;
				},
			};
		},
	};
}
