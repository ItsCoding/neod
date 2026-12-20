import type { Db } from "../../db/open.js";
import type { RunScript } from "../probe.js";
import {
	forgetBridgeToken,
	issueBridgeToken,
	keepBothTokens,
	readOwnerCommands,
	restoreBridgeToken,
	snapshotBridgeToken,
} from "./tokens.js";

// Writing the mod's config file on a machine: the machine's token and the owner's command list. One fixed program, no argument;
// the file travels on stdin, so the token is in no argument vector, log or audit row.

/** Where the machine's end of the bridge forward lives; the mod expands the `~` with its HOME. */
export const REMOTE_BRIDGE_SOCKET = "~/.local/state/neo/claude/bridge.sock";

export const BRIDGE_CONFIG_SCRIPT = String.raw`umask 077
d="$HOME/.config/neo"; f="$d/claude-bridge.json"; t="$d/.claude-bridge.json.tmp"
fail() { rm -f -- "$t"; echo neo-cv:fail=config; exit 3; }
mkdir -p -- "$d" && chmod 700 "$d" || fail
head -c 4097 >"$t" || fail
[ "$(wc -c <"$t")" -le 4096 ] || fail
[ "$(head -c 1 "$t")" = "{" ] || fail
l=$(head -n 1 "$t")
[ "$(tr -d '\n' <"$t")" = "$l" ] || fail
mv -f -- "$t" "$f" && chmod 600 "$f" || fail
echo neo-cv:ok
`;

/** The one JSON line of the file. `ownerCommands` is validated by the caller (tokens.ts). */
export function bridgeConfig(
	token: string,
	ownerCommands: readonly string[],
): string {
	return JSON.stringify({
		v: 1,
		socket: REMOTE_BRIDGE_SOCKET,
		token,
		commands: ownerCommands,
	});
}

export type BridgeConfigured = "configured" | "unreachable" | "failed";

export class BridgeSetup {
	private readonly chain = new Map<string, Promise<void>>();
	private readonly db: Db;
	private readonly now: () => number;
	private readonly run: RunScript;

	constructor(deps: { db: Db; now: () => number; run: RunScript }) {
		this.db = deps.db;
		this.now = deps.now;
		this.run = deps.run;
	}

	/**
	 * A new token, then the file. On a failure the machine still has its old file, so the old token is put back (a token
	 * that the file does not carry must not be the one neo accepts).
	 */
	async configure(target: string): Promise<BridgeConfigured> {
		// one at a time per machine: two rotations at once could leave the file with one token and the database with the other
		const before = this.chain.get(target) ?? Promise.resolve();
		const mine = before.then(() => this.rotate(target));
		const tail = mine.then(
			() => undefined,
			() => undefined,
		);
		this.chain.set(target, tail);
		void tail.then(() => {
			if (this.chain.get(target) === tail) this.chain.delete(target);
		});
		return mine;
	}

	private async rotate(target: string): Promise<BridgeConfigured> {
		const previous = snapshotBridgeToken(this.db, target);
		const token = issueBridgeToken(this.db, target, this.now());
		const line = bridgeConfig(token, readOwnerCommands(this.db));
		try {
			const result = await this.run({
				...(target === "host" ? {} : { target }),
				script: BRIDGE_CONFIG_SCRIPT,
				stdin: `${line}\n`,
				timeoutMs: 20_000,
			});
			if (
				result.stdout.split("\n").some((entry) => entry.trim() === "neo-cv:ok")
			)
				return "configured";
			// the script answered and did not write: the machine still has its old file
			restoreBridgeToken(this.db, target, previous);
			return "failed";
		} catch {
			// no answer: the script may or may not have replaced the file before the link broke. Both tokens work until the new one is used.
			keepBothTokens(this.db, target, previous);
			return "unreachable";
		}
	}

	/** After the owner's list changed: every machine, one after the other (an unreachable one does not stop the rest). */
	async configureAll(
		targets: readonly string[],
	): Promise<Record<string, BridgeConfigured>> {
		const out: Record<string, BridgeConfigured> = {};
		for (const target of targets) out[target] = await this.configure(target);
		return out;
	}

	/** After a remove: the machine has no file any more. */
	forget(target: string): void {
		forgetBridgeToken(this.db, target);
	}
}
