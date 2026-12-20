import { NeoError } from "@neo/shared";
import type { ArmRegistry } from "./arm.js";
import {
	COMMAND_NAME,
	commandVerdict,
	isBlockedName,
	isBuiltinName,
	isCheckedVersion,
	opensPanel,
	PANEL_COMMANDS,
	SAFE_COMMANDS,
	sanitizeArgs,
	sanitizePrompt,
} from "./commands.js";
import {
	type BridgeInbox,
	type InboxKey,
	InboxRefused,
	type SendView,
} from "./inbox.js";
import type { ReportedCommand } from "./protocol.js";

// The send policy of the mod sender: one place that decides whether a prompt, a command or a Stop from the chat view may be queued.
// The caller (the tRPC procedure) has already established the panel session, the access level and the target; this class knows the
// unlock, the Claude session, the mod's presence and the rules of the text.

export type SendRefusal =
	| "not-armed"
	| "no-claude"
	| "mod-not-loaded"
	| "mod-paused"
	| "rate"
	| "queue-full"
	| "clear-pending"
	| "not-busy"
	| "empty"
	| "too-long"
	| "slash"
	| "bang"
	| "command-blocked"
	| "command-not-allowed"
	| "command-unknown"
	| "command-version"
	| "command-panel"
	| "bad-name"
	| "args-too-long"
	| "args-multi-line";

export class ClaudeSendRefused extends Error {
	constructor(readonly reason: SendRefusal) {
		super(reason);
		this.name = "ClaudeSendRefused";
	}
}

export type SendInput =
	| { kind: "prompt"; text: string; clientId: string }
	| { kind: "command"; command: string; args?: string; clientId: string }
	| { kind: "stop"; clientId: string };

export interface SendTarget {
	target: string;
	terminalId: string;
	claudeSession: string | null;
}

/** What the audit may say about a send: ids and enums and a length, never the text. */
export interface SendAudit {
	kind: "prompt" | "command" | "stop";
	command?: string;
	length: number;
}

export interface SendResult {
	view: SendView;
	audit: SendAudit;
	/** The same press arrived again (a retry): nothing was queued, nothing is audited again. */
	duplicate?: true;
}

/** The tmux route: a worker that types into the pane when the mod is not loaded. */
export interface TmuxRoute {
	/** An open chat view with a live Claude session in the pane. */
	available(to: SendTarget): boolean;
	/** Run the pane's worker: it takes the next tmux message of the inbox. */
	kick(to: SendTarget): void;
	/** The Claude Code version of the live session (its registry entry says), or undefined when it does not. */
	claudeVersion(to: SendTarget): string | undefined;
}

export interface CommandView extends ReportedCommand {
	allowed: boolean;
	/** Opens a panel in the terminal on this Claude Code version: not sent from the chat. */
	panel?: true;
}

const RATE_PER_MINUTE = 20;
const MINUTE_MS = 60_000;

export class ClaudeSender {
	readonly #inbox: BridgeInbox;
	readonly #arms: ArmRegistry;
	readonly #now: () => number;
	readonly #ownerCommands: () => string[];
	readonly #sentAt = new Map<string, number[]>();
	#tmux: TmuxRoute | undefined;

	constructor(deps: {
		inbox: BridgeInbox;
		arms: ArmRegistry;
		now: () => number;
		ownerCommands: () => string[];
		tmux?: TmuxRoute;
	}) {
		this.#inbox = deps.inbox;
		this.#arms = deps.arms;
		this.#now = deps.now;
		this.#ownerCommands = deps.ownerCommands;
		this.#tmux = deps.tmux;
	}

	/** The tmux route is made after the sender (it needs the chat view service): the app wires it once. */
	setTmux(route: TmuxRoute | undefined): void {
		this.#tmux = route;
	}

	/** Without a mod that polls, and with a tmux route that can type into this session's pane. */
	#tmuxRouteOf(to: SendTarget & { claudeSession: string }): boolean {
		return (
			this.#tmux !== undefined &&
			!this.#inbox.loaded(this.#key(to)) &&
			this.#tmux.available(to)
		);
	}

	#key(to: SendTarget & { claudeSession: string }): InboxKey {
		return { target: to.target, claudeSession: to.claudeSession };
	}

	/**
	 * Checks in this order: armed, Claude session known, mod loaded, not paused, input valid, command allowed, rate, then queues.
	 * Without a loaded mod a message takes the tmux route when one can type into the pane: the same checks run, except "mod loaded",
	 * "not paused" and the ones that ask the mod (its command list, its busy state, the panel commands it cannot run).
	 * `audit` is the caller's context (actor, ip, machine), kept with the message and handed back when it settles.
	 */
	send(
		owner: string,
		to: SendTarget,
		input: SendInput,
		audit: Record<string, unknown>,
	): SendResult {
		if (this.#arms.armedUntil(owner, to.terminalId) === null)
			throw new ClaudeSendRefused("not-armed");
		if (to.claudeSession === null) throw new ClaudeSendRefused("no-claude");
		const key = this.#key({ ...to, claudeSession: to.claudeSession });
		const viaTmux = this.#tmuxRouteOf({
			...to,
			claudeSession: to.claudeSession,
		});
		if (!viaTmux && !this.#inbox.loaded(key))
			throw new ClaudeSendRefused("mod-not-loaded");
		// what the mod last told is no news on the tmux route: the mod does not poll
		const presence = viaTmux ? undefined : this.#inbox.presence(key);
		if (presence?.paused) throw new ClaudeSendRefused("mod-paused");

		const facts: SendAudit = { kind: input.kind, length: 0 };
		let message:
			| { kind: "prompt"; text: string }
			| { kind: "command"; command: string; args: string }
			| { kind: "stop" };
		const ownerList = this.#ownerCommands();
		if (input.kind === "prompt") {
			const clean = sanitizePrompt(input.text);
			if ("refused" in clean) throw new ClaudeSendRefused(clean.refused);
			facts.length = clean.text.length;
			message = { kind: "prompt", text: clean.text };
		} else if (input.kind === "command") {
			const verdict = commandVerdict(input.command, ownerList);
			if (verdict === "blocked") throw new ClaudeSendRefused("command-blocked");
			if (verdict === "not-allowed")
				throw new ClaudeSendRefused("command-not-allowed");
			if (verdict === "bad-name") throw new ClaudeSendRefused("bad-name");
			const args = sanitizeArgs(input.args ?? "");
			if ("refused" in args)
				throw new ClaudeSendRefused(
					args.refused === "too-long" ? "args-too-long" : "args-multi-line",
				);
			// a panel stalls the mod's `command.run`; typed into the pane it is a screen the owner shows and closes
			if (!viaTmux && opensPanel(input.command, args.args))
				throw new ClaudeSendRefused("command-panel");
			// the mod listed what the session has: a name it does not have would only fail there
			const listed = presence?.commands?.find((c) => c.name === input.command);
			if (presence?.commands !== undefined && !listed)
				throw new ClaudeSendRefused("command-unknown");
			if (!SAFE_COMMANDS.includes(input.command)) {
				// the owner's list holds plugin commands: a built-in or an alias of one is not one. The mod says which names are
				// built-ins (the engine resolves aliases); the tmux route has no mod and asks neo's own list, with the same outcome
				if (!viaTmux && !listed) throw new ClaudeSendRefused("command-unknown");
				if (
					viaTmux ? isBuiltinName(input.command) : listed?.source === "builtin"
				)
					throw new ClaudeSendRefused("command-not-allowed");
				// neo's list of built-ins is only as good as the Claude Code version it was checked against
				if (viaTmux && !isCheckedVersion(this.#tmux?.claudeVersion(to)))
					throw new ClaudeSendRefused("command-version");
			}
			facts.command = input.command;
			facts.length = args.args.length;
			message = { kind: "command", command: input.command, args: args.args };
		} else {
			// on the tmux route the worker looks at the pane right before the key
			if (
				!viaTmux &&
				(!presence || (!presence.turn && presence.state !== "busy"))
			)
				throw new ClaudeSendRefused("not-busy");
			message = { kind: "stop" };
		}

		const again = this.#inbox.existing(key, owner, input.clientId);
		if (again) return { view: again, audit: facts, duplicate: true };

		const rateKey = `${to.target}\n${to.terminalId}`;
		const now = this.#now();
		const recent = (this.#sentAt.get(rateKey) ?? []).filter(
			(at) => now - at < MINUTE_MS,
		);
		if (input.kind !== "stop" && recent.length >= RATE_PER_MINUTE) {
			this.#sentAt.set(rateKey, recent);
			throw new ClaudeSendRefused("rate");
		}
		let view: SendView;
		try {
			view = this.#inbox.enqueue(key, {
				...message,
				...(viaTmux ? { source: "tmux" as const } : {}),
				clientId: input.clientId,
				owner,
				audit: { ...audit, ...facts },
			});
		} catch (error) {
			if (error instanceof InboxRefused)
				throw new ClaudeSendRefused(error.reason);
			throw error;
		}
		if (input.kind !== "stop") recent.push(now);
		this.#sentAt.set(rateKey, recent);
		if (viaTmux) this.#tmux?.kick(to);
		return { view, audit: facts };
	}

	/** A message of this sign-in that waits can be taken back, unlocked or not: taking something back is never dangerous. */
	cancel(owner: string, to: SendTarget, sendId: string): SendView {
		const view =
			to.claudeSession === null
				? undefined
				: this.#inbox.cancel(
						this.#key({ ...to, claudeSession: to.claudeSession }),
						sendId,
						owner,
					);
		if (!view)
			throw new NeoError(
				"NOT_FOUND",
				"That message cannot be cancelled any more.",
			);
		return view;
	}

	/** Lock: the unlock ends and what waited for that owner is cancelled. Returns how many messages were cancelled. */
	disarm(owner: string, to: SendTarget): number {
		this.#arms.disarm(owner, to.terminalId);
		if (to.claudeSession === null) return 0;
		return this.#inbox.cancelWaiting(
			this.#key({ ...to, claudeSession: to.claudeSession }),
			owner,
		);
	}

	/** The mod's list (the safe built-ins and the owner's names when it reported none), each with neo's verdict. */
	commands(to: SendTarget): CommandView[] {
		const ownerList = this.#ownerCommands();
		const viaTmux =
			to.claudeSession !== null &&
			this.#tmuxRouteOf({ ...to, claudeSession: to.claudeSession });
		const reported =
			to.claudeSession === null || viaTmux
				? undefined
				: this.#inbox.presence(
						this.#key({ ...to, claudeSession: to.claudeSession }),
					)?.commands;
		const list: ReportedCommand[] =
			reported ??
			[
				...SAFE_COMMANDS.map((name) => ({
					name,
					description: "",
					source: "builtin",
				})),
				...ownerList
					.filter((name) => !SAFE_COMMANDS.includes(name))
					.map((name) => ({ name, description: "", source: "plugin" })),
			].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		return list
			.filter((c) => COMMAND_NAME.test(c.name) && !isBlockedName(c.name))
			.map((c) => {
				const panel = !viaTmux && PANEL_COMMANDS.includes(c.name);
				return {
					...c,
					// a name outside the safe list is the owner's plugin command only when the mod listed it as something other than a built-in;
					// on the tmux route there is no list, and the owner's own list decides
					allowed:
						!panel &&
						commandVerdict(c.name, ownerList) === "allowed" &&
						(viaTmux
							? SAFE_COMMANDS.includes(c.name) ||
								(!isBuiltinName(c.name) &&
									isCheckedVersion(this.#tmux?.claudeVersion(to)))
							: SAFE_COMMANDS.includes(c.name) ||
								(reported !== undefined && c.source !== "builtin")),
					...(panel ? { panel: true as const } : {}),
				};
			});
	}
}
