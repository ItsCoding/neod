import type { SshServerDriver } from "@neo/host";
import type { Db } from "../db/open.js";
import type { SecretStore } from "../secrets/store.js";
import { ServerConnections } from "./connect.js";
import { ServerKeys, ServerPasswords } from "./keys.js";
import {
	type ServerSessions,
	SshServerService,
	type SshServerServiceDeps,
} from "./service.js";
import { SshServerStore } from "./store.js";
import { ServerTerminalTargets } from "./targets.js";

/** The saved ssh servers of a running neod: the service the router calls, and the servers as terminal targets. */
export function wireSshServers(o: {
	db: Db;
	secrets: SecretStore;
	/** The vault key. Without it (the vault is off) no key or password can be saved or used. */
	dataKey: Buffer | undefined;
	clock: () => number;
	driver: SshServerDriver;
	sessions: () => ServerSessions | undefined;
	/** "VS Code" per server: whether a key line also allows forwarding, and what a removal takes off first. */
	vscode?: {
		forwards: (id: string) => boolean;
		beforeRemove: NonNullable<SshServerServiceDeps["beforeRemove"]>;
	};
}): {
	service: SshServerService;
	targets: ServerTerminalTargets;
	/** The saved servers as stored (their files are reached with what stands there). */
	store: SshServerStore;
	/** How a saved server is reached, with every refusal (the Claude Code switch asks before it starts an ssh). */
	connections: ServerConnections;
} {
	const { db, secrets, dataKey, clock, driver, sessions, vscode } = o;
	const store = new SshServerStore(db, clock);
	const keys = new ServerKeys(
		secrets,
		dataKey ? { db, dataKey, now: clock } : undefined,
		vscode?.forwards,
	);
	// whoever waits to sign in with the password that was there is told at once
	const passwords = new ServerPasswords(secrets, store, clock, (id) =>
		driver.signInChanged(id),
	);
	const connections = new ServerConnections({
		store,
		keys,
		passwords,
		db,
		clock,
	});
	return {
		store,
		connections,
		service: new SshServerService({
			store,
			keys,
			passwords,
			connections,
			driver,
			sessions,
			db,
			clock,
			...(vscode ? { beforeRemove: vscode.beforeRemove } : {}),
		}),
		targets: new ServerTerminalTargets({ store, connections, clock }),
	};
}
