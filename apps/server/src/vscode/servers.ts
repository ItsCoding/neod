import type { KeyForwardingOutcome, TerminalDriver } from "@neo/host";
import { NeoError, type SshServerVsCode, serverFailureKind } from "@neo/shared";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { isMarked } from "../ssh-servers/connect.js";
import type { SshServerService } from "../ssh-servers/service.js";
import type { SshServerRow, SshServerStore } from "../ssh-servers/store.js";
import type { VsCodeSwitches } from "../ssh-servers/vscode-switch.js";
import { pinFor, SERVER_PLATFORMS_MESSAGE } from "./pins.js";
import {
	CHECK_SERVER_SCRIPT,
	missingToolMessage,
	NO_KEEPER_MESSAGE,
	parseAnswer,
	parseDetected,
	REMOVE_SCRIPT,
	serverRefusal,
} from "./scripts.js";
import type { VsCodeMachine, VsCodeService, VsCodeWho } from "./service.js";

// "VS Code" on saved ssh servers: the owner's switch per server, what `VsCodeService` needs to know of a server, and taking
// everything off again. While the switch is on, neod's own key line there also allows port forwarding (the forward to the
// server's socket needs it); a key of the owner's or a saved password changes nothing there. A saved server is a computer
// neod does not manage: nothing of what it says is shown or logged.
//
// Every change runs in the key turn of the server's account (`SshServerService.keyTurn`), so that a key install cannot
// write the line the switch is just changing; `removing` is called from inside that turn.

export interface VsCodeServersDeps {
	db: Db;
	clock: () => number;
	switches: VsCodeSwitches;
	store: Pick<SshServerStore, "get">;
	driver: () => Pick<
		TerminalDriver,
		"runScript" | "resetServer" | "holdServer"
	>;
	keys: () => Pick<SshServerService, "keyTurn" | "keyForwarding">;
	/** The VS Code servers; absent while the feature is off. */
	vscode: () => Pick<VsCodeService, "has" | "stop" | "drop"> | undefined;
	/** The terminal registry's sessions. */
	sessions: () => ReadonlyArray<{
		target: string;
		answering?: { state: string };
	}>;
}

export interface Who {
	actor: string;
	ip: string;
}

const CHECK_TIMEOUT_MS = 30_000;
const REMOVE_TIMEOUT_MS = 60_000;

/** What neod installs in the user's home, as the owner reads it. */
const FOLDERS =
	"~/.local/share/neo/code-server, code-server-data and code-server-run";

const usesOwnKeyOfNeod = (row: SshServerRow): boolean =>
	row.signIn === "key" && row.keySource === "own";

/** Why the folders are still there although VS Code was switched off. */
const keptText = (row: SshServerRow): string =>
	`neod cannot tell that only this entry uses VS Code server on ${row.name} for the user “${row.user}” (this computer, a machine, another saved server or another neod may use the same account), so it stays there: ${FOLDERS}.`;

/** What may still be on a server that VS Code could not be taken off. */
function leftText(row: SshServerRow, shared: boolean): string {
	const key = usesOwnKeyOfNeod(row)
		? `neod's line in authorized_keys may still allow port forwarding.`
		: "";
	const folders = shared
		? ""
		: `VS Code server may still be on ${row.name} for the user “${row.user}”: ${FOLDERS}.`;
	return (
		[folders, key].filter(Boolean).join(" ") ||
		`neod could not reach ${row.name}.`
	);
}

export class VsCodeServers {
	readonly #d: VsCodeServersDeps;
	/** What the last change of a server's key line came to, when the owner has to know. In memory only. */
	readonly #notes = new Map<string, string>();
	/**
	 * Servers whose key line may have been changed by a call that failed: an open connection may have signed in before, so
	 * it is ended at the next switch-on although the line allows the forward by then. In memory, as the connections are.
	 */
	readonly #unfinished = new Set<string>();

	constructor(deps: VsCodeServersDeps) {
		this.#d = deps;
	}

	/** A saved server as a place a VS Code server can run; undefined: not a saved server. */
	machine(id: string): VsCodeMachine | undefined {
		const row = this.#d.store.get(id);
		if (!row) return undefined;
		const off = !this.#d.switches.on(id);
		const away = this.#away(id);
		const blocked = this.#blocked(row);
		const { name } = row;
		const unusable = off
			? `VS Code is off for ${name}. Switch it on under Servers › ${name} › VS Code.`
			: blocked
				? `neod asks nothing of ${name} until its sign-in is settled (Servers › ${name}).`
				: away
					? `${name} does not answer at the moment.`
					: null;
		return {
			ownerId: id,
			target: id,
			label: name,
			user: row.user,
			vm: false,
			unusable,
			ssh: { host: row.address, port: row.port },
			server: {
				signIn:
					row.signIn === "password"
						? "password"
						: row.keySource === "vault"
							? "own-key"
							: "neod-key",
				off,
				away,
				// only silent: a press of the owner may try it at once, by the rules of every sign-in
				...(away && !off && !blocked ? { pressable: true } : {}),
			},
		};
	}

	/** The section of the server's details; asks the server nothing. */
	view(id: string): SshServerVsCode {
		const row = this.#require(id);
		const state = this.#d.switches.get(id);
		const on = state?.on === true;
		const left = !on && state?.left === true;
		return {
			on,
			left,
			note:
				this.#notes.get(id) ??
				(left
					? leftText(row, state?.shared === true)
					: !on && state?.shared
						? keptText(row)
						: null),
		};
	}

	/** Looks at the server, lets neod's own key line there forward, and switches on. Nothing is installed until VS Code starts. */
	async enable(id: string, who: Who): Promise<SshServerVsCode> {
		await this.#d.keys().keyTurn(id, async () => {
			const row = this.#require(id);
			if (this.#blocked(row))
				throw new NeoError(
					"CONFLICT",
					`neod asks nothing of ${row.name} until its sign-in is settled (Servers › ${row.name}).`,
				);
			const { present, forwards } = await this.#check(row);
			const before = this.#d.switches.get(id);
			const shared =
				before?.shared === true || (present && !before?.on && !before?.left);
			let outcome: KeyForwardingOutcome | undefined;
			try {
				if (usesOwnKeyOfNeod(row))
					outcome = await this.#d.keys().keyForwarding(row, true);
			} catch (error) {
				// the server may have written the line before the connection was lost: a removal has to narrow it
				this.#unfinished.add(id);
				if (!before?.on) {
					this.#d.switches.set(id, {
						on: false,
						left: true,
						...(shared ? { shared: true } : {}),
					});
					this.#notes.set(
						id,
						`neod could not finish switching VS Code on. neod's line in authorized_keys on ${row.name} may already allow port forwarding.`,
					);
				}
				this.#audit(who, "vscode.server.enable", row, { outcome: "failed" });
				throw error;
			}
			this.#d.switches.set(id, {
				on: true,
				...(shared ? { shared: true } : {}),
			});
			// the server's "ok" also says that nothing had to change
			const same =
				outcome === "changed" && forwards && !this.#unfinished.has(id);
			if (!same) this.#reset(id, outcome, true);
			this.#unfinished.delete(id);
			this.#note(row, outcome, true);
			this.#audit(who, "vscode.server.enable", row, {
				outcome: "on",
				...(outcome ? { keyLine: same ? "unchanged" : outcome } : {}),
			});
		});
		return this.view(id);
	}

	/** Off in neod at once; then VS Code stops there, what neod installed goes and its key line forbids forwarding again. */
	async disable(id: string, who: Who): Promise<SshServerVsCode> {
		await this.#d.keys().keyTurn(id, async () => {
			const row = this.#require(id);
			const state = this.#d.switches.get(id);
			if (!state?.on && !state?.left) return;
			const { shared } = state;
			this.#d.switches.set(id, { on: false, left: true, shared });
			this.#notes.delete(id);
			const done = await this.#clean(row, shared === true, who);
			if (done !== "left")
				this.#d.switches.set(
					id,
					done === "kept" ? { on: false, shared: true } : undefined,
				);
			this.#audit(who, "vscode.server.disable", row, {
				outcome: done === "left" ? "failed" : done,
			});
		});
		return this.view(id);
	}

	/**
	 * The server is being removed (the caller is in its key turn): the same as switching off, and the sentence about what
	 * stays or may still be there when it was not all taken off; else null.
	 */
	async removing(row: SshServerRow, who: Who): Promise<string | null> {
		const state = this.#d.switches.get(row.id);
		let said: string | null = null;
		if (state?.on || state?.left) {
			this.#d.switches.set(row.id, {
				on: false,
				left: true,
				shared: state.shared,
			});
			const done = await this.#clean(row, state.shared === true, who);
			if (done === "left") said = leftText(row, state.shared === true);
			else if (done === "kept") said = keptText(row);
			this.#audit(who, "vscode.server.disable", row, {
				outcome: done === "left" ? "failed" : done,
			});
		} else await this.#d.vscode()?.drop(row.id);
		this.#d.switches.set(row.id, undefined);
		this.#notes.delete(row.id);
		this.#unfinished.delete(row.id);
		return said;
	}

	/** The server's settings changed or its sessions are let go: what neod holds open for its VS Code ends. */
	drop(id: string): void {
		this.#notes.delete(id);
		void this.#d.vscode()?.drop(id);
	}

	// ---- the server -----------------------------------------------------------------------------------------------------

	/**
	 * One script on the server. It signs in first, as somebody else (Claude Code) may hold the shared connection and wait out
	 * a pause, and a script alone would be refused until then.
	 */
	async #run(id: string, script: string, args: string[], timeoutMs: number) {
		const driver = this.#d.driver();
		if (!driver.runScript)
			throw new NeoError("UNAVAILABLE", "Not available on this host");
		const hold = driver.holdServer?.(id);
		try {
			await hold?.connect();
			return await driver.runScript({
				target: id,
				script,
				args,
				timeoutMs,
				savedServer: true,
			});
		} finally {
			hold?.release();
		}
	}

	/**
	 * Whether VS Code can run there at all, with the machines' sentences; whether neod's folders are there already; and
	 * whether neod's own key line allows the forward already.
	 */
	async #check(
		row: SshServerRow,
	): Promise<{ present: boolean; forwards: boolean }> {
		const { stdout } = await this.#run(
			row.id,
			CHECK_SERVER_SCRIPT,
			[`neod-${row.id}`],
			CHECK_TIMEOUT_MS,
		);
		try {
			parseAnswer(stdout);
		} catch (error) {
			throw serverRefusal(row.name, error);
		}
		const found = parseDetected(stdout);
		let missing = missingToolMessage(found);
		missing ??= found.systemd || found.tmux ? null : NO_KEEPER_MESSAGE;
		try {
			pinFor(found.os, found.arch);
		} catch {
			// its words for the system and the CPU are the server's own
			missing = SERVER_PLATFORMS_MESSAGE;
		}
		if (missing) throw new NeoError("CONFLICT", `Not switched on. ${missing}.`);
		return {
			present: /^PRESENT yes$/m.test(stdout),
			forwards: /^FORWARDS yes$/m.test(stdout),
		};
	}

	/**
	 * Stops and removes what can be. `kept`: the folders stay, as somebody else may use them; `left`: something of neod's
	 * may still be there.
	 */
	async #clean(
		row: SshServerRow,
		shared: boolean,
		who: VsCodeWho,
	): Promise<"removed" | "kept" | "left"> {
		const vscode = this.#d.vscode();
		// a silent or refusing server is asked nothing: off at once, the rest on the owner's click later
		const reachable = !this.#blocked(row) && !this.#away(row.id);
		if (vscode?.has(row.id) && reachable) await vscode.stop(row.id, who);
		else await vscode?.drop(row.id);
		if (!reachable) return "left";
		let kept = shared;
		if (!shared)
			try {
				const { stdout } = await this.#run(
					row.id,
					REMOVE_SCRIPT,
					[row.id],
					REMOVE_TIMEOUT_MS,
				);
				const answer = parseAnswer(stdout);
				kept = answer.kind === "ok" && answer.detail === "kept";
			} catch {
				return "left";
			}
		// only ever narrows: a line neod did not write stays, none is added
		if (row.signIn === "key" || row.keyInstalledAt !== null)
			try {
				const outcome = await this.#d.keys().keyForwarding(row, false);
				this.#reset(row.id, outcome, false);
				this.#note(row, outcome, false);
			} catch {
				return "left";
			}
		return kept ? "kept" : "removed";
	}

	/**
	 * sshd reads a key line's options at sign-in: a connection that is open keeps the old ones. For a new right it is ended
	 * and the next one signs in anew. A right that was taken away cuts nobody off: a connection that something else holds
	 * (Claude Code) stays until it ends by itself, and neod opens no forward while the switch is off.
	 */
	#reset(
		id: string,
		outcome: KeyForwardingOutcome | undefined,
		on: boolean,
	): void {
		if (outcome !== "changed") return;
		this.#d.driver().resetServer?.(id, on ? undefined : { unlessHeld: true });
	}

	/** What the owner has to know when neod did not change the key line. */
	#note(
		row: SshServerRow,
		outcome: KeyForwardingOutcome | undefined,
		on: boolean,
	): void {
		this.#notes.delete(row.id);
		const { id, name, user } = row;
		const after = on
			? "If VS Code cannot connect, allow port forwarding in that line."
			: "That line may still allow port forwarding.";
		if (outcome === "link")
			this.#notes.set(
				id,
				`authorized_keys of ${user} on ${name} is a link to another file, so neod did not change it. ${after}`,
			);
		else if (outcome === "edited")
			this.#notes.set(
				id,
				`neod's line in authorized_keys on ${name} was changed by hand, so neod left it as it is. ${after}`,
			);
		else if (outcome === "absent" && on)
			this.#notes.set(
				id,
				`authorized_keys of ${user} on ${name} has no line of neod's, so nothing was changed there. If VS Code cannot connect, allow port forwarding for neod's key where ${name} keeps it.`,
			);
	}

	// ---- the rules ------------------------------------------------------------------------------------------------------

	/** The states in which neod starts nothing on a server until the owner acts. */
	#blocked(row: SshServerRow): boolean {
		const jump = row.jumpId ? this.#d.store.get(row.jumpId) : undefined;
		if ([row, jump].some((hop) => hop && (!hop.hostKey || isMarked(hop))))
			return true;
		return (
			row.lastOk === false &&
			serverFailureKind(row.lastText ?? "") === "host-key-changed"
		);
	}

	/** Whether the session list gets no answer from the server. */
	#away(id: string): boolean {
		return this.#d
			.sessions()
			.some((s) => s.target === id && s.answering?.state === "silent");
	}

	#require(id: string): SshServerRow {
		const row = this.#d.store.get(id);
		if (!row) throw new NeoError("NOT_FOUND", "There is no such server");
		return row;
	}

	#audit(
		who: Who | VsCodeWho,
		action: string,
		row: SshServerRow,
		detail: Record<string, unknown>,
	): void {
		writeAudit(this.#d.db, this.#d.clock(), {
			actor: who.actor ?? "system",
			...(who.ip ? { ip: who.ip } : {}),
			action,
			target: row.name,
			detail: { server: row.id, ...detail },
		});
	}
}
