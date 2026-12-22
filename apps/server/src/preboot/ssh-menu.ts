import { HEADER_MAX_BYTES } from "../statelock/header-backup.js";
import {
	createLineReader,
	type OpenerClient,
	runConsolePrompt,
	runSetPasswordPrompt,
} from "./console.js";

// The forced command of the unlock environment's ssh (dropbear, port 2222, `command="/neo-preboot/ssh-menu"` in every authorized key). It reads
// SSH_ORIGINAL_COMMAND and offers exactly: unlock (also the default), set-password (the default while the in-place encryption waits for its password),
// status, restore-header, shell. Anything else is refused with the usage.
// A password typed here goes to the opener as `ssh:<client address>` and nowhere else. Node built-ins and preboot files only.

type Tty = NodeJS.ReadableStream &
	NodeJS.WritableStream & {
		isTTY?: boolean;
		setRawMode?: (mode: boolean) => unknown;
	};

export interface MenuDeps {
	env: {
		SSH_ORIGINAL_COMMAND?: string | undefined;
		SSH_CONNECTION?: string | undefined;
		SSH_CLIENT?: string | undefined;
	};
	/** The terminal of the session (stdin and stdout of the forced command). */
	tty: Tty;
	stdinIsTty(): boolean;
	/** All of stdin, at most `maxBytes`; null when there is more than that. */
	readStdin(maxBytes: number): Promise<Buffer | null>;
	client: OpenerClient;
	out(text: string): void;
	err(text: string): void;
	/** Where an encrypted header copy waits between the two `restore-header` calls (a root-only file on tmpfs). */
	stash: {
		save(data: Buffer): Promise<void>;
		load(): Promise<Buffer | null>;
		remove(): Promise<void>;
	};
	restore(
		file: Buffer,
		io: {
			ask(prompt: string, opts: { echo: boolean }): Promise<string | null>;
			say(text: string): void;
		},
	): Promise<number>;
	execShell(): Promise<number>;
}

export const MENU_USAGE =
	"usage: ssh -t -p 2222 <user>@<host> [unlock | set-password | status | restore-header | shell]";

const ADDRESS =
	/^(\d{1,3}(\.\d{1,3}){3}|[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*(%[A-Za-z0-9._-]{1,10})?)$/;

/** `ssh:<address>` of the client (the first word of SSH_CONNECTION or SSH_CLIENT), or `ssh:unknown`. */
export function sshSource(env: MenuDeps["env"]): string {
	const word = (env.SSH_CONNECTION || env.SSH_CLIENT || "")
		.trim()
		.split(/\s+/)[0];
	const ip = (word ?? "").replace(/^::ffff:/i, "");
	return ADDRESS.test(ip) ? `ssh:${ip}` : "ssh:unknown";
}

export async function runSshMenu(deps: MenuDeps): Promise<number> {
	const command = deps.env.SSH_ORIGINAL_COMMAND ?? "";
	switch (command) {
		case "":
		case "unlock":
		case "set-password": {
			// While the host waits for the password of its in-place encryption, the menu asks for a new one; otherwise for the unlock password.
			const mode = (await deps.client.mode?.()) ?? "unlock";
			if (command === "set-password" && mode !== "set-password") {
				deps.err("This host is not waiting for a new disk password.\n");
				return 2;
			}
			if (command === "unlock" && mode === "set-password") {
				deps.err(
					"This host waits for the password of its in-place encryption: run  ssh -t -p 2222 <user>@<host> set-password\n",
				);
				return 2;
			}
			if (mode === "set-password") {
				// a session over the network is not the owner at the machine: it needs the one-time code of the request as well
				const r = await runSetPasswordPrompt(deps.tty, deps.client, {
					source: sshSource(deps.env),
					askCode: true,
				});
				return r === "done" ? 0 : 1;
			}
			const r = await runConsolePrompt(deps.tty, deps.client, {
				source: sshSource(deps.env),
			});
			return r === "opened" ? 0 : 1;
		}
		case "status": {
			deps.out(`${await deps.client.status()}\n`);
			return 0;
		}
		case "shell": {
			deps.out("root shell in the unlock environment; type exit to return\r\n");
			return deps.execShell();
		}
		case "restore-header":
			return restoreHeaderCommand(deps);
		default:
			deps.err(`${MENU_USAGE}\n`);
			return 2;
	}
}

async function restoreHeaderCommand(deps: MenuDeps): Promise<number> {
	if (!deps.stdinIsTty()) {
		// First call: the encrypted copy comes in on stdin and waits in the stash. The recovery key is asked in the second call, which has a
		// terminal (a pipe carries the file, so it cannot also carry what is typed).
		const file = await deps.readStdin(HEADER_MAX_BYTES);
		if (file === null || file.length === 0) {
			deps.err(
				"That is not an encrypted header backup (empty or too large).\n",
			);
			return 1;
		}
		await deps.stash.save(file);
		deps.out(
			`Header copy received (${file.length} bytes). Now run: ssh -t -p 2222 <user>@<host> restore-header\n`,
		);
		return 0;
	}
	const file = await deps.stash.load();
	if (!file) {
		deps.err(
			"No header copy is waiting. Send one first: ssh -p 2222 <user>@<host> restore-header < neo-luks-header-<date>-<time>.bin.enc\n",
		);
		return 1;
	}
	const reader = createLineReader(deps.tty);
	try {
		const code = await deps.restore(file, {
			ask: async (prompt, opts) => {
				const r = await reader.ask(prompt, opts);
				return r.kind === "line" ? r.text : null;
			},
			say: (text) => deps.tty.write(`${text}\r\n`),
		});
		if (code === 0) await deps.stash.remove();
		return code;
	} finally {
		reader.close();
	}
}
