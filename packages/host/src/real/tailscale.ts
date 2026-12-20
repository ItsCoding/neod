import {
	type AdvertiseRoutesRead,
	parseAdvertiseRoutes,
	parseTailscalePrefs,
	parseTailscaleStatus,
	plainLine,
	type TailscaleStatus,
	tailscaleUnknown,
} from "@neo/shared";
import { execFileResult } from "../exec.js";
import type {
	HostExec,
	RealTailscaleOptions,
	TailscaleDriver,
} from "../ports.js";

const DEFAULT_BIN = "/usr/bin/tailscale";
const TIMEOUT_MS = 5_000;

/**
 * What `tailscale debug prefs` (read-only, one call) says: the accept-routes flag (`RouteAll`) and the routes this host
 * advertises (`AdvertiseRoutes`). Both are null when the command fails or its answer is not readable: the accept-routes
 * flag is then not known (never "accepted"), and the advertised routes are unknown, not empty.
 */
async function readPrefs(
	exec: HostExec,
	bin: string,
): Promise<{
	acceptRoutes: boolean | null;
	advertise: AdvertiseRoutesRead | null;
}> {
	const unknown = { acceptRoutes: null, advertise: null };
	try {
		const result = await exec(bin, ["debug", "prefs"], {
			timeoutMs: TIMEOUT_MS,
		});
		if (result.code !== 0) return unknown;
		const acceptRoutes = parseTailscalePrefs(result.stdout);
		let json: unknown;
		try {
			json = JSON.parse(result.stdout);
		} catch {
			return unknown;
		}
		return { acceptRoutes, advertise: parseAdvertiseRoutes(json) };
	} catch {
		return unknown;
	}
}

/**
 * The real adapter: `tailscale status --json` through an argv (never a shell), 5 s limit; the answer is read by
 * `parseTailscaleStatus` (@neo/shared). While the daemon runs, `tailscale debug prefs` (read-only, 5 s) gives whether
 * the host accepts the peers' subnet routes and which routes it advertises itself (approved or not, by `Self.PrimaryRoutes`;
 * default routes and entries neo does not manage are reported apart; an unreadable answer is "not known", not "none").
 * The adapter only reads; the root helper's `tailscale.routes.set` is the one place that changes the routes. A missing
 * binary is `installed: false`; a daemon that is down, a timeout or
 * an answer that is not JSON is `unknown` with a line of health text. It never runs `tailscale up`, `login`, `set` or
 * anything else that changes the owner's tailnet.
 */
export function createRealTailscale(
	opts: RealTailscaleOptions = {},
): TailscaleDriver {
	const exec = opts.exec ?? execFileResult;
	const bin = opts.bin ?? DEFAULT_BIN;
	return {
		async status(): Promise<TailscaleStatus> {
			let result: { code: number; stdout: string; stderr: string };
			try {
				result = await exec(bin, ["status", "--json"], {
					timeoutMs: TIMEOUT_MS,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "";
				if (message.endsWith("is not installed"))
					return tailscaleUnknown(false);
				return tailscaleUnknown(true, ["Tailscale did not answer"]);
			}
			// A daemon that is not running makes the CLI fail without JSON.
			if (result.code !== 0 && result.stdout.trim() === "")
				return tailscaleUnknown(true, [
					plainLine(result.stderr) || "The Tailscale daemon is not answering",
				]);
			const status = parseTailscaleStatus(result.stdout);
			if (status.backend !== "running") return status;
			const prefs = await readPrefs(exec, bin);
			// `parseTailscaleStatus` lists the routes of Self that the tailnet approved (`PrimaryRoutes`).
			const approved = new Set(status.advertised.map((r) => r.cidr));
			// A list that cannot be read is unknown, never "no routes": a save would replace what is set.
			const advertise = prefs.advertise?.known ? prefs.advertise : null;
			return {
				...status,
				acceptRoutes: prefs.acceptRoutes,
				advertised: (advertise?.managed ?? []).map((cidr) => ({
					cidr,
					approved: approved.has(cidr),
					problem: null,
				})),
				advertisedKnown: advertise !== null,
				advertisedOther: advertise?.other ?? [],
				advertisedExitNode: advertise?.exitNode ?? false,
			};
		},
	};
}
