import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import type { RegistryAuth } from "../ports.js";

const REGISTRY_HOST =
	/^(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])(?:\.(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]))*(?::[0-9]{1,5})?$/;

/**
 * Runs `fn` with a Docker config directory that holds the given registry logins (D4): a private folder (0700) of this
 * one call, with a `config.json` (0600) that has one `auths` entry per registry, removed again afterwards, whatever
 * `fn` does. With no logins `fn` gets `undefined` and nothing is written. Credentials are never in argv or in
 * `/var/lib/neo/docker`.
 */
export async function withAuthConfig<T>(
	tmpDir: string | undefined,
	auths: RegistryAuth[],
	fn: (configDir: string | undefined) => Promise<T>,
): Promise<T> {
	if (auths.length === 0) return fn(undefined);
	for (const { host, username, password } of auths) {
		if (!REGISTRY_HOST.test(host))
			throw new NeoError("INVALID", "not a valid registry host");
		if (/[\0\n\r]/.test(username) || /[\0\n\r]/.test(password))
			throw new NeoError("INVALID", "the credentials are not valid");
	}
	const configDir = await mkdtemp(join(tmpDir ?? tmpdir(), "neo-docker-"));
	try {
		await chmod(configDir, 0o700);
		const entries: Record<string, { auth: string }> = {};
		for (const { host, username, password } of auths) {
			const key =
				host === "docker.io" || host === "index.docker.io"
					? "https://index.docker.io/v1/"
					: host;
			entries[key] = {
				auth: Buffer.from(`${username}:${password}`).toString("base64"),
			};
		}
		await writeFile(
			join(configDir, "config.json"),
			JSON.stringify({ auths: entries }),
			{ mode: 0o600 },
		);
		return await fn(configDir);
	} finally {
		await rm(configDir, { recursive: true, force: true });
	}
}
