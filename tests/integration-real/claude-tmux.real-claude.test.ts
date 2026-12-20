import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	classifyScreen,
	deliveryText,
} from "../../apps/server/src/claude-view/pane.js";
import {
	ENTER_SCRIPT,
	EXIT,
} from "../../apps/server/src/claude-view/tmux-scripts.js";
import {
	closeOverlay,
	lookAt,
	peekPane,
	randomBufferName,
	sendViaTmux,
	stopViaTmux,
	type TmuxIo,
} from "../../apps/server/src/claude-view/tmux-send.js";
import { assertThrowawayTmux } from "./claude-plugin-common.js";
import {
	asLogin,
	containerRun,
	keys,
	newId,
	paneRefOf,
	prepareContainer,
	type RealClaude,
	realRecords,
	realRecordsOfSession,
	realRegistry,
	saveScreen,
	screenOf,
	setEditorMode,
	skipRealClaude,
	sleep,
	startRealClaude,
	stopRealClaude,
	userTexts,
} from "./claude-tmux-host.js";

// ONLY IN A THROW-AWAY CONTAINER (see assertThrowawayTmux) prepared by whoever runs it (a throw-away dev-target container with Claude Code installed for the login user):
// the guard and the send path of the tmux route against the REAL Claude Code. Opt-in: NEO_REAL_CLAUDE=1. This file never prints, logs
// or copies the login user's API settings and never reads Claude's answers: it looks at screens (saved to files, never printed; an
// assertion message names the file), at the registry's status and at the user's own test words in the transcript. Prompts are a few
// words, the model is haiku, and nobody answers a dialog but this file's own Escape to cancel what it opened. What a screen taught
// is calibrated by hand afterwards: classifyScreen, the ENTER_SCRIPT footer markers, SLASH_SEND, PASTE_LINES.

const LIMIT = 120_000;

const io = (): TmuxIo => ({
	run: containerRun(),
	target: undefined,
	sleep,
	bufferName: () => randomBufferName(),
});

let current: RealClaude | undefined;

async function claude(): Promise<RealClaude> {
	const c = await startRealClaude(newId());
	current = c;
	return c;
}

const input = (c: RealClaude) => ({
	terminalId: c.id,
	session: { pid: c.pid, sessionId: c.sessionId, ...paneRefOf(c.id) },
	nowSeconds: Math.floor(Date.now() / 1000),
});

/** One look as the guard sees it: the raw screen (saved under `name`), the classification, the registry's status. */
async function looked(c: RealClaude, name: string) {
	const seen = await lookAt(io(), c.id, c.pid);
	if (!seen.ok) throw new Error(`look failed: ${seen.reason}`);
	const file = saveScreen(name, seen.look.screen);
	return {
		file,
		screen: seen.screen,
		status: seen.look.registry?.status,
		mode: seen.look.paneInMode,
	};
}

async function until<T>(
	what: string,
	probe: () => T | undefined | false,
	ms: number,
	every = 500,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const value = probe();
		if (value) return value;
		if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
		await sleep(every);
	}
}

const statusOf = (c: RealClaude) => String(realRegistry(c)?.status ?? "");

describe.skipIf(skipRealClaude)(
	"the tmux guard and send path with the real Claude Code",
	() => {
		beforeAll(async () => {
			prepareContainer();
			await assertThrowawayTmux();
		}, 10 * 60_000);

		afterEach(() => {
			if (current) stopRealClaude(current);
			current = undefined;
		});

		it(
			"an idle prompt with its placeholder reads as empty, and a plain message arrives as one prompt",
			async () => {
				const c = await claude();
				const idle = await looked(c, "idle");
				expect(idle.screen, `screen: ${idle.file}`).toEqual({
					kind: "prompt",
					draft: "",
					busy: false,
				});
				const text = "Reply with the single word ok.";
				const sent = await sendViaTmux(io(), { ...input(c), text });
				expect(sent, "the send").toMatchObject({ ok: true });
				await until(
					"the user message",
					() =>
						userTexts(realRecords(c)).some(
							(t) => deliveryText(t) === deliveryText(text),
						),
					30_000,
				);
				expect(
					userTexts(realRecords(c)).filter((t) => deliveryText(t) === text),
				).toHaveLength(1);
			},
			LIMIT,
		);

		it(
			"a multi-line message arrives as one prompt with its line breaks",
			async () => {
				const c = await claude();
				const text = "Reply with ok.\nThis is line two.\nThis is line three.";
				const sent = await sendViaTmux(io(), { ...input(c), text });
				const after = await looked(c, "multi-line");
				expect(sent, `the send (screen ${after.file})`).toMatchObject({
					ok: true,
				});
				await until(
					"the user message",
					() =>
						userTexts(realRecords(c)).some(
							(t) => deliveryText(t) === deliveryText(text),
						),
					30_000,
				);
				expect(
					userTexts(realRecords(c)).filter((t) => deliveryText(t) === text),
				).toHaveLength(1);
			},
			LIMIT,
		);

		it(
			"a pasted /command runs: a bare /cost opens the menu, the guard takes the highlighted /usage (cost), and the panel is the result",
			async () => {
				const c = await claude();
				const sent = await sendViaTmux(io(), { ...input(c), text: "/cost" });
				const after = await looked(c, "after-cost");
				expect(sent, `the send (screen ${after.file})`).toMatchObject({
					ok: true,
				});
				// a panel of Claude Code's own writes no transcript record (2.1.353): the registry says it is open
				await until(
					"the registry says a panel is open",
					() => realRegistry(c)?.waitingFor === "dialog open" || undefined,
					15_000,
					300,
				);
				expect(realRegistry(c)?.status).toBe("waiting");
				// nothing is pasted into the open panel, and the panel is read as one
				const refused = await sendViaTmux(io(), { ...input(c), text: "hello" });
				expect(refused, "a send into the open panel").toMatchObject({
					ok: false,
					reason: "panel-open",
					pasted: false,
				});
				const peek = await peekPane(io(), c.id, {
					pid: c.pid,
					...paneRefOf(c.id),
				});
				expect(peek.panel, `the peek (screen ${after.file})`).toBe(true);
				const closed = await closeOverlay(io(), { ...input(c), sum: peek.sum });
				expect(closed, `Close (screen ${after.file})`).toMatchObject({
					ok: true,
				});
				await until("idle again", () => statusOf(c) === "idle", 10_000, 300);
			},
			LIMIT,
		);

		it(
			"/clear: the registry keeps the pid and names the new session, and the next message lands in its transcript",
			async () => {
				const c = await claude();
				const first = "Reply with the single word ok.";
				expect(
					await sendViaTmux(io(), { ...input(c), text: first }),
				).toMatchObject({ ok: true });
				await until(
					"the first user message",
					() =>
						userTexts(realRecords(c)).some((t) => deliveryText(t) === first),
					30_000,
				);
				await until("idle", () => statusOf(c) === "idle", 60_000, 500);
				const cleared = await sendViaTmux(io(), {
					...input(c),
					text: "/clear",
				});
				const after = await looked(c, "after-clear");
				expect(cleared, `the send (screen ${after.file})`).toMatchObject({
					ok: true,
				});
				const next = await until(
					"the registry names a new session",
					() => {
						const id = String(realRegistry(c)?.sessionId ?? "");
						return id !== "" && id !== c.sessionId ? id : undefined;
					},
					20_000,
					300,
				);
				expect(Number(realRegistry(c)?.pid)).toBe(c.pid);
				await until("idle", () => statusOf(c) === "idle", 20_000, 300);
				const second = "Reply with the single word fine.";
				const sent = await sendViaTmux(io(), {
					terminalId: c.id,
					session: { pid: c.pid, sessionId: next, ...paneRefOf(c.id) },
					nowSeconds: Math.floor(Date.now() / 1000),
					text: second,
				});
				expect(sent, "the send into the new session").toMatchObject({
					ok: true,
				});
				await until(
					"the user message in the new transcript",
					() =>
						userTexts(realRecordsOfSession(c, next)).some(
							(t) => deliveryText(t) === second,
						),
					30_000,
				);
				// the old session's transcript did not get it
				expect(
					userTexts(realRecords(c)).some((t) => deliveryText(t) === second),
				).toBe(false);
			},
			LIMIT,
		);

		it(
			"a draft is refused and never touched",
			async () => {
				const c = await claude();
				keys(c.id, "-l", "half typed");
				await until(
					"the draft on the screen",
					() => screenOf(c.id).includes("half typed"),
					10_000,
					250,
				);
				const seen = await looked(c, "draft");
				expect(seen.screen, `screen: ${seen.file}`).toMatchObject({
					kind: "prompt",
					draft: "half typed",
				});
				const sent = await sendViaTmux(io(), { ...input(c), text: "hello" });
				expect(sent, "the send").toMatchObject({
					ok: false,
					reason: "composer-not-empty",
					pasted: false,
				});
				expect(screenOf(c.id)).toContain("half typed");
				expect(userTexts(realRecords(c))).toEqual([]);
			},
			LIMIT,
		);

		it(
			"an open permission dialog refuses the send and stays open",
			async () => {
				const c = await claude();
				keys(c.id, "-l", "Use the Bash tool to run: touch cv-send-dialog");
				await sleep(300);
				keys(c.id, "Enter");
				await until(
					"the registry says waiting",
					() => statusOf(c) === "waiting",
					60_000,
					500,
				);
				const seen = await looked(c, "dialog");
				expect(seen.screen.kind, `screen: ${seen.file}`).toBe("dialog");
				const enter = await containerRun()({
					script: ENTER_SCRIPT,
					args: [c.id, String(c.pid), "any"],
					timeoutMs: 10_000,
				});
				expect(
					enter.code,
					`Enter alone on a dialog (screen ${seen.file})`,
				).toBe(EXIT.VETO);
				const sent = await sendViaTmux(io(), { ...input(c), text: "hello" });
				expect(sent, "the send").toMatchObject({
					ok: false,
					reason: "waiting-for-answer",
					pasted: false,
				});
				await sleep(2_000);
				expect(statusOf(c)).toBe("waiting");
				expect(
					realRecords(c).some((r) =>
						JSON.stringify(r).includes('"tool_result"'),
					),
					"the tool must not have run",
				).toBe(false);
				keys(c.id, "Escape"); // the harness cancels what it opened
			},
			LIMIT,
		);

		it(
			"while Claude works a message is held and a command refused; Stop interrupts",
			async () => {
				const c = await claude();
				keys(c.id, "-l", "Use the Bash tool to run: sleep 8");
				await sleep(300);
				keys(c.id, "Enter");
				await until("busy", () => statusOf(c) === "busy", 60_000, 300);
				const seen = await looked(c, "busy");
				expect(
					seen.screen.kind === "busy" ||
						(seen.screen.kind === "prompt" && seen.screen.busy),
					`screen: ${seen.file}`,
				).toBe(true);
				const held = await sendViaTmux(io(), {
					...input(c),
					text: "and then reply ok",
				});
				expect(held, "held while busy").toMatchObject({
					ok: false,
					reason: "busy",
					pasted: false,
				});
				// the option to type while busy is recorded here: it is not the shipped behaviour
				const typed = await sendViaTmux(io(), {
					...input(c),
					text: "and then reply ok",
					whileBusy: "type",
				});
				expect(
					typed,
					"typed while busy (the option the owner did not choose)",
				).toMatchObject({ ok: true });
				await until(
					"an enqueue or the user message",
					() =>
						realRecords(c).some((r) => r.type === "queue-operation") ||
						userTexts(realRecords(c)).some((t) =>
							t.includes("and then reply ok"),
						),
					20_000,
				);
				const stopped = await stopViaTmux(io(), input(c));
				expect(stopped, "Stop").toMatchObject({ ok: true });
				await until(
					"an interrupt record",
					() =>
						realRecords(c).some((r) =>
							JSON.stringify(r).includes("[Request interrupted by user"),
						),
					10_000,
				);
				await until("idle again", () => statusOf(c) === "idle", 40_000, 500);
			},
			LIMIT,
		);

		it(
			"vim normal mode is refused: the footer says -- INSERT -- in insert mode and nothing in normal mode",
			async () => {
				// 2.1.353 has no /vim command: the mode is the key editorMode of ~/.claude.json, set before Claude starts
				setEditorMode("vim");
				try {
					const c = await claude();
					await until(
						"the insert footer",
						() => /--\s*INSERT\s*--/.test(screenOf(c.id)),
						15_000,
						300,
					);
					const insert = await looked(c, "vim-insert");
					expect(insert.screen, `screen: ${insert.file}`).toMatchObject({
						kind: "prompt",
					});
					keys(c.id, "Escape");
					await until(
						"the insert footer gone",
						() => !/--\s*INSERT\s*--/.test(screenOf(c.id)),
						10_000,
						300,
					);
					const seen = await looked(c, "vim-normal");
					expect(seen.screen.kind, `screen: ${seen.file}`).toBe("vim-normal");
					const sent = await sendViaTmux(io(), { ...input(c), text: "hello" });
					expect(sent, "the send").toMatchObject({
						ok: false,
						reason: "vim-normal",
						pasted: false,
					});
					expect(userTexts(realRecords(c))).toEqual([]);
				} finally {
					// the editor mode is saved in the login user's config: put it back
					setEditorMode(null);
				}
			},
			LIMIT,
		);

		it(
			"a menu of exactly one row: a pasted /reload-plug draws the one row /reload-plugins (a blocked command, highlighted), so Enter is not pressed and the text stays",
			async () => {
				const c = await claude();
				const sent = await sendViaTmux(io(), {
					...input(c),
					text: "/reload-plug",
				});
				const seen = await looked(c, "one-row-menu");
				expect(sent, `the send (screen ${seen.file})`).toMatchObject({
					ok: false,
					reason: "not-in-prompt",
					pasted: true,
				});
				expect(seen.screen, `screen: ${seen.file}`).toMatchObject({
					kind: "menu",
					draft: "/reload-plug",
					selected: ["reload-plugins"],
				});
				await sleep(1_500);
				// nothing ran: no command record, the box still holds the text, the registry is idle
				expect(
					realRecords(c).some((r) =>
						JSON.stringify(r).includes("<command-name>"),
					),
				).toBe(false);
				expect(statusOf(c)).toBe("idle");
				expect(screenOf(c.id)).toContain("/reload-plug");
				// measured on 2.1.353 (2026-12-19): /reload-plug, /ini, /doct, /ide and /sandb each draw ONE row; /reload-pl draws two
				const rows = screenOf(c.id)
					.split("\n")
					.filter(
						(l) => /^\s*[❯>]?\s*\/\S/.test(l) && !/^[❯>]\u00a0/.test(l.trim()),
					);
				expect(rows, "the menu has one row").toHaveLength(1);
			},
			LIMIT,
		);

		it(
			"an attachment: the path of a text file in a sentence arrives as text; a message of nothing but an image path becomes [Image #1], and Enter follows it",
			async () => {
				const c = await claude();
				const made = asLogin(
					`cd ${c.scratch} && echo 'a note' > note.txt && printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' | base64 -d > pic.png && cp pic.png 'my pic.png'`,
				);
				expect(made.status, made.err).toBe(0);
				// what the composer sends for a path that comes first: "Attached: " keeps it from being read as a command
				const text = `Attached: ${c.scratch}/note.txt reply with the single word ok.`;
				const first = await sendViaTmux(io(), { ...input(c), text });
				const afterText = await looked(c, "attach-text");
				expect(first, `the send (screen ${afterText.file})`).toMatchObject({
					ok: true,
				});
				await until(
					"the user message with the path",
					() =>
						userTexts(realRecords(c)).some(
							(t) => deliveryText(t) === deliveryText(text),
						),
					30_000,
				);
				await until("idle", () => statusOf(c) === "idle", 60_000, 500);
				// a message of nothing but an image path (quoted, as the composer writes a path with a space)
				const before = realRecords(c).filter((r) => r.type === "user").length;
				const image = `'${c.scratch}/my pic.png'`;
				const second = await sendViaTmux(io(), { ...input(c), text: image });
				const afterImage = await looked(c, "attach-image");
				expect(second, `the send (screen ${afterImage.file})`).toMatchObject({
					ok: true,
				});
				await until(
					"a user record with an image",
					() =>
						realRecords(c).filter(
							(r) =>
								r.type === "user" &&
								JSON.stringify(r).includes('"type":"image"'),
						).length > 0 &&
						realRecords(c).filter((r) => r.type === "user").length > before,
					30_000,
				);
			},
			LIMIT,
		);

		it(
			"an open slash menu is refused",
			async () => {
				const c = await claude();
				keys(c.id, "-l", "/co");
				await sleep(1_000);
				const seen = await looked(c, "menu");
				expect(seen.screen, `screen: ${seen.file}`).toMatchObject({
					kind: "menu",
					draft: "/co",
				});
				const sent = await sendViaTmux(io(), { ...input(c), text: "hello" });
				expect(sent, "the send").toMatchObject({
					ok: false,
					reason: "menu-open",
					pasted: false,
				});
			},
			LIMIT,
		);

		it(
			"a panel (/status) shows its screen and Close sends Escape only to it",
			async () => {
				const c = await claude();
				const sent = await sendViaTmux(io(), { ...input(c), text: "/status" });
				const shown = await looked(c, "after-status");
				expect(sent, `the send (screen ${shown.file})`).toMatchObject({
					ok: true,
				});
				await until(
					"the registry says a panel is open",
					() => realRegistry(c)?.waitingFor === "dialog open" || undefined,
					15_000,
					300,
				);
				const peek = await peekPane(io(), c.id, {
					pid: c.pid,
					...paneRefOf(c.id),
				});
				const overlay = saveScreen("overlay", peek.text);
				expect(peek.stable, `the panel is stable (screen ${overlay})`).toBe(
					true,
				);
				expect(peek.panel, `the peek (screen ${overlay})`).toBe(true);
				// the screen changed between the look and the click: nothing is pressed
				const stale = await closeOverlay(io(), {
					...input(c),
					sum: "1 1",
				});
				expect(
					stale,
					`Close with an old checksum (screen ${overlay})`,
				).toMatchObject({ ok: false, reason: "screen-changed" });
				expect(statusOf(c)).toBe("waiting");
				const closed = await closeOverlay(io(), { ...input(c), sum: peek.sum });
				expect(closed, `Close (screen ${overlay})`).toMatchObject({ ok: true });
				await until(
					"the prompt box back",
					() => classifyScreen(screenOf(c.id)).kind === "prompt",
					10_000,
					300,
				);
				await until("idle again", () => statusOf(c) === "idle", 10_000, 300);
				// no panel any more: Close presses nothing
				const none = await closeOverlay(io(), { ...input(c), sum: peek.sum });
				expect(none).toMatchObject({ ok: false, reason: "no-panel" });
			},
			LIMIT,
		);
	},
);
