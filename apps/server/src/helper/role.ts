import { readFile } from "node:fs/promises";
import type { OpsRole } from "@neo/shared";

/**
 * What this host is: a second box when the installer wrote `NEO_ROLE=worker` into neo.env, which only root can change; else the
 * server of the panel (it has no such line). Read fresh at every call, and never the caller's word.
 */
export async function roleOf(envFile: string): Promise<OpsRole> {
	const text = await readFile(envFile, "utf8").catch(() => "");
	return text
		.slice(0, 64 * 1024)
		.split("\n")
		.some((line) => line.trim() === "NEO_ROLE=worker")
		? "worker"
		: "panel";
}
