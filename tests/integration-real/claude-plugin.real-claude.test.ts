import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	asLogin,
	assertThrowawayTmux,
	HOME,
	installRelease,
	launch,
	type Running,
	sleep,
} from "./claude-plugin-common.js";
import { removeNeo, run, skipRealHost } from "./helpers.js";

// ONLY IN A THROW-AWAY CONTAINER (see assertThrowawayTmux): this file runs Claude on tmux socket `neo` and kills that server at the end.
// The real Claude Code against the plugin, in the dev target. Opt-in: NEO_REAL_CLAUDE=1, run by whoever prepared the
// container (a throw-away one): Claude Code installed for the login user, with its API settings in place. This file never prints,
// logs or copies those settings. Claude runs only inside tmux on neo's socket, as it does for the owner. The stub `claude` of
// claude-plugin.test.ts is not on PATH here: the install goes through the real CLI.

const optedIn = process.env.NEO_REAL_CLAUDE === "1";
const remote = `/var/tmp/cv-real-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const ID = "zyxwvutsrq";
const SCRATCH = `${HOME}/cv-scratch`;
const LIMIT = 120_000;

const tmux = (...args: string[]) =>
	asLogin(`tmux -L neo ${args.map((a) => `'${a}'`).join(" ")}`);
const keys = (...args: string[]) =>
	tmux("send-keys", "-t", `=neo-${ID}:`, ...args);
const screen = async () =>
	(await tmux("capture-pane", "-p", "-t", `=neo-${ID}:`)).out;

async function untilScreen(
	test: (text: string) => boolean,
	what: string,
	ms: number,
): Promise<string> {
	const end = Date.now() + ms;
	for (;;) {
		const text = await screen();
		if (test(text)) return text;
		if (Date.now() > end)
			throw new Error(`${what}: not on the screen in ${ms} ms`);
		await sleep(250);
	}
}

/**
 * Claude Code 2.1.353 asks two things on a first start: "Trust this folder?" (the cursor is on "No, exit", so an Enter ends
 * Claude) and "Make auto mode your default permission mode?". The folder is trusted beforehand in `~/.claude.json` (only the
 * one key of the scratch folder is set; the file is neither read out nor copied), the auto-mode offer is declined with Esc, and
 * Claude starts with `--permission-mode default` so that tools ask (the version's own default is auto, which asks for nothing).
 */
async function startClaude(): Promise<void> {
	await tmux("kill-server");
	await asLogin(`mkdir -p ${SCRATCH}`);
	const trusted = await asLogin(
		`cd "$HOME" && f=.claude.json && { [ -f $f ] || echo '{}' >$f; } && jq --arg d '${SCRATCH}' '.projects[$d].hasTrustDialogAccepted = true' $f >$f.new && mv $f.new $f && chmod 600 $f`,
	);
	expect(trusted.status, "could not pre-trust the scratch folder").toBe(0);
	const made = await asLogin(
		`tmux -L neo -f /usr/share/neo/tmux.conf new-session -d -x 120 -y 40 -s neo-${ID} -c ${SCRATCH} "$HOME/.local/bin/claude --permission-mode default"`,
	);
	expect(made.status, made.err).toBe(0);
	for (let i = 0; i < 40; i++) {
		const text = await screen();
		if (/Trust this folder/i.test(text)) {
			// not expected (the folder is trusted): "Yes" is the second line, the cursor starts on "No"
			await keys("Down");
			await keys("Enter");
			await sleep(1_000);
		} else if (/default permission mode\?/i.test(text)) {
			await keys("Escape");
			await sleep(1_000);
		} else if (/\? for shortcuts/.test(text) && /❯/.test(text)) return;
		else await sleep(500);
	}
	throw new Error("Claude Code never showed its prompt");
}

/** The container's clock (ms) when the pane first shows `text`, polled every 100 ms inside the container. */
async function whenOnScreen(text: string, seconds: number): Promise<number> {
	const r = await asLogin(
		`n=0; until tmux -L neo capture-pane -p -t '=neo-${ID}:' | grep -q '${text}'; do n=$((n+1)); [ $n -gt ${seconds * 10} ] && exit 1; sleep 0.1; done; date +%s%3N`,
		(seconds + 10) * 1_000,
	);
	if (r.status !== 0) throw new Error(`"${text}" never showed on the pane`);
	return Number(r.out.trim());
}

describe.skipIf(skipRealHost || !optedIn)(
	"the neo plugin with the real Claude Code",
	() => {
		let watch: Running | undefined;
		const msgs = () =>
			(watch?.lines ?? [])
				.filter((l) => l.kind === "MSG")
				.map(
					(l) =>
						l.value as {
							at: number;
							type: string;
							state?: string;
							sessionId?: string;
						},
				);
		const hookEvents = () =>
			(watch?.lines ?? [])
				.filter((l) => l.kind === "EVENT")
				.map(
					(l) =>
						l.value as {
							at: number;
							event: string;
							session: string;
							pane: string | null;
							tmux: string | null;
						},
				);

		beforeAll(async () => {
			await assertThrowawayTmux();
			installRelease(remote, [
				["tests/integration-real/claude-plugin-scenario.mjs", SCRIPT],
			]);
			// Claude Code has to be there and run, as the login user; nothing about its settings is looked at.
			const v = await asLogin(
				"claude --version >/dev/null 2>&1 || ~/.local/bin/claude --version >/dev/null 2>&1",
			);
			if (v.status !== 0)
				throw new Error(
					"NEO_REAL_CLAUDE=1 needs Claude Code installed for the login user in this container (claude --version failed)",
				);
		}, 60 * 60_000);

		afterAll(async () => {
			watch?.kill();
			try {
				await launch(SCRIPT, ["remove"]).done;
			} catch {
				// the container is thrown away anyway
			}
			await tmux("kill-server");
			await asLogin(`rm -rf ${SCRATCH}`);
			run(["rm", "-rf", remote]);
			removeNeo();
		});

		it(
			"a session started before the install gets the plugin by Load, without a restart",
			async () => {
				await startClaude();
				const installed = await launch(SCRIPT, ["install"]).done;
				expect(installed.failure).toBeNull();
				expect(installed.state).toBe("installed");
				expect(installed.notLoaded).toBe(1);
				// the copy Claude Code makes of the plugin holds nothing but neo's files (the hub trusts
				// events only while the status says "installed", which a file it did not ship would turn into "modified")
				const listing = async () =>
					(
						await asLogin(
							'cd "$HOME/.claude/plugins/cache/neo-os/neo" && find . ! -type d | LC_ALL=C sort',
						)
					).out
						.split("\n")
						.filter(Boolean);
				const afterInstall = await listing();
				console.info(`plugin cache after install: ${afterInstall.join(" ")}`);

				const reloadedAt = Math.floor(Date.now() / 1000);
				const reload = await launch(SCRIPT, ["reload", ID]).done;
				expect(reload).toEqual({ id: ID, outcome: "sent" });
				await sleep(3_000);
				const afterLoad = await listing();
				console.info(`plugin cache after Load: ${afterLoad.join(" ")}`);
				expect(afterLoad).toEqual(afterInstall);
				const status = await launch(SCRIPT, ["status"]).done;
				expect(status.state, JSON.stringify(status.modified ?? status)).toBe(
					"installed",
				);
				// the transcript has the local command, or the pane shows its answer
				const end = Date.now() + 15_000;
				let seen = false;
				while (!seen && Date.now() < end) {
					const t = await asLogin(
						`grep -rl 'reload-plugins' "$HOME"/.claude/projects 2>/dev/null | head -n 1`,
					);
					seen = t.out.trim() !== "" || /reload/i.test(await screen());
					if (!seen) await sleep(500);
				}
				expect(seen).toBe(true);

				watch = launch(SCRIPT, ["watch", ID, "60000"]);
				await watch.at("watching");
				await untilScreen((t) => /❯|>/.test(t), "the prompt", 30_000);
				await keys("-l", "reply with the word ok");
				await keys("Enter");
				const end2 = Date.now() + 60_000;
				while (
					!hookEvents().some((e) => e.event === "UserPromptSubmit") &&
					Date.now() < end2
				)
					await sleep(250);
				const submit = hookEvents().find((e) => e.event === "UserPromptSubmit");
				expect(submit, "no UserPromptSubmit reached neo").toBeDefined();
				// whether TMUX_PANE and TMUX reach a plugin hook (unverified before this test)
				expect(submit?.pane).toMatch(/^%\d+$/);
				expect(String(submit?.tmux).split(",")[0]).toMatch(/\/neo$/);
				await untilScreen((t) => /ok/i.test(t), "the answer", 60_000);
				// the plugin gets into the session by Load, and neo learns of it by its first later event. Whether the
				// reload also fires a SessionStart is not neo's business (it takes the mode from it when it comes), and the order in
				// which the spool and the socket deliver lines is not fixed, so this only holds what matters: no SessionStart of this
				// session is older than the Load (the plugin did not run before it), and the session is known by its own events.
				const own = hookEvents().filter((e) => e.session === submit?.session);
				const starts = own.filter((e) => e.event === "SessionStart");
				console.info(
					`SessionStart events of the reloaded session: ${starts.length}`,
				);
				expect(
					starts.filter((e) => e.at < reloadedAt - 5),
					"a SessionStart from before the Load",
				).toEqual([]);
				expect(own.some((e) => e.event === "UserPromptSubmit")).toBe(true);
			},
			LIMIT,
		);

		it(
			"an Esc during a turn takes the status out of busy within 5 s",
			async () => {
				await sleep(2_000);
				const before = msgs().length;
				await keys("-l", "write 300 words about a lighthouse");
				await keys("Enter");
				const end = Date.now() + 30_000;
				while (
					!msgs()
						.slice(before)
						.some((m) => m.state === "busy") &&
					Date.now() < end
				)
					await sleep(50);
				expect(
					msgs()
						.slice(before)
						.some((m) => m.state === "busy"),
					"the view never said busy",
				).toBe(true);
				await untilScreen(
					(t) => /esc to interrupt/i.test(t),
					"a running turn",
					20_000,
				);
				// Whether the interrupt fires a hook event is not known; the registry's own status has to carry it.
				const tEsc = Date.now();
				await keys("Escape");
				const end2 = tEsc + 5_000;
				let left = false;
				while (!left && Date.now() < end2) {
					left = msgs().some(
						(m) =>
							m.at >= tEsc - 500 && m.state !== undefined && m.state !== "busy",
					);
					if (!left) await sleep(50);
				}
				expect(left, "still busy 5 s after the Esc").toBe(true);
			},
			LIMIT,
		);

		it(
			"waiting for you reaches neo within a second of the permission dialog",
			async () => {
				await sleep(2_000);
				const before = msgs().length;
				await keys("-l", "run the bash command: touch /tmp/cv-plugin-x");
				await keys("Enter");
				const tDialog = await whenOnScreen("Do you want to proceed", 90);
				// the status message may have come before the poll saw the dialog
				const end = Date.now() + 5_000;
				while (
					!msgs()
						.slice(before)
						.some((m) => m.state === "waiting") &&
					Date.now() < end
				)
					await sleep(50);
				const waiting = msgs()
					.slice(before)
					.find((m) => m.state === "waiting");
				expect(waiting, "the view never said waiting").toBeDefined();
				const tStatus = waiting?.at ?? Number.POSITIVE_INFINITY;
				expect(tStatus - tDialog).toBeLessThan(1_000);

				// answer No; the dialog was not held by any decision hook, it is just answered
				const tAnswer = Date.now();
				await keys("Escape");
				const end2 = tAnswer + 5_000;
				let left = false;
				while (!left && Date.now() < end2) {
					left = msgs().some(
						(m) =>
							m.at >= tAnswer - 1_000 &&
							m.state !== undefined &&
							m.state !== "waiting",
					);
					if (!left) await sleep(50);
				}
				expect(left, "still waiting 5 s after the answer").toBe(true);
			},
			LIMIT,
		);

		it(
			"/clear switches the chat thread by the hook event, not by polling",
			async () => {
				await sleep(2_000);
				const snapshots = msgs().filter(
					(m) => m.type === "snapshot" && m.sessionId,
				);
				const old = snapshots.at(-1)?.sessionId;
				expect(old).toBeDefined();
				// the service watches with probeMs 60 s: no probe runs during this test
				await keys("-l", "/clear");
				await keys("Enter");
				const end = Date.now() + 30_000;
				while (
					!hookEvents().some(
						(e) => e.event === "SessionStart" && e.session !== old,
					) &&
					Date.now() < end
				)
					await sleep(100);
				const start = hookEvents().find(
					(e) => e.event === "SessionStart" && e.session !== old,
				);
				expect(start, "no SessionStart after /clear").toBeDefined();
				const end2 = Date.now() + 5_000;
				while (
					!msgs().some(
						(m) => m.type === "snapshot" && m.sessionId === start?.session,
					) &&
					Date.now() < end2
				)
					await sleep(50);
				const snap = msgs().find(
					(m) => m.type === "snapshot" && m.sessionId === start?.session,
				);
				expect(snap, "no snapshot of the new session").toBeDefined();
				expect(
					(snap?.at ?? Number.POSITIVE_INFINITY) - (start?.at ?? 0),
				).toBeLessThan(1_000);
				watch?.go();
				await watch?.done;
				watch = undefined;
			},
			LIMIT,
		);
	},
);
