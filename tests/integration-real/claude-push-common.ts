import { expect } from "vitest";
import { asLogin, HOME, sleep } from "./claude-plugin-common.js";

// What the opt-in real Claude Code tests of the push and the roster share (claude-push.real-claude.test.ts). Rules, as in the other real-Claude files:
// only in a throw-away container (assertThrowawayTmux), the login user's API settings are never read out, logged or copied,
// Claude runs only inside tmux on neo's socket `neo`, in a scratch folder, with prompts of a few words, at most 120 s per test.

export const SCRATCH = `${HOME}/cv-scratch`;
export const LIMIT = 120_000;

export const tmux = (...args: string[]) =>
	asLogin(`tmux -L neo ${args.map((a) => `'${a}'`).join(" ")}`);
export const keys = (id: string, ...args: string[]) =>
	tmux("send-keys", "-t", `=neo-${id}:`, ...args);
/** Literal text (no key names): a prompt typed into the pane. */
export const typeText = (id: string, text: string) =>
	tmux("send-keys", "-t", `=neo-${id}:`, "-l", text);
export const screen = async (id: string) =>
	(await tmux("capture-pane", "-p", "-t", `=neo-${id}:`)).out;

/** The pane with its scrollback: Claude Code moves a finished exchange out of the visible rows. */
export const history = async (id: string) =>
	(await tmux("capture-pane", "-p", "-S", "-300", "-t", `=neo-${id}:`)).out;

/** Like `untilScreen`, over the pane and its scrollback (an answer that was printed above the prompt). */
export async function untilHistory(
	id: string,
	test: (text: string) => boolean,
	what: string,
	ms: number,
): Promise<string> {
	const end = Date.now() + ms;
	for (;;) {
		const text = await history(id);
		if (test(text)) return text;
		if (Date.now() > end)
			throw new Error(`${what}: not in the pane's history in ${ms} ms`);
		await sleep(250);
	}
}

export async function untilScreen(
	id: string,
	test: (text: string) => boolean,
	what: string,
	ms: number,
): Promise<string> {
	const end = Date.now() + ms;
	for (;;) {
		const text = await screen(id);
		if (test(text)) return text;
		if (Date.now() > end)
			throw new Error(`${what}: not on the screen in ${ms} ms`);
		await sleep(250);
	}
}

/**
 * Starts Claude Code in a new neo tmux session `neo-<id>` in `cwd`. Claude Code 2.1.353 asks two things on a first start:
 * "Trust this folder?" (the cursor is on "No, exit") and "Make auto mode your default permission mode?". The folder is trusted
 * beforehand in `~/.claude.json` (one key set; the file is neither read out nor copied), the auto-mode offer is declined with
 * Esc, and Claude starts with `--permission-mode default` unless `args` say otherwise.
 */
export async function startClaude(
	id: string,
	cwd: string,
	args = "--permission-mode default",
): Promise<void> {
	await asLogin(`mkdir -p '${cwd}'`);
	const trusted = await asLogin(
		`cd "$HOME" && f=.claude.json && { [ -f $f ] || echo '{}' >$f; } && jq --arg d '${cwd}' '.projects[$d].hasTrustDialogAccepted = true' $f >$f.new && mv $f.new $f && chmod 600 $f`,
	);
	expect(trusted.status, "could not pre-trust the folder").toBe(0);
	const made = await asLogin(
		`tmux -L neo -f /usr/share/neo/tmux.conf new-session -d -x 120 -y 40 -s neo-${id} -c '${cwd}' "$HOME/.local/bin/claude ${args}"`,
	);
	expect(made.status, made.err).toBe(0);
	for (let i = 0; i < 40; i++) {
		const text = await screen(id);
		if (/Trust this folder/i.test(text)) {
			await keys(id, "Down");
			await keys(id, "Enter");
			await sleep(1_000);
		} else if (/default permission mode\?/i.test(text)) {
			await keys(id, "Escape");
			await sleep(1_000);
		} else if (/\? for shortcuts/.test(text) && /❯/.test(text)) return;
		else await sleep(500);
	}
	throw new Error("Claude Code never showed its prompt");
}

/** Types a prompt and submits it. */
export async function say(id: string, text: string): Promise<void> {
	await typeText(id, text);
	await sleep(300);
	await keys(id, "Enter");
}

/** The registry status of the session of this folder (an enum word only), polled until `want` or the time is up. */
export async function registryStatus(
	cwd: string,
	want: string,
	ms: number,
): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const r = await asLogin(
			`for f in "$HOME"/.claude/sessions/*.json; do jq -r --arg d '${cwd}' 'select(.cwd == $d) | .status' "$f"; done 2>/dev/null`,
		);
		if (r.out.split("\n").includes(want)) return true;
		await sleep(500);
	}
	return false;
}
