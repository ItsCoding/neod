import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	asLogin,
	HOME,
	installRelease,
	LOGIN,
	launch,
	MARKET,
	NODE,
	type Running,
	STATE,
	STUB,
	STUB_FIRST_LINES,
	sleep,
} from "./claude-plugin-common.js";
import { removeNeo, run, skipRealHost } from "./helpers.js";

// The mod bridge on the real-host dev target: neo's install writes the mod's config next to the plugin, the mod's poll goes
// through a real sshd's second reverse forward to neo's per-machine unix socket (never a TCP port), a message the sender queues
// comes back in the next poll, and a killed forward is replaced. The poll is made by claude-bridge-client.mjs, which does what
// the mod does; the mod itself is in claude-mod-send.real-claude.test.ts (the real Claude Code, opt-in). Never the real CLI here:
// the stub claude of claude-plugin.test.ts, and the tests that need the stub are skipped when a real claude is installed.

const remote = `/var/tmp/cv-bridge-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const CLIENT = `${remote}/client.mjs`;
const TUI = `${remote}/fake-tui.mjs`;
const TUI_LOG = `${remote}/tui.log`;
const HOOK = `${remote}/neo-event.sh`;
const DB = `/tmp/neo-cv-bridge-${process.pid}.db`;
const TERMINAL = "abcdefghij";
const FAKE_SESSION = "00000000-0000-4000-8000-000000000001";
const CLIENT_ID = "00000000-0000-4000-8000-0000000000c1";

const tmux = (...args: string[]) =>
	asLogin(`tmux -L neo ${args.map((a) => `'${a}'`).join(" ")}`);

let realClaude = false;
let link: Running | undefined;

interface Poll {
	status: number;
	body: { v?: number; messages?: Record<string, unknown>[] } | null;
}

/** One poll of the mod's client, as the login user. */
async function poll(flags = ""): Promise<Poll> {
	const r = await asLogin(`${NODE} ${CLIENT} ${FAKE_SESSION} ${flags}`);
	return JSON.parse(r.out.trim().split("\n").pop() ?? "{}") as Poll;
}

/** Polls until neo answers 200 (the forward may need a moment) or the time is up. */
async function pollUntilOk(ms: number, flags = ""): Promise<Poll> {
	const end = Date.now() + ms;
	for (;;) {
		const answer = await poll(flags);
		if (answer.status === 200 || Date.now() > end) return answer;
		await sleep(500);
	}
}

const events = () => link?.lines.filter((l) => l.kind === "EVENT") ?? [];
async function until<T>(
	find: () => T | undefined,
	ms: number,
	what: string,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const found = find();
		if (found !== undefined) return found;
		if (Date.now() > end) throw new Error(`never saw: ${what}`);
		await sleep(100);
	}
}
const sendsEvent = (state: string) =>
	events().find(
		(e) =>
			e.value.type === "sends" &&
			(e.value.sends as { state: string }[]).some((s) => s.state === state),
	);

describe.skipIf(skipRealHost)("the bridge on the dev target", () => {
	beforeAll(async () => {
		installRelease(remote, [
			["tests/integration-real/claude-bridge-scenario.mjs", SCRIPT],
			["tests/integration-real/claude-bridge-client.mjs", CLIENT],
			["apps/server/src/claude-view/harness/fake-tui.mjs", TUI],
			["apps/server/src/claude-view/plugin/hooks/neo-event.sh", HOOK],
		]);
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
		link?.kill();
		await tmux("kill-server");
		await asLogin(
			[
				`grep -l '${FAKE_SESSION}' "$HOME"/.claude/sessions/*.json 2>/dev/null | xargs -r rm -f`,
				`rm -rf "$HOME/.config/neo/claude-marketplace" "$HOME/.config/neo/claude-bridge.json" "$HOME/.local/state/neo/claude"`,
				`if head -n 2 "$HOME/.local/bin/claude" 2>/dev/null | grep -q '^# neo-cv stub$'; then`,
				`rm -f "$HOME/.local/bin/claude" "$HOME/claude-calls.log" "$HOME/.claude-market-known"`,
				`rm -rf "$HOME/.claude/plugins/cache/neo-os" "$HOME/.claude/plugins/installed_plugins.json"`,
				`[ -f "$HOME/.claude-cv-settings" ] && rm -f "$HOME/.claude/settings.json" "$HOME/.claude-cv-settings"`,
				"fi",
			].join("\n"),
		);
		run(["rm", "-rf", remote, DB, `${DB}-wal`, `${DB}-shm`]);
		removeNeo();
	});

	it("install writes the bridge config next to the plugin, 600, with the mod in the plugin", async (ctx) => {
		if (realClaude)
			return ctx.skip("a real claude is installed in this container");
		const r = await launch(SCRIPT, ["install", DB]).done;
		expect(r.failure).toBeNull();
		expect(r.state).toBe("installed");
		expect(r.bridge).toBe("configured");
		const files = await asLogin(
			[
				`stat -c '%a' "$HOME/.config/neo/claude-bridge.json"`,
				`stat -c '%a' "$HOME/.config/neo"`,
				`test -f ${MARKET}/neo/hooks/register.ts && echo mod-there`,
				`grep -c '"modules"' ${MARKET}/neo/hooks/hooks.json`,
				// the token is a secret: only its presence and shape are looked at, never printed
				`grep -c '"token": *"[A-Za-z0-9_-]\\{20,\\}"' "$HOME/.config/neo/claude-bridge.json"`,
			].join("; "),
		);
		const out = files.out.split("\n");
		expect(out[0]).toBe("600");
		expect(out[1]).toBe("700");
		expect(out[2]).toBe("mod-there");
		expect(Number(out[3])).toBeGreaterThan(0);
		expect(Number(out[4])).toBe(1);
	}, 120_000);

	it("the mod's socket on the machine reaches neo through the link, with the machine's token only", async (ctx) => {
		if (realClaude)
			return ctx.skip("a real claude is installed in this container");
		await tmux("kill-server");
		await asLogin(`: >${TUI_LOG}`);
		const made = await asLogin(
			`tmux -L neo -f /usr/share/neo/tmux.conf new-session -d -x 100 -y 30 -s neo-${TERMINAL} "FAKE_TUI_LOG=${TUI_LOG} FAKE_TUI_SESSION=${FAKE_SESSION} ${NODE} ${TUI}"`,
		);
		expect(made.status, made.err).toBe(0);
		link = launch(SCRIPT, ["link", TERMINAL, DB]);
		await link.at("linked", 90_000);
		link.go();
		// sshd makes the socket for the login user; neo's own side is a private unix socket, no TCP
		const answer = await pollUntilOk(60_000);
		expect(answer.status).toBe(200);
		expect(answer.body).toEqual({ v: 1, messages: [] });
		const sock = await asLogin(`stat -c '%U %a' ${STATE}/bridge.sock`);
		expect(sock.out.trim()).toBe(`${LOGIN} 600`);
		// the viewer of the chat now sees a mod
		const status = await until(
			() =>
				events().find(
					(e) =>
						e.value.type === "status" &&
						(e.value.sender as { kind: string }).kind === "mod",
				),
			15_000,
			"a status with sender mod",
		);
		expect(status.value.sender).toMatchObject({ kind: "mod", paused: false });
		// another token opens nothing
		const wrong = await poll("--token wrong-token-wrong-token-wrong");
		expect(wrong.status).toBe(401);
		const none = await asLogin(
			`curl -s -o /dev/null -w '%{http_code}' --unix-socket ${STATE}/bridge.sock http://x/claude-bridge/poll -X POST -d '{}'`,
		);
		expect(none.out.trim()).toBe("401");
		// a path that is not the poll has no answer
		const other = await asLogin(
			`curl -s -o /dev/null -w '%{http_code}' --unix-socket ${STATE}/bridge.sock http://x/ `,
		);
		expect(other.out.trim()).toBe("404");
	}, 180_000);

	it("a message queued by the sender arrives in the next poll and its ack settles it", async (ctx) => {
		if (realClaude || !link) return ctx.skip("the link scenario did not run");
		link.write(JSON.stringify({ arm: true }));
		link.write(
			JSON.stringify({
				send: { kind: "prompt", text: "hello", clientId: CLIENT_ID },
			}),
		);
		const answered = await until(
			() => events().find((e) => e.value.answered === "send"),
			10_000,
			"the send answer",
		);
		expect(answered.value.refused).toBeUndefined();
		const id = answered.value.id as string;
		await sendsEvent("queued");
		const next = await poll();
		expect(next.body?.messages).toEqual([
			expect.objectContaining({ id, kind: "prompt", text: "hello" }),
		]);
		const acked = await poll(`--ack '[{"id":"${id}","outcome":"submitted"}]'`);
		expect(acked.body?.messages).toEqual([]);
		await until(() => sendsEvent("submitted"), 10_000, "a submitted send");
		// a second poll never offers it again
		expect((await poll()).body?.messages).toEqual([]);
	}, 120_000);

	it("a killed bridge forward is replaced and polls work again", async (ctx) => {
		if (realClaude || !link) return ctx.skip("the link scenario did not run");
		// neo has two ssh -R now (events and bridge); both are killed, the link opens them again
		run(["pkill", "-KILL", "-u", "neo", "-f", "--", "ssh .*-R "]);
		const down = Date.now() + 10_000;
		for (;;) {
			if ((await poll()).status !== 200 || Date.now() > down) break;
			await sleep(200);
		}
		// within 35 s the client is answered again: the stale socket did not block the new forward
		const again = await pollUntilOk(35_000);
		expect(again.status).toBe(200);
		expect(again.body?.v).toBe(1);
		const sock = await asLogin(`stat -c '%U %a' ${STATE}/bridge.sock`);
		expect(sock.out.trim()).toBe(`${LOGIN} 600`);
	}, 120_000);

	it("remove takes the bridge config away", async (ctx) => {
		if (realClaude)
			return ctx.skip("a real claude is installed in this container");
		link?.write(JSON.stringify({ end: true }));
		await link?.done.catch(() => {});
		link = undefined;
		const r = await launch(SCRIPT, ["remove", DB]).done;
		expect(r.state).toBe("not-installed");
		const after = await asLogin(
			`[ -e "$HOME/.config/neo/claude-bridge.json" ] && echo config-left; [ -e ${HOME}/.config/neo/claude-marketplace ] && echo market-left; true`,
		);
		expect(after.out).not.toContain("left");
	}, 120_000);
});
