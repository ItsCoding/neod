import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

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

/** Whether this box has Docker: the owner did not leave it out (NEO_DOCKER=0) and one runs here. */
export async function dockerThere(): Promise<boolean> {
	return (await neoEnv("NEO_DOCKER")) !== "0" && existsSync("/run/docker.sock");
}

/** What box 1 may see of a machine id: a hash that is the same for the same machine, never the id itself. */
export function hashMachineId(machineId: string): string {
	return createHash("sha256")
		.update(`neo-box-agent:${machineId.trim()}`)
		.digest("hex")
		.slice(0, 32);
}
