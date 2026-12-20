import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { neoSelfPathsFromEnv } from "./paths.js";
import type { SwapDeps } from "./swap.js";

// The real world under the swap (`swap.ts`): the passwd file, systemctl and neo's `/healthz`. The swap's own code is tested with
// stand-ins for these three.

const SYSTEMCTL = "/usr/bin/systemctl";

/** The uid and gid of a login from the text of /etc/passwd; null when there is no such line. */
export function lookupUser(
	passwd: string,
	name: string,
): { uid: number; gid: number } | null {
	for (const line of passwd.split("\n")) {
		const f = line.split(":");
		if (f[0] !== name) continue;
		const uid = Number(f[2]);
		const gid = Number(f[3]);
		if (Number.isInteger(uid) && Number.isInteger(gid) && uid >= 0 && gid >= 0)
			return { uid, gid };
	}
	return null;
}

/** neo's own `/healthz`, on the address neo listens on (a loopback or one chosen address; a wildcard bind is reached on loopback). */
export function healthUrlOf(env: Record<string, string | undefined>): string {
	const port = /^\d{1,5}$/.test(env.NEO_PORT ?? "") ? env.NEO_PORT : "8080";
	const bind = env.NEO_BIND ?? "127.0.0.1";
	const host =
		/^\d{1,3}(\.\d{1,3}){3}$/.test(bind) && bind !== "0.0.0.0"
			? bind
			: "127.0.0.1";
	return `http://${host}:${port}/healthz`;
}

const systemctl = (args: string[]): Promise<{ code: number }> =>
	new Promise((resolve) => {
		execFile(
			SYSTEMCTL,
			["--no-pager", "--no-ask-password", ...args],
			{ timeout: 180_000, maxBuffer: 1024 * 1024 },
			(error) => {
				const code = (error as { code?: unknown } | null)?.code;
				resolve({ code: error ? (typeof code === "number" ? code : 1) : 0 });
			},
		);
	});

/** The swap's real dependencies for a host: root's env, the passwd file, systemctl and `/healthz`. */
export async function realSwapDeps(
	env: Record<string, string | undefined>,
	log: (line: string) => void,
	passwdFile = "/etc/passwd",
): Promise<SwapDeps> {
	const neo = lookupUser(await readFile(passwdFile, "utf8"), "neo");
	if (!neo) throw new Error("The user neo was not found on this host");
	const url = healthUrlOf(env);
	return {
		paths: neoSelfPathsFromEnv(env),
		neoUid: neo.uid,
		neoGid: neo.gid,
		rootUid: 0,
		systemctl,
		healthy: async () => {
			const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
			return res.ok;
		},
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		now: Date.now,
		log,
		settleMs: 8000,
		healthWaitMs: 120_000,
		healthEveryMs: 2000,
	};
}
