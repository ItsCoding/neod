import { isHelperSafeRoute, NeoError } from "@neo/shared";
import { FIXED, type RunChild, runChild } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

/**
 * `tailscale.routes.set`: the routes the NUC advertises to the tailnet. It runs ONE fixed command,
 * `/usr/bin/tailscale set --advertise-routes=<comma list>` (an argv, never a shell, 15 s limit), and changes nothing else of
 * Tailscale: no `up`, `down`, `login`, `logout`, no other pref. An empty list clears the routes.
 *
 * The helper checks the list itself, whatever the server sent: every route is a canonical IPv4 `address/bits` (no host bits),
 * the prefix is /8 to /32, the route lies inside 10/8, 172.16/12 or 192.168/16 (so the default route and public addresses are
 * out), no route is listed twice, and there are at most 20. It cannot check that a route lies in the LAN: it runs with
 * `PrivateNetwork=yes` and does not see br0. That check is the server's (a compromised neo is root-equivalent anyway, spec 4.1).
 * The list reaches the CLI as ONE argument after `--advertise-routes=`; since each entry passed `isHelperSafeRoute` it holds
 * only digits, dots and a slash, so it can neither add an option nor split into one.
 */

const MAX_ROUTES = 20;
const RUN_TIMEOUT_MS = 15_000;
/** The first line of stderr is shown to the owner; this much of it is read, and at most 200 characters of one line are kept. */
const STDERR_READ_BYTES = 2048;
const STDERR_LINE_CHARS = 200;
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u001f\u007f]/g;

export interface TailscaleDeps {
	/** The CLI. Default: `/usr/bin/tailscale`; tests name a script. */
	bin?: string;
	run?: RunChild;
}

export const defaultTailscaleDeps = (): TailscaleDeps => ({});

/**
 * The line of a program's stderr that says why it failed, as plain text of at most 200 characters ("" when there is none):
 * the first non-empty line that is not a `Warning:` line (the CLI prints warnings, for example about a version mismatch,
 * before the error), else the first non-empty line.
 */
function firstLine(stderr: string | undefined): string {
	const lines = (stderr ?? "")
		.split("\n")
		.map((line) => line.replace(CONTROL, " ").trim())
		.filter((line) => line !== "");
	const line = lines.find((l) => !/^warning:/i.test(l)) ?? lines[0] ?? "";
	return line.slice(0, STDERR_LINE_CHARS);
}

export function createTailscaleModule(deps: TailscaleDeps = {}): OpsModule & {
	ops: Pick<Handlers, "tailscale.routes.set">;
} {
	const bin = deps.bin ?? FIXED.tailscale;
	const run = deps.run ?? runChild;
	// One change at a time: a second save waits for the first (they replace the same list).
	let queue: Promise<unknown> = Promise.resolve();

	const apply = async (routes: string[]): Promise<{ ok: true }> => {
		const out = await run({
			file: bin,
			args: ["set", `--advertise-routes=${routes.join(",")}`],
			timeoutMs: RUN_TIMEOUT_MS,
			maxOutputBytes: 64 * 1024,
			stderrBytes: STDERR_READ_BYTES,
			label: "tailscale",
		});
		if (out.code !== 0) {
			const line = firstLine(out.stderr);
			throw new NeoError(
				"UNAVAILABLE",
				line === ""
					? "Tailscale did not take the routes"
					: `Tailscale did not take the routes: ${line}`,
			);
		}
		return { ok: true };
	};

	return {
		unitNames: [],
		ops: {
			async "tailscale.routes.set"(args) {
				const { routes } = args;
				// All checks first: nothing is started for a list that has one bad entry.
				if (routes.length > MAX_ROUTES)
					throw new NeoError("INVALID", "At most 20 routes");
				if (!routes.every(isHelperSafeRoute))
					throw new NeoError(
						"INVALID",
						"A route must be an IPv4 network of /8 to /32 inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16",
					);
				if (new Set(routes).size !== routes.length)
					throw new NeoError("INVALID", "A route is listed twice");
				const next = queue.then(() => apply(routes));
				queue = next.catch(() => {});
				return next;
			},
		},
	};
}
