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
// The mod's sender against the real Claude Code, in the dev target. Opt-in: NEO_REAL_CLAUDE=1, run by whoever prepared the
// container (a throw-away one, tests/integration-real/claude-plugin.real-claude.test.ts has the same setup): Claude Code installed
// for the login user with its API settings in place. This file never prints, logs or copies those settings, and never reads a
// transcript's text: it looks at the screen, at the keys of files and at the states neo reports. Claude runs only inside tmux on
// neo's socket, in a scratch folder, on the model the settings name, with prompts of a few words. The scenario
// (claude-bridge-scenario.mjs) runs as neo with the installed app's own code and carries the chat view's side.

const optedIn = process.env.NEO_REAL_CLAUDE === "1";
const remote = `/var/tmp/cv-modsend-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const PLUGIN_SCRIPT = `${remote}/plugin-scenario.mjs`;
const DB = `/tmp/neo-cv-modsend-${process.pid}.db`;
const ID = "zyxwvutsrq";
const OLD = "abcdefghij";
const SCRATCH = `${HOME}/cv-scratch`;
const LIMIT = 120_000;

const tmux = (...args: string[]) =>
	asLogin(`tmux -L neo ${args.map((a) => `'${a}'`).join(" ")}`);
const keys = (id: string, ...args: string[]) =>
	tmux("send-keys", "-t", `=neo-${id}:`, ...args);
const screen = async (id: string) =>
	(await tmux("capture-pane", "-p", "-t", `=neo-${id}:`)).out;

async function untilScreen(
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
 * Claude Code 2.1.353 asks two things on a first start (see claude-plugin.real-claude.test.ts): the folder is trusted beforehand
 * in `~/.claude.json`, the auto-mode offer is declined with Esc, and Claude starts with `--permission-mode default`. The scratch
 * folder's own settings allow `sleep`, so that a turn can be kept busy without a dialog.
 */
async function startClaude(id: string): Promise<void> {
	await asLogin(`mkdir -p ${SCRATCH}/.claude`);
	await asLogin(
		`printf '%s' '{"permissions":{"allow":["Bash(sleep:*)"]}}' >${SCRATCH}/.claude/settings.local.json`,
	);
	const trusted = await asLogin(
		`cd "$HOME" && f=.claude.json && { [ -f $f ] || echo '{}' >$f; } && jq --arg d '${SCRATCH}' '.projects[$d].hasTrustDialogAccepted = true' $f >$f.new && mv $f.new $f && chmod 600 $f`,
	);
	expect(trusted.status, "could not pre-trust the scratch folder").toBe(0);
	const made = await asLogin(
		`tmux -L neo -f /usr/share/neo/tmux.conf new-session -d -x 120 -y 40 -s neo-${id} -c ${SCRATCH} "$HOME/.local/bin/claude --permission-mode default"`,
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

interface SendRow {
	id: string;
	kind: string;
	state: string;
	preview: string;
	command?: string;
	heldFor?: string;
	refusedFor?: string;
	output?: string;
}
interface Ev {
	at: number;
	type?: string;
	sessionId?: string | null;
	state?: string;
	sender?: { kind: string; paused?: boolean };
	sends?: SendRow[];
	answered?: string;
	id?: string;
	refused?: string;
}

describe.skipIf(skipRealHost || !optedIn)(
	"the mod's sender with the real Claude Code",
	() => {
		let link: Running | undefined;
		const events = (): Ev[] =>
			(link?.lines ?? [])
				.filter((l) => l.kind === "EVENT")
				.map((l) => l.value as unknown as Ev);

		/** The newest view of a send, from the `sends` messages the chat view got. */
		const rowOf = (id: string): SendRow | undefined => {
			for (const e of events().reverse()) {
				const row = e.sends?.find((s) => s.id === id);
				if (row) return row;
			}
			return undefined;
		};
		async function untilRow(
			id: string,
			states: string[],
			ms: number,
		): Promise<SendRow> {
			const end = Date.now() + ms;
			for (;;) {
				const row = rowOf(id);
				if (row && states.includes(row.state)) return row;
				if (Date.now() > end)
					throw new Error(
						`send ${id} never reached ${states.join("/")}; it is ${row?.state ?? "unknown"} ${row?.heldFor ?? ""}`,
					);
				await sleep(200);
			}
		}
		/** Whether the scenario process is still there, and how it ended (its own output, never Claude's). */
		async function scenarioNote(): Promise<string> {
			const ended = await Promise.race([
				link?.done.then(
					() => "ended",
					(e: Error) => `ended: ${String(e.message).slice(0, 600)}`,
				),
				sleep(50).then(() => "still runs"),
			]);
			return ended ?? "is gone";
		}
		async function send(input: Record<string, unknown>): Promise<string> {
			const before = events().filter((e) => e.answered === "send").length;
			link?.write(
				JSON.stringify({
					send: { clientId: crypto.randomUUID(), ...input },
				}),
			);
			const end = Date.now() + 10_000;
			for (;;) {
				const answers = events().filter((e) => e.answered === "send");
				const mine = answers[before];
				if (mine) {
					if (mine.refused) throw new Error(`refused: ${mine.refused}`);
					return mine.id as string;
				}
				if (Date.now() > end)
					throw new Error(
						`the send was not answered; the scenario ${await scenarioNote()}`,
					);
				await sleep(100);
			}
		}
		/** The states the chat view's inbox holds for one Claude session (ids and states only). */
		async function inspect(
			session: string,
		): Promise<{ id: string; state: string }[]> {
			const before = events().filter((e) => e.answered === "inspect").length;
			link?.write(JSON.stringify({ inspect: session }));
			const end = Date.now() + 10_000;
			for (;;) {
				const mine = events().filter((e) => e.answered === "inspect")[before];
				if (mine) return mine.sends ?? [];
				if (Date.now() > end) throw new Error("the inspect was not answered");
				await sleep(100);
			}
		}
		const stop = async (): Promise<string> => {
			const before = events().filter((e) => e.answered === "send").length;
			link?.write(JSON.stringify({ stop: true }));
			const end = Date.now() + 10_000;
			for (;;) {
				const mine = events().filter((e) => e.answered === "send")[before];
				if (mine) {
					if (mine.refused) throw new Error(`refused: ${mine.refused}`);
					return mine.id as string;
				}
				if (Date.now() > end) throw new Error("the stop was not answered");
				await sleep(100);
			}
		};
		async function untilSender(ms: number): Promise<void> {
			const end = Date.now() + ms;
			while (
				!events().some((e) => e.sender?.kind === "mod") &&
				Date.now() < end
			)
				await sleep(250);
			expect(
				events().some((e) => e.sender?.kind === "mod"),
				"the mod never polled",
			).toBe(true);
		}
		/** Claude's own count of transcript files with this exact line: keys only, never the text. */
		const transcriptCount = async (needle: string): Promise<number> =>
			Number(
				(
					await asLogin(
						// the user's own message records only: a prompt also shows up in queue and last-prompt records
						`cat "$HOME"/.claude/projects/*/*.jsonl 2>/dev/null | grep -F '"type":"user"' | grep -cF -- '${needle}' || true`,
					)
				).out.trim() || "0",
			);
		const startLink = async (id: string) => {
			// the chat view lives as long as the tests that use it: the default 170 s limit of a scenario is far too short
			link = launch(SCRIPT, ["link", id, DB], 25 * 60_000);
			await link.at("linked", 90_000);
			link.go();
			link.write(JSON.stringify({ arm: true }));
			await untilSender(45_000);
		};
		const endLink = async () => {
			link?.write(JSON.stringify({ end: true }));
			await link?.done.catch(() => {});
			link = undefined;
		};

		beforeAll(async () => {
			await assertThrowawayTmux();
			installRelease(remote, [
				["tests/integration-real/claude-bridge-scenario.mjs", SCRIPT],
				["tests/integration-real/claude-plugin-scenario.mjs", PLUGIN_SCRIPT],
			]);
			const v = await asLogin(
				"claude --version >/dev/null 2>&1 || ~/.local/bin/claude --version >/dev/null 2>&1",
			);
			if (v.status !== 0)
				throw new Error(
					"NEO_REAL_CLAUDE=1 needs Claude Code installed for the login user in this container (claude --version failed)",
				);
			// the owner's list holds a command of the login user's own (not a built-in, not neo's)
			await asLogin(
				`mkdir -p "$HOME/.claude/commands" && printf '%s\\n' 'Reply with the word ok and nothing else.' >"$HOME/.claude/commands/cvtest.md"`,
			);
			// a session that runs before the plugin is there: it only gets the mod by Load
			await startClaude(OLD);
			const installed = await launch(SCRIPT, [
				"install",
				DB,
				"--owner",
				"cvtest,permissions",
			]).done;
			expect(installed.failure).toBeNull();
			expect(installed.state).toBe("installed");
			expect(installed.bridge).toBe("configured");
			await startClaude(ID);
		}, 60 * 60_000);

		afterAll(async () => {
			link?.kill();
			try {
				await launch(SCRIPT, ["remove", DB]).done;
			} catch {
				// the container is thrown away anyway
			}
			await tmux("kill-server");
			await asLogin(`rm -rf ${SCRATCH}`);
			run(["rm", "-rf", remote, DB, `${DB}-wal`, `${DB}-shm`]);
			removeNeo();
		});

		it(
			"the mod loads in a new session and polls: sender mod",
			async () => {
				await startLink(ID);
				const status = events().find((e) => e.sender?.kind === "mod");
				expect(status?.sender).toMatchObject({ kind: "mod", paused: false });
			},
			LIMIT,
		);

		it(
			"a prompt while idle is submitted and answered",
			async () => {
				const id = await send({
					kind: "prompt",
					text: "Reply with the word ok and nothing else.",
				});
				const row = await untilRow(id, ["submitted", "unconfirmed"], 30_000);
				expect(row.state).toBe("submitted");
				await untilScreen(ID, (t) => /\bok\b/i.test(t), "the answer", 90_000);
				// the user message is in the transcript once
				expect(
					await transcriptCount("Reply with the word ok and nothing else."),
				).toBe(1);
			},
			LIMIT,
		);

		it(
			"a prompt while Claude works waits and then goes in",
			async () => {
				const first = await send({
					kind: "prompt",
					text: "Run the Bash command sleep 20, then reply ok.",
				});
				await untilRow(first, ["submitted"], 30_000);
				await untilScreen(
					ID,
					(t) => /esc to interrupt/i.test(t),
					"a running turn",
					30_000,
				);
				const second = await send({
					kind: "prompt",
					text: "Reply with the word done and nothing else.",
				});
				const held = await untilRow(second, ["held", "submitted"], 15_000);
				expect(held.state).toBe("held");
				expect(held.heldFor).toBe("busy");
				const row = await untilRow(second, ["submitted"], 90_000);
				expect(row.state).toBe("submitted");
				await untilScreen(
					ID,
					(t) => !/esc to interrupt/i.test(t) && /❯/.test(t),
					"an idle prompt",
					90_000,
				);
			},
			LIMIT * 2,
		);

		it(
			"a draft in the prompt box holds the message",
			async () => {
				await keys(ID, "-l", "draft text");
				await untilScreen(ID, (t) => /draft text/.test(t), "the draft", 10_000);
				const id = await send({
					kind: "prompt",
					text: "Reply with the word ok.",
				});
				const held = await untilRow(id, ["held"], 20_000);
				expect(held.heldFor).toBe("draft");
				await keys(ID, "C-u");
				await untilRow(id, ["submitted"], 60_000);
				await untilScreen(
					ID,
					(t) => !/esc to interrupt/i.test(t) && /❯/.test(t),
					"an idle prompt",
					90_000,
				);
			},
			LIMIT,
		);

		it(
			"an open permission dialog holds the message",
			async () => {
				await keys(ID, "-l", "Run the bash command: touch /tmp/cv-send-x");
				await keys(ID, "Enter");
				await untilScreen(
					ID,
					(t) => /Do you want to proceed/i.test(t),
					"the dialog",
					90_000,
				);
				const id = await send({
					kind: "prompt",
					text: "Reply with the word ok.",
				});
				const held = await untilRow(id, ["held"], 20_000);
				expect(held.heldFor).toBe("waiting");
				// the owner answers No at the terminal; the message goes in afterwards
				await keys(ID, "Escape");
				await untilRow(id, ["submitted"], 90_000);
				await untilScreen(
					ID,
					(t) => !/esc to interrupt/i.test(t) && /❯/.test(t),
					"an idle prompt",
					90_000,
				);
			},
			LIMIT * 2,
		);

		it(
			"/context runs and shows nothing on the phone; the commands that open a panel are not sent; /model with a name is",
			async () => {
				// What Claude Code 2.1.353 does with them (found by the real runs): `/context` runs and returns no text (its answer is
				// drawn in the terminal); `/usage` and a bare `/model` open a panel and `command.run` does not resolve until the owner
				// closes it, so neo does not send them from the chat; `/cost` is not in the list the mod reports.
				const findings: string[] = [];
				const context = await send({ kind: "command", command: "context" });
				const row = await untilRow(
					context,
					["ran", "unconfirmed", "refused", "error"],
					60_000,
				);
				findings.push(
					`/context: ${row.state}, ${(row.output ?? "").length} chars`,
				);
				expect(["ran", "unconfirmed"], row.refusedFor ?? "").toContain(
					row.state,
				);
				for (const command of ["usage", "cost", "model"])
					await expect(send({ kind: "command", command })).rejects.toThrow(
						"refused: command-panel",
					);
				// whether `/model <name>` opens a panel too is what this run finds out: the screen after it says
				const switched = await send({
					kind: "command",
					command: "model",
					args: "haiku",
				});
				const modelRow = await untilRow(
					switched,
					["ran", "unconfirmed", "refused", "error"],
					60_000,
				);
				const after = await screen(ID);
				findings.push(
					`/model haiku: ${modelRow.state}, ${(modelRow.output ?? "").length} chars, panel open: ${/esc to (cancel|close)/i.test(after)}`,
				);
				console.info(findings.join(" | "));
				expect(["ran", "unconfirmed"], modelRow.refusedFor ?? "").toContain(
					modelRow.state,
				);
				expect(
					/esc to (cancel|close)/i.test(after),
					"/model with a name left a panel open",
				).toBe(false);
				await untilScreen(
					ID,
					(t) => /❯/.test(t) && !/esc to (cancel|close)/i.test(t),
					"the prompt after the commands",
					15_000,
				);
			},
			LIMIT * 3,
		);

		it(
			"a command of the owner's list runs, a listed built-in, the mod's own and a blocked one are refused",
			async () => {
				// `cvtest` is a command file of the login user (a non-built-in) that the owner's list holds; `permissions` is a built-in
				// that the list holds too and that neo and the mod both refuse; the mod's own `neo-*` commands never go in
				const id = await send({ kind: "command", command: "cvtest" });
				const row = await untilRow(
					id,
					["ran", "unconfirmed", "refused", "error"],
					90_000,
				);
				expect(["ran", "unconfirmed"], row.refusedFor ?? "").toContain(
					row.state,
				);
				await untilScreen(
					ID,
					(t) => /❯/.test(t) && !/esc to interrupt/i.test(t),
					"an idle prompt",
					90_000,
				);
				await expect(
					send({ kind: "command", command: "permissions" }),
				).rejects.toThrow(/refused: command-(not-allowed|unknown)/);
				await expect(
					send({ kind: "command", command: "neo-pause" }),
				).rejects.toThrow("refused: command-blocked");
				await expect(
					send({ kind: "command", command: "logout" }),
				).rejects.toThrow("refused: command-blocked");
			},
			LIMIT * 2,
		);

		it(
			"Stop ends a running turn",
			async () => {
				const id = await send({
					kind: "prompt",
					text: "Run the Bash command sleep 60.",
				});
				await untilRow(id, ["submitted"], 30_000);
				await untilScreen(
					ID,
					(t) => /esc to interrupt/i.test(t),
					"a running turn",
					30_000,
				);
				const stopId = await stop();
				const row = await untilRow(
					stopId,
					["stopped", "refused", "error"],
					30_000,
				);
				expect(row.state, row.refusedFor ?? "").toBe("stopped");
				await untilScreen(
					ID,
					(t) => !/esc to interrupt/i.test(t),
					"the turn ending",
					10_000,
				);
			},
			LIMIT,
		);

		it(
			"/clear runs and the chat follows the new session",
			async () => {
				const before = events()
					.filter((e) => e.type === "snapshot")
					.at(-1)?.sessionId;
				const clearId = await send({ kind: "command", command: "clear" });
				// The row itself is not looked at: the mod's answer comes after the chat has moved to the new session, and a
				// session's sends reach its viewers only while it is the one the chat shows. The move is the proof it ran.
				const end = Date.now() + 30_000;
				let moved = false;
				while (!moved && Date.now() < end) {
					const latest = events()
						.filter((e) => e.type === "snapshot")
						.at(-1)?.sessionId;
					moved = !!latest && latest !== before;
					if (!moved) await sleep(250);
				}
				expect(moved, "the chat never moved to the new session").toBe(true);
				// the viewer no longer sees the old session's row, but the inbox still settles it: the mod's answer came under the new session
				const settledAt = Date.now() + 30_000;
				let state = "";
				while (Date.now() < settledAt) {
					state =
						(await inspect(before ?? "")).find((r) => r.id === clearId)
							?.state ?? "";
					if (state !== "offered" && state !== "queued" && state !== "") break;
					await sleep(500);
				}
				expect(state, "the /clear row of the old session").toBe("ran");
				// the new session has to load the mod before the next prompt goes in
				const end2 = Date.now() + 45_000;
				let loaded = false;
				while (!loaded && Date.now() < end2) {
					const last = events()
						.filter((e) => e.sender !== undefined)
						.at(-1);
					loaded = last?.sender?.kind === "mod";
					if (!loaded) await sleep(250);
				}
				expect(loaded, "the mod did not poll in the new session").toBe(true);
				const next = await send({
					kind: "prompt",
					text: "Reply with the word ok and nothing else.",
				});
				const done = await untilRow(next, ["submitted", "unconfirmed"], 60_000);
				expect(done.state).toBe("submitted");
			},
			LIMIT * 2,
		);

		it(
			"a reload of a busy session never doubles a waiting message",
			async () => {
				const marker = "Reply with the word ok, once.";
				const first = await send({
					kind: "prompt",
					text: "Run the Bash command sleep 20, then reply ok.",
				});
				await untilRow(first, ["submitted"], 30_000);
				await untilScreen(
					ID,
					(t) => /esc to interrupt/i.test(t),
					"a running turn",
					30_000,
				);
				const held = await send({ kind: "prompt", text: marker });
				await untilRow(held, ["held"], 15_000);
				// the owner types /reload-plugins at the terminal while the turn runs (it queues in Claude)
				await keys(ID, "-l", "/reload-plugins");
				await keys(ID, "Enter");
				await untilScreen(
					ID,
					(t) => !/esc to interrupt/i.test(t) && /❯/.test(t),
					"an idle prompt",
					120_000,
				);
				await sleep(10_000);
				const row = rowOf(held);
				const seen = await transcriptCount(marker);
				// in the transcript once or not at all (then the row says unconfirmed): never twice
				expect(seen).toBeLessThanOrEqual(1);
				if (seen === 0)
					expect(["unconfirmed", "held", "expired", "superseded"]).toContain(
						row?.state,
					);
				else expect(row?.state).toBe("submitted");
			},
			LIMIT * 3,
		);

		it(
			"the mod loads into a session started before the install by Load",
			async () => {
				await endLink();
				const reload = await launch(PLUGIN_SCRIPT, ["reload", OLD]).done;
				expect(reload).toEqual({ id: OLD, outcome: "sent" });
				await startLink(OLD);
				const status = events().find((e) => e.sender?.kind === "mod");
				expect(status?.sender?.kind).toBe("mod");
			},
			LIMIT * 2,
		);

		it(
			"claude plugin validate passes for the shipped plugin and lists the mod's calls",
			async () => {
				const market = `${HOME}/.config/neo/claude-marketplace/neo`;
				const r = await asLogin(
					`"$HOME/.local/bin/claude" plugin validate ${market} 2>&1; echo "exit=$?"`,
				);
				expect(r.out).toContain("exit=0");
				expect(r.out).toMatch(/turn\.abort/);
				expect(r.out).toMatch(/command\.list/);
			},
			LIMIT,
		);
	},
);
