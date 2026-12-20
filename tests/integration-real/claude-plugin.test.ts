import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	asLogin,
	fireHook,
	hookInput,
	INSTALLED_HOOK,
	installRelease,
	LOGIN,
	launch,
	MARKET,
	type Running,
	STATE,
	STUB,
	STUB_FIRST_LINES,
	sleep,
} from "./claude-plugin-common.js";
import { removeNeo, run, skipRealHost } from "./helpers.js";

// The plugin on the real-host dev target: neo installs the plugin through a stub `claude` (never the real CLI), the hook's
// events travel over a real sshd's reverse forward to neo's EventHub, a killed forward is replaced, and "Load into running
// sessions" types into a fake TUI (harness/fake-tui.mjs) only when its prompt is empty. The real Claude Code is in
// claude-plugin.real-claude.test.ts. The scenario (claude-plugin-scenario.mjs) runs as neo with the installed app's own code.

const remote = `/var/tmp/cv-plugin-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const HOOK = `${remote}/neo-event.sh`;
const TUI = `${remote}/fake-tui.mjs`;
const TUI_LOG = `${remote}/tui.log`;
const NODE = "/opt/neo/node/bin/node";
const TERMINAL = "abcdefghij";
const FAKE_SESSION = "00000000-0000-4000-8000-000000000001";
const SID1 = "11111111-1111-4111-8111-000000000001";
const SID2 = "11111111-1111-4111-8111-000000000002";
const SID3 = "11111111-1111-4111-8111-000000000003";
const tmux = (...args: string[]) =>
	asLogin(`tmux -L neo ${args.map((a) => `'${a}'`).join(" ")}`);

/** A claude other than the stub is in the container (a real one): the tests that need the stub are skipped. */
let realClaude = false;
let events: Running | undefined;

async function logHas(text: string): Promise<boolean> {
	return (await asLogin(`grep -cF -- '${text}' ${TUI_LOG}`)).out.trim() !== "0";
}
async function count(pattern: string): Promise<number> {
	const r = await asLogin(`grep -c -- '${pattern}' ${TUI_LOG} || true`);
	return Number(r.out.trim() || "0");
}
async function screen(): Promise<string> {
	return (await tmux("capture-pane", "-p", "-t", `=neo-${TERMINAL}:`)).out;
}
async function untilScreen(text: string, ms = 10_000): Promise<void> {
	const end = Date.now() + ms;
	for (;;) {
		if ((await screen()).includes(text)) return;
		if (Date.now() > end) throw new Error(`the fake TUI never showed ${text}`);
		await sleep(100);
	}
}

describe.skipIf(skipRealHost)("the neo plugin on the dev target", () => {
	beforeAll(async () => {
		installRelease(remote, [
			["tests/integration-real/claude-plugin-scenario.mjs", SCRIPT],
			["apps/server/src/claude-view/harness/fake-tui.mjs", TUI],
			["apps/server/src/claude-view/plugin/hooks/neo-event.sh", HOOK],
		]);

		// Another claude than ours: a real one. Nothing of it is touched.
		const found = await asLogin(
			'c=$(command -v claude 2>/dev/null); [ -n "$c" ] || { [ -e "$HOME/.local/bin/claude" ] && c="$HOME/.local/bin/claude"; }; echo "$c"',
		);
		const path = found.out.trim();
		if (path) {
			const first = await asLogin(`head -n 2 -- '${path}'`);
			realClaude = first.out.trimEnd() !== STUB_FIRST_LINES;
		}
		if (!realClaude) {
			const w = await asLogin(
				`mkdir -p "$HOME/.local/bin" && cat >"$HOME/.local/bin/claude" <<'STUB_END'\n${STUB}STUB_END\nchmod 755 "$HOME/.local/bin/claude"`,
			);
			expect(w.status, w.err).toBe(0);
		}
	}, 60 * 60_000);

	afterAll(async () => {
		events?.kill();
		await tmux("kill-server");
		await asLogin(
			[
				// the fake TUI's registry entry
				`grep -l '${FAKE_SESSION}' "$HOME"/.claude/sessions/*.json 2>/dev/null | xargs -r rm -f`,
				`rm -rf "$HOME/.config/neo/claude-marketplace" "$HOME/.local/state/neo/claude"`,
				// the stub and what it made, only when it is ours
				`if head -n 2 "$HOME/.local/bin/claude" 2>/dev/null | grep -q '^# neo-cv stub$'; then`,
				`rm -f "$HOME/.local/bin/claude" "$HOME/claude-calls.log" "$HOME/.claude-market-known"`,
				`rm -rf "$HOME/.claude/plugins/cache/neo-os" "$HOME/.claude/plugins/installed_plugins.json"`,
				`[ -f "$HOME/.claude-cv-settings" ] && rm -f "$HOME/.claude/settings.json" "$HOME/.claude-cv-settings"`,
				"fi",
			].join("\n"),
		);
		run(["rm", "-rf", remote]);
		removeNeo();
	});

	it("installs through the claude CLI with neo's files and reads it back as installed", async (ctx) => {
		if (realClaude)
			return ctx.skip("a real claude is installed in this container");
		const r = await launch(SCRIPT, ["install"]).done;
		expect(r.failure).toBeNull();
		expect(r.state).toBe("installed");
		const files = await asLogin(
			`stat -c '%a' ${INSTALLED_HOOK}; cmp ${INSTALLED_HOOK} ${HOOK} && echo same; cat "$HOME/claude-calls.log"`,
		);
		const out = files.out.split("\n");
		expect(out[0]).toBe("755");
		expect(out[1]).toBe("same");
		expect(files.out).toContain("plugin marketplace add");
		expect(files.out).toContain("plugin install neo@neo-os");
	});

	it("the machine's socket is made by sshd for the login user, 0600, and carries the hook's line to neo within a second", async () => {
		events = launch(SCRIPT, ["events"]);
		await events.at("linked", 90_000);
		const sock = await asLogin(`stat -c '%U %a' ${STATE}/events.sock`);
		expect(sock.out.trim()).toBe(`${LOGIN} 600`);
		const { start } = await fireHook(
			HOOK,
			hookInput("PermissionRequest", SID1),
		);
		events.go();
		await events.at("first", 30_000);
		const first = events.lines.find(
			(l) => l.kind === "EVENT" && l.value.session === SID1,
		);
		expect(first?.value.event).toBe("PermissionRequest");
		expect(Number(first?.value.at) - start).toBeLessThan(1_000);
	});

	it("a killed forward is replaced and events go to the spool in between", async () => {
		if (!events) throw new Error("the events scenario did not start");
		// neo's ssh -R is the only ssh of the scenario right now. Killed from outside: sshd may leave its socket behind.
		run(["pkill", "-KILL", "-u", "neo", "-f", "--", "ssh .*-R "]);
		// Wait until sshd let go of the socket (a connect is refused or the file is gone). The hook does not depend on this
		// any more (it spools unless neo answers ok), but the test then looks at the case it is about, not at a race.
		const gone = Date.now() + 8_000;
		for (;;) {
			const c = await asLogin(
				`[ -S ${STATE}/events.sock ] || exit 1; perl -MIO::Socket::UNIX -e 'exit(IO::Socket::UNIX->new(Peer => $ARGV[0]) ? 0 : 1)' ${STATE}/events.sock`,
			);
			if (c.status !== 0 || Date.now() > gone) break;
			await sleep(100);
		}
		const { out } = await fireHook(
			HOOK,
			hookInput("PermissionRequest", SID2),
			`cat ${STATE}/events.jsonl ${STATE}/events.reading.jsonl 2>/dev/null`,
		);
		// the hook could not reach neo: the line is in the spool (neo's next drain is up to 2 s away)
		expect(out).toContain(SID2);
		events.go();
		await events.at("relinked", 90_000);
		// the stale socket did not block the new forward: this one goes through it, at once, and leaves no spool behind
		const third = await fireHook(
			HOOK,
			hookInput("PermissionRequest", SID3),
			`cat ${STATE}/events.jsonl 2>/dev/null | wc -c`,
		);
		expect(Number(third.out.trim())).toBe(0);
		events.go();
		const r = await events.done;
		expect(r.second, JSON.stringify(r)).toBe(true);
		expect(r.wentDown, JSON.stringify(r)).toBe(true);
		expect(r.relinked, JSON.stringify(r)).toBe(true);
		expect(r.third, JSON.stringify(r)).toBe(true);
		expect(r.transportAfter).toBe("socket");
		const seen = r.events as { session: string; at: number }[];
		expect(seen.map((e) => e.session)).toEqual(
			expect.arrayContaining([SID1, SID2, SID3]),
		);
		const arrived = seen.find((e) => e.session === SID3);
		expect(
			(arrived?.at ?? Number.POSITIVE_INFINITY) - third.start,
		).toBeLessThan(1_000);
		events = undefined;
	}, 120_000);

	it("Load pastes /reload-plugins into a fake TUI with an empty prompt and never into one with a draft", async () => {
		await tmux("kill-server");
		await asLogin(`: >${TUI_LOG}`);
		const made = await asLogin(
			`tmux -L neo -f /usr/share/neo/tmux.conf new-session -d -x 100 -y 30 -s neo-${TERMINAL} "FAKE_TUI_LOG=${TUI_LOG} FAKE_TUI_SESSION=${FAKE_SESSION} ${NODE} ${TUI}"`,
		);
		expect(made.status, made.err).toBe(0);
		// the fake draws like Claude Code: the empty prompt shows a dim placeholder, a draft shows after "❯" and a no-break space
		await untilScreen("status=idle");

		const sent = await launch(SCRIPT, ["reload", TERMINAL]).done;
		expect(sent).toEqual({ id: TERMINAL, outcome: "sent" });
		// the text arrived as one bracketed paste, then Enter
		expect(await logHas('"ev":"paste","text":"/reload-plugins"')).toBe(true);
		expect(await logHas("\\u001b[200~")).toBe(true);
		expect(await logHas("\\u001b[201~")).toBe(true);
		expect(await logHas('"raw":"\\r"')).toBe(true);
		const record = await asLogin(`cat ${STATE}/reloaded`);
		expect(record.out.trim()).toBe(FAKE_SESSION);
		const pastes = await count('"ev":"paste"');
		expect(pastes).toBe(1);

		// the fake TUI works for 1.5 s on what it was given, then waits again
		await untilScreen("status=idle", 10_000);
		await tmux("send-keys", "-t", `=neo-${TERMINAL}:`, "-l", "hello");
		await untilScreen("hello");
		const draft = await launch(SCRIPT, ["reload", TERMINAL]).done;
		expect(draft.outcome).toBe("draft");
		expect(await count('"ev":"paste"')).toBe(pastes);

		// an open dialog: the registry says waiting
		await tmux(
			"send-keys",
			"-t",
			`=neo-${TERMINAL}:`,
			"BSpace",
			"BSpace",
			"BSpace",
			"BSpace",
			"BSpace",
		);
		await tmux("send-keys", "-t", `=neo-${TERMINAL}:`, "-l", "!dialog");
		await tmux("send-keys", "-t", `=neo-${TERMINAL}:`, "Enter");
		await untilScreen("Do you want to proceed?");
		const waiting = await launch(SCRIPT, ["reload", TERMINAL]).done;
		expect(waiting.outcome).toBe("waiting");
		expect(await count('"ev":"paste"')).toBe(pastes);
		await tmux("send-keys", "-t", `=neo-${TERMINAL}:`, "Escape");
	}, 120_000);

	it("remove takes the plugin out and leaves no files", async (ctx) => {
		if (realClaude)
			return ctx.skip("a real claude is installed in this container");
		const r = await launch(SCRIPT, ["remove"]).done;
		expect(r.state).toBe("not-installed");
		const after = await asLogin(
			`[ -e ${MARKET} ] && echo market-left; [ -e ${STATE}/events.jsonl ] && echo spool-left; cat "$HOME/claude-calls.log"`,
		);
		expect(after.out).not.toContain("left");
		expect(after.out).toContain("plugin uninstall neo@neo-os");
		expect(after.out).toContain("plugin marketplace remove neo-os");
	});
});
