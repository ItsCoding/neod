import type { ResolvedTerminalTarget, TerminalTargetResolver } from "@neo/host";
import { NeoError, type TerminalTarget } from "@neo/shared";
import { isMarked, type ServerConnections } from "./connect.js";
import type { SshServerRow, SshServerStore } from "./store.js";

// A saved server as a terminal target (design D1): the target id is the server's id, the label its name. `resolve` reads the row
// and its secrets on every call, so a changed password, a refused one or another host key count at once, and it refuses before
// the driver starts anything (`connect.ts`).

export class ServerTerminalTargets implements TerminalTargetResolver {
	readonly #o: {
		store: SshServerStore;
		connections: ServerConnections;
		clock: () => number;
	};

	constructor(o: {
		store: SshServerStore;
		connections: ServerConnections;
		clock: () => number;
	}) {
		this.#o = o;
	}

	has(target: string): boolean {
		return this.#o.store.get(target) !== undefined;
	}

	/** The account the server's sessions run as. */
	userOf(target: string): string | undefined {
		return this.#o.store.get(target)?.user;
	}

	#jumpOf(row: SshServerRow): SshServerRow | undefined {
		return row.jumpId ? this.#o.store.get(row.jumpId) : undefined;
	}

	/**
	 * Whether nothing may be asked of the server: its saved password, or its jump host's, is marked as refused. The session
	 * list does not ask then, and its sessions stay as they are.
	 */
	blocked(target: string): boolean {
		const row = this.#o.store.get(target);
		if (!row) return false;
		const jump = this.#jumpOf(row);
		return isMarked(row) || (jump !== undefined && isMarked(jump));
	}

	async resolve(target: string): Promise<ResolvedTerminalTarget> {
		const { store, connections } = this.#o;
		const row = store.require(target);
		let connection: ReturnType<ServerConnections["endpoint"]>;
		try {
			connection = connections.endpoint(row);
		} catch (error) {
			// shown with the server until the next login: nothing was started
			if (error instanceof NeoError)
				connections.noteLast(row.id, false, error.message);
			throw error;
		}
		const { endpoint, words, report } = connection;
		return {
			host: endpoint.address,
			port: endpoint.port,
			user: endpoint.user,
			hostKeyAlias: null,
			server: {
				endpoint,
				// without tmux on the server, or when the owner says so, the shell is kept by neod
				keep:
					row.keep === "neod" || row.tmuxPresent === false ? "neod" : "tmux",
				...(row.keep !== "neod" && row.tmuxPresent === false
					? { noTmux: true }
					: {}),
				label: row.name,
				...(words.jumpName ? { jumpLabel: words.jumpName } : {}),
				report,
			},
		};
	}

	async targets(): Promise<TerminalTarget[]> {
		return this.#o.store.list().map((row) => {
			const via = this.#jumpOf(row)?.name;
			return {
				id: row.id,
				label: row.name,
				kind: "server" as const,
				state:
					row.lastOk === false
						? ("unreachable" as const)
						: ("available" as const),
				colour: row.colour as NonNullable<TerminalTarget["colour"]>,
				...(via ? { via } : {}),
			};
		});
	}

	/** A session command found no tmux there: the next session is kept in neod. */
	tmuxMissing(target: string): void {
		if (!this.has(target)) return;
		this.#o.store.update(target, {
			tmuxPresent: false,
			tmuxCheckedAt: this.#o.clock(),
		});
	}

	/**
	 * How the session list's question to the server went. A server whose sessions neod keeps is listed without ssh, so an
	 * answer from it says nothing about reaching it.
	 */
	noteListed(target: string, error?: unknown): void {
		const row = this.#o.store.get(target);
		const asked = row && row.keep !== "neod" && row.tmuxPresent !== false;
		if (error === undefined && !asked) return;
		this.noteSession(target, error);
	}

	/** How a session create on the server went (`last` of the server). */
	noteSession(target: string, error?: unknown): void {
		this.#o.connections.noteLast(
			target,
			error === undefined,
			error instanceof NeoError ? error.message : null,
		);
	}
}
