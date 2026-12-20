import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	parseRoster,
	ROSTER_SCRIPT,
	resolveRoster,
} from "../../apps/server/src/claude-view/roster.js";
import { assertThrowawayTmux } from "./claude-plugin-common.js";
import {
	asLogin,
	containerRun,
	newId,
	prepareContainer,
	startFake,
	stopFake,
} from "./claude-tmux-host.js";
import { skipRealHost } from "./helpers.js";

// The roster script (one ssh per machine) against a REAL sh and tmux in the dev target, with two fake Claude Code TUIs
// (harness/fake-tui.mjs, not the real Claude Code) in neo tmux sessions as the login user.

const LONG = "a".repeat(201);
const ids: string[] = [];

describe.skipIf(skipRealHost)("the roster script in the dev target", () => {
	beforeAll(async () => {
		prepareContainer();
		await assertThrowawayTmux();
	}, 10 * 60_000);

	afterAll(() => {
		for (const id of ids) stopFake(id);
		asLogin(`rm -rf "$HOME/.claude/projects/${LONG}"`);
	});

	it("the roster script lists both fake sessions, their registry entries and the long folder under the container's sh and tmux", async () => {
		const first = newId();
		const second = newId();
		ids.push(first, second);
		await startFake(first);
		await startFake(second);
		expect(asLogin(`mkdir -p "$HOME/.claude/projects/${LONG}"`).status).toBe(0);
		const out = await containerRun()({
			script: ROSTER_SCRIPT,
			timeoutMs: 20_000,
		});
		expect(out.code).toBe(0);
		const r = parseRoster(out.stdout);
		expect(r.complete).toBe(true);
		expect(resolveRoster(r, first)).toMatchObject({ ok: true });
		expect(resolveRoster(r, second)).toMatchObject({ ok: true });
		expect(r.long).toContain(LONG);
	});
});
