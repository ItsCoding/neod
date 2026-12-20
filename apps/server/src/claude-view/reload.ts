import { NeoError } from "@neo/shared";
import type { HookLiveState } from "./plugin/spool.js";
import { probeSession, type RunScript, TERMINAL_ID } from "./probe.js";
import { RECORD_SCRIPT } from "./tmux-scripts.js";
import {
	randomBufferName,
	realSleep,
	sendViaTmux,
	type TmuxRefusal,
} from "./tmux-send.js";

// "Load into running sessions": a session that was started before the plugin was installed does not have its hooks until
// `/reload-plugins` runs in it. neo types exactly that fixed text into a neo terminal session, only when the owner presses
// the button, and only into a pane that is idle with an empty prompt (the guard of pane.ts), through the same programs as every
// tmux send (tmux-send.ts, strict: an unreadable screen refuses). Nothing else is ever typed here.

export const RELOAD_TEXT = "/reload-plugins";
export const MAX_RELOAD_SESSIONS = 32;

export type ReloadOutcome =
	| "sent"
	| "busy"
	| "waiting"
	| "draft"
	| "menu"
	| "copy-mode"
	| "vim-normal"
	| "unreadable"
	| "no-claude"
	| "unreachable";

export interface ReloadResult {
	id: string;
	outcome: ReloadOutcome;
	/** The text was typed but Enter was not pressed: `/reload-plugins` sits in that session's prompt. */
	pasted?: true;
}

const REFUSALS: Partial<Record<TmuxRefusal, ReloadOutcome>> = {
	"waiting-for-answer": "waiting",
	"dialog-opened": "waiting",
	busy: "busy",
	"busy-command": "busy",
	"composer-not-empty": "draft",
	"menu-open": "menu",
	"panel-open": "waiting",
	"not-watched": "unreadable",
	"copy-mode": "copy-mode",
	"vim-normal": "vim-normal",
	"screen-unreadable": "unreadable",
	"not-in-prompt": "unreadable",
	"not-live": "no-claude",
	stopped: "no-claude",
	unreachable: "unreachable",
};

export interface ReloadOptions {
	/** The hub's hook state of a Claude session (events of the plugin), merged with the registry as the view does. */
	hook?: (sessionId: string) => HookLiveState | undefined;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	bufferName?: () => string;
	/**
	 * Runs one session's tmux steps inside that pane's lock (the chat's tmux worker holds the same one), so a Load never types
	 * between a chat message's paste and its Enter. The default runs it at once.
	 */
	lock?: <T>(terminalId: string, fn: () => Promise<T>) => Promise<T>;
}

/** One neo terminal session. The target is the driver's (undefined for the host). Never throws for the machine: it answers `unreachable`. */
export async function reloadSession(
	run: RunScript,
	target: string | undefined,
	terminalId: string,
	opts: ReloadOptions = {},
): Promise<ReloadResult> {
	if (!TERMINAL_ID.test(terminalId))
		throw new NeoError("INVALID", "Not a terminal session id");
	const result = (outcome: ReloadOutcome): ReloadResult => ({
		id: terminalId,
		outcome,
	});
	const locked = opts.lock ?? ((_id, fn) => fn());
	try {
		const resolved = await probeSession(run, target, terminalId);
		if (!resolved.ok) return result("no-claude");
		// the keys go to the pane the probe found Claude in; a machine that did not name the pane and its tmux server gets none
		const { paneId, serverPid } = resolved;
		if (paneId === null || serverPid === null) return result("no-claude");
		// the probe is only a look; the pane's steps (look, paste, look, Enter) run inside its lock
		const sent = await locked(terminalId, () =>
			sendViaTmux(
				{
					run,
					target,
					sleep: opts.sleep ?? realSleep,
					bufferName: opts.bufferName ?? (() => randomBufferName()),
				},
				{
					terminalId,
					session: { ...resolved.session, paneId, serverPid },
					hook: () => opts.hook?.(resolved.session.sessionId),
					nowSeconds: (opts.now ?? Date.now)() / 1000,
					text: RELOAD_TEXT,
					strict: true,
				},
			),
		);
		if (!sent.ok)
			return {
				...result(REFUSALS[sent.reason] ?? "unreadable"),
				...(sent.pasted ? { pasted: true as const } : {}),
			};
		// the record is a courtesy for the card: what was typed stays typed when the machine drops right here
		try {
			await run({
				...(target !== undefined ? { target } : {}),
				script: RECORD_SCRIPT,
				args: [resolved.session.sessionId],
				timeoutMs: 10_000,
			});
		} catch {
			// not recorded
		}
		return result("sent");
	} catch {
		return result("unreachable");
	}
}

/** The sessions one after the other; more than 32, or an id that is not a terminal session id, is refused before any script runs. */
export async function reloadMachine(
	run: RunScript,
	target: string | undefined,
	terminalIds: readonly string[],
	opts: ReloadOptions = {},
): Promise<ReloadResult[]> {
	if (terminalIds.length > MAX_RELOAD_SESSIONS)
		throw new NeoError(
			"INVALID",
			`At most ${MAX_RELOAD_SESSIONS} sessions at once`,
		);
	for (const id of terminalIds)
		if (!TERMINAL_ID.test(id))
			throw new NeoError("INVALID", "Not a terminal session id");
	const results: ReloadResult[] = [];
	for (const id of terminalIds)
		results.push(await reloadSession(run, target, id, opts));
	return results;
}
