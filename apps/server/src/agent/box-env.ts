import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

// What the agent reads of its box before it knows what a session is for: nothing but node is imported here.

/** A value of neo.env (root's file, readable by the group of neo; the installer wrote it). */
export async function neoEnv(key: string): Promise<string | null> {
	try {
		const text = (await readFile("/etc/neo/neo.env", "utf8")).slice(0, 65536);
		const line = text.split("\n").find((l) => l.startsWith(`${key}=`));
		return line ? line.slice(key.length + 1).trim() : null;
	} catch {
		return null;
	}
}

/** Whether a Docker runs on this box right now. */
export const dockerSocket = (): boolean => existsSync("/run/docker.sock");

/** Whether this box has Docker: the owner did not leave it out (NEO_DOCKER=0) and one runs here. */
export async function dockerThere(): Promise<boolean> {
	return (await neoEnv("NEO_DOCKER")) !== "0" && dockerSocket();
}

/** What box 1 may see of a machine id: a hash that is the same for the same machine, never the id itself. */
export function hashMachineId(machineId: string): string {
	return createHash("sha256")
		.update(`neo-box-agent:${machineId.trim()}`)
		.digest("hex")
		.slice(0, 32);
}

/** Older than any pull runs (`docker.image.pull` gives up after 6 hours). */
const LOGIN_LEFT_MS = 6 * 3_600_000;

/**
 * The folder with a registry login is removed by the pull itself (packages/host/src/docker/auth-config.ts), except when its
 * process is killed: what is left in the runtime folder goes with the next control session.
 */
export async function removeLeftLogins(runtimeDir: string): Promise<void> {
	for (const name of await readdir(runtimeDir).catch(() => [])) {
		if (!name.startsWith("neo-docker-")) continue;
		const path = join(runtimeDir, name);
		const info = await lstat(path).catch(() => null);
		if (info && Date.now() - info.mtimeMs > LOGIN_LEFT_MS)
			await rm(path, { recursive: true, force: true }).catch(() => {});
	}
}
