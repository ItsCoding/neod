import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	KEEP_TYPES,
	scrubTranscript,
} from "../../apps/server/src/claude-view/fixtures/scrub.js";
import { parseLine } from "../../apps/server/src/claude-view/parse.js";
import {
	asLogin,
	assertThrowawayTmux,
	HOME,
	installRelease,
	launch,
	type Running,
	sleep,
} from "./claude-plugin-common.js";
import {
	keys,
	LIMIT,
	registryStatus,
	SCRATCH,
	say,
	startClaude,
	tmux,
	untilHistory,
	untilScreen,
} from "./claude-push-common.js";
import { removeNeo, run, skipRealHost } from "./helpers.js";

// ONLY IN A THROW-AWAY CONTAINER (see assertThrowawayTmux): this file runs Claude on tmux socket `neo` and kills that server at the
// end. The real Claude Code against the push and roster code, in the dev target. Opt-in: NEO_REAL_CLAUDE=1, run by whoever prepared a
// throw-away dev-target container. This file never prints, logs or copies
// the API settings of the login user, and never looks at what a transcript says.

const optedIn = process.env.NEO_REAL_CLAUDE === "1";
const remote = `/var/tmp/cv-push-${process.pid}`;
const SCRIPT = `${remote}/scenario.mjs`;
const PLUGIN = `${remote}/plugin-scenario.mjs`;

describe.skipIf(skipRealHost || !optedIn)(
	"push and roster against the real Claude Code",
	() => {
		beforeAll(async () => {
			await assertThrowawayTmux();
			installRelease(remote, [
				["tests/integration-real/claude-push-scenario.mjs", SCRIPT],
				["tests/integration-real/claude-plugin-scenario.mjs", PLUGIN],
			]);
			const v = await asLogin(
				"claude --version >/dev/null 2>&1 || ~/.local/bin/claude --version >/dev/null 2>&1",
			);
			if (v.status !== 0)
				throw new Error(
					"NEO_REAL_CLAUDE=1 needs Claude Code installed for the login user in this container (claude --version failed)",
				);
		}, 60 * 60_000);

		afterAll(async () => {
			await tmux("kill-server");
			await asLogin(`rm -rf ${HOME}/cv-scratch`);
			run(["rm", "-rf", remote]);
			removeNeo();
		});

		it(
			"Claude Code's folder for a cwd over 200 characters is found and read",
			async () => {
				const id = "cvlongpath";
				const cwd =
					`${HOME}/cv-scratch/${"cvlong-segment/".repeat(18)}`.replace(
						/\/$/,
						"",
					);
				await startClaude(id, cwd);
				await say(id, "reply with the word ok");
				await untilHistory(
					id,
					(t) => /^● ok\b/im.test(t),
					"the answer",
					60_000,
				);
				expect(await registryStatus(cwd, "idle", 30_000)).toBe(true);
				// the folder Claude Code made: its length and the last 12 characters (shape only)
				const listed = await asLogin(
					"ls \"$HOME/.claude/projects\" | awk '{ print length($0) }'",
				);
				const lengths = listed.out
					.split("\n")
					.filter(Boolean)
					.map(Number)
					.sort((a, b) => b - a);
				console.log(`project folder lengths: ${lengths.join(",")}`);
				const long = await asLogin(
					"ls \"$HOME/.claude/projects\" | awk 'length($0) > 200 { print substr($0, length($0) - 11) }'",
				);
				console.log(`long folder, last 12 characters: ${long.out.trim()}`);
				const probe = launch(SCRIPT, ["probe", id]);
				const result = (await probe.done) as {
					ok: boolean;
					transcript?: string;
				};
				expect(result.ok).toBe(true);
				expect(result.transcript).toMatch(
					/^\.claude\/projects\/[A-Za-z0-9-]{201,255}\/[0-9a-f-]{36}\.jsonl$/,
				);
				await sleep(100);
			},
			LIMIT,
		);

		it(
			"records a real session as a scrubbed fixture of its Claude Code version",
			async () => {
				const id = "cvrecord01";
				const cwd = `${SCRATCH}/record`;
				await startClaude(
					id,
					cwd,
					"--permission-mode default --allowedTools 'Bash(echo:*)'",
				);
				await say(
					id,
					"run the bash command: echo cv-record, then reply with the word done",
				);
				await untilHistory(
					id,
					(t) => /^● .*\bdone\b/im.test(t),
					"the answer",
					90_000,
				);
				expect(await registryStatus(cwd, "idle", 30_000)).toBe(true);
				const found = await (launch(SCRIPT, ["probe", id]).done as Promise<{
					ok: boolean;
					transcript?: string;
				}>);
				expect(found.ok).toBe(true);
				const read = (await launch(SCRIPT, ["read", found.transcript ?? ""])
					.done) as { ok: boolean; text: string };
				expect(read.ok).toBe(true);
				// The API settings of the login user are compared inside the container: every string value of them is looked for
				// in the transcript and only the number of hits is printed. The values never leave the container.
				const hits = await asLogin(
					`f="$HOME/${found.transcript}"; s="$HOME/.claude/settings.json"; if [ -f "$s" ]; then jq -r '.. | strings | select(length >= 8)' "$s" | while IFS= read -r v; do grep -qF -- "$v" "$f" && echo hit; done | wc -l; else echo 0; fi`,
				);
				expect(hits.out.trim()).toBe("0");
				const { jsonl, otherTypes } = scrubTranscript(read.text, {
					home: HOME,
					cwd,
					secrets: [],
				});
				const versions = new Set<string>();
				for (const line of jsonl.split("\n").filter(Boolean)) {
					const record = JSON.parse(line) as { type: string; version?: string };
					if (record.version) versions.add(record.version);
					const parsed = parseLine(line, "main");
					expect(parsed.skipped, record.type).not.toBe("bad-json");
					if ((KEEP_TYPES as readonly string[]).includes(record.type))
						expect(parsed.skipped, record.type).not.toBe("unknown-type");
				}
				expect(versions.size).toBe(1);
				const [version] = [...versions];
				console.log(
					`recorded version: ${version}; other record types: ${JSON.stringify(otherTypes)}; lines: ${jsonl.split("\n").filter(Boolean).length}`,
				);
				if (process.env.NEO_REAL_CLAUDE_RECORD === "1") {
					const dir = join(
						dirname(fileURLToPath(import.meta.url)),
						"../../apps/server/src/claude-view/fixtures/versions",
					);
					mkdirSync(dir, { recursive: true });
					writeFileSync(join(dir, `${version}.jsonl`), jsonl);
				}
			},
			LIMIT,
		);

		describe("push for Claude Code", () => {
			type Push = { kind: string; key: string; body: string; href: string };
			const pushesOf = (watch: Running): Push[] =>
				watch.lines
					.filter((l) => l.kind === "MSG" && "push" in l.value)
					.map((l) => l.value.push as Push);
			const eventsOf = (watch: Running) =>
				watch.lines
					.filter((l) => l.kind === "EVENT")
					.map((l) => l.value as { event: string; error: string | null });
			/** Waits until a push of this kind has come. */
			async function untilPush(
				watch: Running,
				kind: string,
				ms: number,
			): Promise<Push> {
				const end = Date.now() + ms;
				for (;;) {
					const found = pushesOf(watch).find((x) => x.kind === kind);
					if (found) return found;
					if (Date.now() > end)
						throw new Error(
							`no ${kind} push in ${ms} ms (got: ${pushesOf(watch)
								.map((x) => x.kind)
								.join(", ")})`,
						);
					await sleep(250);
				}
			}
			const withPlugin = async (on: boolean) => {
				const r = await launch(PLUGIN, [on ? "install" : "remove"]).done;
				if (on) expect(r.state).toBe("installed");
			};
			async function stopWatch(watch: Running | undefined, id: string) {
				watch?.go();
				await watch?.done.catch(() => {});
				watch?.kill();
				await tmux("kill-session", "-t", `=neo-${id}:`);
			}

			it.each([
				["without the plugin", false, "cvfinplain"],
				["with the plugin", true, "cvfinplug1"],
			])(
				"a finished turn gives one finished push (%s)",
				async (_label, plugin, id) => {
					await withPlugin(plugin);
					await startClaude(id, `${SCRATCH}/${id}`);
					const watch = launch(SCRIPT, [
						"notify",
						plugin ? "plugin" : "plain",
						id,
					]);
					try {
						await watch.at("watching");
						// let the loop see the idle prompt first: a first look only records
						await sleep(5_000);
						await say(
							id,
							"write an essay of about 1500 words about lighthouses, no headings",
						);
						const push = await untilPush(watch, "claude.finished", 60_000);
						expect(push.href).toBe(`/terminal/${id}?view=chat`);
						expect(push.key).toBe(`claude.finished:${id}`);
						expect(push.body).toMatch(/ is done after \d+( s| min)\.$/);
						expect(push.body).not.toMatch(/essay of about/);
						await sleep(6_000);
						expect(
							pushesOf(watch).filter((x) => x.kind === "claude.finished"),
						).toHaveLength(1);
					} finally {
						await stopWatch(watch, id);
					}
				},
				LIMIT,
			);

			it(
				"a permission dialog gives a waiting push that names a permission prompt",
				async () => {
					const id = "cvwaitdlg1";
					await withPlugin(true);
					await startClaude(id, `${SCRATCH}/${id}`);
					const watch = launch(SCRIPT, ["notify", "plugin", id]);
					try {
						await watch.at("watching");
						await sleep(5_000);
						await say(id, "run the bash command: touch cv-push-file");
						await untilScreen(
							id,
							(t) => /Do you want to proceed|Yes, and don|1\. Yes/i.test(t),
							"the permission dialog",
							60_000,
						);
						const push = await untilPush(watch, "claude.waiting", 40_000);
						expect(push.body).toMatch(/ shows a permission prompt\.$/);
						expect(push.href).toBe(`/terminal/${id}?view=chat`);
						await keys(id, "Escape");
					} finally {
						await stopWatch(watch, id);
					}
				},
				LIMIT,
			);

			it.each([
				["with the plugin", true, "cvfailplug"],
				["without the plugin", false, "cvfailpln1"],
			])(
				"an API error gives a failed push (%s)",
				async (_label, plugin, id) => {
					await withPlugin(plugin);
					// a closed port: Claude Code retries for a few seconds (so the loop sees the turn) and then ends on an API error
					await asLogin(
						`mkdir -p '${SCRATCH}/${id}/.claude' && echo '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:9","CLAUDE_CODE_MAX_RETRIES":"5"}}' > '${SCRATCH}/${id}/.claude/settings.local.json'`,
					);
					await startClaude(id, `${SCRATCH}/${id}`);
					const watch = launch(SCRIPT, [
						"notify",
						plugin ? "plugin" : "plain",
						id,
					]);
					try {
						await watch.at("watching");
						await sleep(5_000);
						await say(id, "hi");
						const push = await untilPush(watch, "claude.failed", 60_000);
						expect(push.href).toBe(`/terminal/${id}?view=chat`);
						// what the plugin and the transcript say about this error (names and codes only)
						console.log(
							`failed push body: ${push.body}; StopFailure error codes: ${JSON.stringify(
								eventsOf(watch)
									.filter((e) => e.event === "StopFailure")
									.map((e) => e.error),
							)}`,
						);
						const probe = (await launch(SCRIPT, ["probe", id]).done) as {
							transcript?: string;
						};
						const last = await asLogin(
							`tail -n 20 "$HOME/${probe.transcript}" | jq -rc 'select(.type == "assistant") | [(keys | join(",")), (.isApiErrorMessage // "-" | tostring), (.error // "-" | tostring)] | join(" | ")' | tail -n 1`,
						);
						console.log(
							`last assistant record keys | isApiErrorMessage | error: ${last.out.trim()}`,
						);
					} finally {
						await stopWatch(watch, id);
					}
				},
				LIMIT,
			);
		});
	},
);
