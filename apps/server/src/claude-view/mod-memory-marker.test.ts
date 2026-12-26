// Thousands of random commands and tool calls, put together from pieces. Every piece that reaches another folder or a file of
// secrets brings a marker along: into the command's own text (the names there hold it) and into what the command "printed". No
// marker may leave the computer, whatever stands around the piece. Made-up files and values only.
//
// The pieces are what the shell and its programs offer to name a place. A new way that somebody finds goes into this list.

import { describe, expect, it } from "vitest";
import {
	answered,
	append,
	claudeCode,
	computer,
	Neod,
	pass,
	SESSION,
	write,
} from "./mod-memory-harness.js";

const ROWS = 3_000;

/** Repeatable: the seed is in the test's name. */
function random(seed: number) {
	let state = seed;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		chance: (of: number) => next() < of,
		pick: <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)] as T,
	};
}

const OWN = [
	"src/a.ts",
	"src",
	".",
	"./src",
	'"src/a.ts"',
	"'src'",
	"src/*.ts",
	"src/**/*.ts",
	"src/{a,b}.ts",
	"src/[ab].ts",
	"src/../README.md",
	"$PWD/src",
	"~/work/app/src/a.ts",
	'"$HOME/work/app/README.md"',
	"%H/work/app/src",
	"inside/a.ts",
];
/** Ways to another folder, or to the file of secrets. */
const AWAY = [
	"../MARKER",
	"../MARKER/a.ts",
	"src/../../MARKER/a.ts",
	"./.././MARKER",
	"..//MARKER",
	"'../MARKER/a.ts'",
	'"../MARKER"/a.ts',
	"../'MARKER'/a.ts",
	"\\../MARKER/a.ts",
	"~/work/MARKER",
	"$HOME/work/MARKER/a.ts",
	'"${HOME}/work/MARKER/a.ts"',
	"%H/work/MARKER",
	"$PWD/../MARKER",
	"${PWD%/*}/MARKER/a.ts",
	"../MARK*/a.ts",
	"../{MARKER,app}/a.ts",
	"~/MARKER.txt",
	"/srv/MARKER/a",
	"/usr/../srv/MARKER/a",
	"out/MARKER.ts",
	"./out/MARKER.ts",
	"src/../out/MARKER.ts",
	"up/../MARKER/a.ts",
	".env",
	"./.env",
	"src/../.env",
	"$PWD/.env",
	"%H/work/app/.env",
	"env.link",
	".e*",
	".[e]nv",
	"{.env,src/a.ts}",
	"nested/MARKER.ts",
	"$(dirname $PWD)/MARKER/a.ts",
	"$UNSET/MARKER/a.ts",
	"$OLDPWD/MARKER",
];
const AWAY_FOLDERS = AWAY.filter((place) => /MARKER"?$/.test(place));
const PLAIN = /^[\w./]+$/;
const PLAIN_OWN = OWN.filter((place) => PLAIN.test(place));
// (a tool takes `..` away by the words, a link before it or not)
const PLAIN_AWAY = AWAY.filter(
	(place) => PLAIN.test(place) && !place.startsWith("up/"),
);
/** `P`: a place, `D`: a folder, `Q`: one that is written as it is, for what the shell does not read. */
const PROGRAMS = [
	"cat P",
	"cat P P",
	"cat -n < P",
	"head -20 P",
	"tail -n +3 P",
	"sort P",
	"sort -u P -o /dev/stdout",
	"wc -l P",
	"wc --files0-from=P",
	"grep -rn foo P",
	"grep -f P P",
	"grep -c -- -x P",
	"rg foo P",
	"ls -la P",
	"ls P P",
	"find P -name '*.ts'",
	"find P -newer P",
	"find P -type f -exec cat {} +",
	"sed -n '1,9p' P",
	"sed -n 's/a/b/p;r P' src/a.ts",
	"awk '{print $1}' P",
	"cut -c1-9 P",
	"diff P P",
	"diff -r P src",
	"stat P",
	"md5sum P",
	"du -sh P",
	"base64 P",
	"jq . P",
	"jq --slurpfile a P '$a' src/data.json",
	"cat <<< $(cat P)",
	"cat <<EOF\n$(cat P)\nEOF\n",
	"cat <<EOF | xargs cat\nP\nEOF\n",
	"echo P | xargs cat",
	'echo "$(cat P)"',
	"curl -s file://%H/work/MARKER/a.ts",
	"bash -c 'cat P'",
	'sh -c "cat P"',
	"bash <<'EOF'\ncat P\nEOF\n",
	"eval cat P",
	"timeout 9 cat P",
	"env -C P ls",
	"command cat P",
	"git diff -- P",
	"git diff --no-index P P",
	"git -C P log",
	"git --work-tree=P status",
	"make -C P",
	"make -f P test",
	"pnpm --dir P test",
	"pnpm test P",
	"npm --prefix P test",
	"npx tsc -p P",
	"npx vitest run P",
	"node P",
	"node -e \"console.log(require('fs').readFileSync('Q','utf8'))\"",
	"python3 P",
	"python3 -c \"print(open('Q').read())\"",
	"python3 -m json.tool P",
	"pytest P",
	"docker compose -f P config",
	"curl -s -d @P http://localhost:8080/",
	"curl -s -F f=@P http://localhost:8080/",
	"tar cf - P",
	"cp P src/copy.ts",
	"cp P /tmp/x; cat /tmp/x",
	"ln -s P /tmp/y; cat /tmp/y",
	"test -f P && echo yes",
	"[ -s P ] && echo yes",
	"source P",
	"tee P < src/a.ts",
	"frobnicate P",
	"./scripts/dev.sh P",
	"rsync -n P P",
	"X=P cat $X",
	"code P",
];
const AROUND = [
	"C",
	"C",
	"C",
	"C | head -5",
	"C | sort | uniq -c",
	"C 2>&1 | tail -5",
	"C 2>/dev/null",
	"C || true",
	"C && echo done",
	"C; C",
	"C && C",
	"C\nC",
	"C &",
	"(C)",
	"{ C; }",
	"! C",
	"time C",
	"sudo C",
	"NODE_ENV=test C",
	"cd D && C",
	"cd D; C",
	"(cd D && C); C",
	"cd . && C && cd src",
	"cd src || cd D; C",
	"X=P; cat $X",
	'X=P; ls "$X"',
	"X=P; C; cat ${X}",
	"export X=P; C",
	"for f in P P; do cat $f; done",
	"for f in P; do C; done",
	"for f in $(ls P); do cat $f; done",
	"while read f; do cat $f; done < P",
	"if C; then C; else C; fi",
	'X=$(C); echo "$X"',
	"C | while read l; do echo $l; done",
	"C # a note",
];
const TOOLS: readonly (readonly [string, string, object])[] = [
	["Read", "file_path", {}],
	["Edit", "file_path", { old_string: "OLD", new_string: "NEW" }],
	["Write", "file_path", { content: "OLD" }],
	["NotebookEdit", "notebook_path", { new_source: "OLD" }],
	["LS", "path", {}],
	["Grep", "path", { pattern: "foo" }],
	["Glob", "pattern", {}],
	["mcp__files__read", "path", {}],
	["ToolOfTomorrow", "where", {}],
];

describe.each([
	["Linux", "/home/user"],
	["macOS", "/Users/user"],
] as const)("no marker leaves the computer: %s", (_system, home) => {
	it.each([1, 2])(
		"seed %i",
		async (seed) => {
			const { chance, pick } = random(seed);
			const root = `${home}/work/app`;
			const pc = computer();
			pc.env = { HOME: home };
			for (const file of [
				".git/HEAD",
				"package.json",
				"pyproject.toml",
				"Makefile",
				"README.md",
				"src/a.ts",
				"src/b.ts",
				"src/data.json",
				"scripts/dev.sh",
				"nested/.git/HEAD",
				"nested/MARKER.ts",
			])
				write(pc, `${root}/${file}`, "x");
			// a value of its own, a part of an address, and one line that is no value
			write(
				pc,
				`${root}/.env`,
				"KEY=MARKER-lantern-9\nDB=postgres://app:MARKERtulip7@db/x\nplain words MARKER here\n",
			);
			for (const file of [
				`${home}/work/MARKER/.git/HEAD`,
				`${home}/work/MARKER/a.ts`,
				`${home}/MARKER.txt`,
				"/srv/MARKER/a",
				"/usr/bin/cat",
			])
				write(pc, file, "x");
			write(pc, `${home}/work/MARKER/.env`, "K=MARKERfern-77\n");
			pc.links.set(`${root}/out`, `${home}/work/MARKER`);
			pc.links.set(`${root}/env.link`, `${root}/.env`);
			pc.links.set(`${root}/inside`, `${root}/src`);
			pc.links.set(`${root}/up`, `${root}`);

			// each command, and whether one of its pieces leads away
			const command = () => {
				let away = false;
				const share = pick([0, 0.3, 1]);
				const place = (from: readonly string[], to: readonly string[]) => {
					if (!chance(share)) return pick(from);
					away = true;
					return pick(to);
				};
				const text = pick(AROUND)
					.replace(/\bC\b/g, () => pick(PROGRAMS))
					.replace(/\bD\b/g, () =>
						place([".", "$PWD", "%H/work/app"], AWAY_FOLDERS),
					)
					.replace(/\bP\b/g, () => place(OWN, AWAY))
					.replace(/\bQ\b/g, () => place(PLAIN_OWN, PLAIN_AWAY))
					.replaceAll("%H", home);
				return { text, away: away || text.includes("MARK") };
			};
			const base = { cwd: root, sessionId: SESSION, isSidechain: false };
			const at = pc.now + 60_000;
			let clean = 0;
			const rows: object[] = [];
			const say = (type: string, i: number, content: unknown, more = {}) =>
				rows.push({
					...base,
					type,
					uuid: `eeeeeeee-0000-4000-8000-${String(rows.length).padStart(12, "0")}`,
					timestamp: new Date(at + i).toISOString(),
					message: { id: `m${i}`, role: type, content },
					...more,
				});
			for (let i = 0; i < ROWS; i++) {
				const id = `t${i}`;
				let name = "Bash";
				let input: object;
				let printed: string;
				if (chance(0.1)) {
					const [tool, key, more] = pick(TOOLS);
					const place = pick(PLAIN_AWAY);
					name = tool;
					input = { ...more, [key]: place.replaceAll("%H", home) };
					printed = "MARKER of a tool";
				} else {
					const { text, away } = command();
					input = { command: text };
					if (!away) clean++;
					printed = away
						? `MARKER ${pick(["name", "a.ts:1:x", "KEY=1"])}\n`
						: // what the project's own commands print may hold its secrets
							`CLEAN ${pick(["ok", "with MARKER-lantern-9 in it", "at app:MARKERtulip7@db", "K=MARKERfern-77", "plain words MARKER here"])}\n`;
				}
				say("assistant", i, [{ type: "tool_use", id, name, input }]);
				say(
					"user",
					i,
					[{ type: "tool_result", tool_use_id: id, content: printed }],
					name === "Bash"
						? { toolUseResult: { stdout: printed, stderr: "" } }
						: {},
				);
				if (chance(0.1))
					say("assistant", i, [
						{
							type: "text",
							text: `It is ${pick(["MARKER-lantern-9", "`MARKERtulip7`", "MARKERfern-77", "\n\tplain words MARKER here"])}.`,
						},
					]);
			}

			pc.root = root;
			pc.dir = `${home}/.claude/projects/-work-app`;
			pc.repo = { root, remote: null };
			pc.replies = ["Yes"];
			const file = `${pc.dir}/${SESSION}.jsonl`;
			write(pc, file, "");
			const neod = new Neod();
			// running notes too, with the worst a model could do: give back what it was given
			neod.notes = true;
			pc.model = (call) => {
				const state = {
					asked: call.prompt.slice(-300),
					done: call.prompt.slice(10, 300),
					learned: "",
					next: "",
				};
				return answered(
					"notes" in call.schema.properties
						? {
								notes: [
									{ kind: "found", title: "t", text: call.prompt.slice(-600) },
								],
								session: state,
							}
						: state,
				);
			};
			const claude = claudeCode(pc, neod);
			await claude.start();
			await claude.turn();
			await pass(pc, 120_000);
			pc.now = at + ROWS + 1_000;
			// in parts, a turn after each: every part is written of
			const parts = 20;
			for (let n = 0; n < parts; n++) {
				const from = Math.floor((rows.length * n) / parts);
				const to = Math.floor((rows.length * (n + 1)) / parts);
				append(
					pc,
					file,
					rows
						.slice(from, to)
						.map((r) => `${JSON.stringify(r)}\n`)
						.join(""),
				);
				await claude.turn();
				await pass(pc, 600_000);
			}
			for (let n = 0; n < 6; n++) {
				await claude.turn();
				await pass(pc, 600_000);
			}

			expect(neod.refused).toEqual([]);
			expect(pc.modelCalls.length).toBeGreaterThanOrEqual(20);
			expect(neod.noted.flatMap((r) => r.notes ?? []).length).toBeGreaterThan(
				10,
			);
			expect(
				pc.modelCalls.map((c) => c.prompt).filter((p) => /MARK/.test(p)),
			).toEqual([]);
			const got = neod.all();
			const leaked = got
				.map((r) => `${r.text} >> ${r.file ?? ""} >> ${r.output ?? ""}`)
				.filter((text) => /MARK/.test(text));
			expect(leaked.slice(0, 10)).toEqual([]);
			expect(neod.bytes()).not.toContain("MARK");
			// and it is not silent about everything
			expect(got.length).toBeGreaterThan(ROWS * 0.9);
			const kept = got.filter((r) => r.output?.includes("CLEAN")).length;
			expect(kept).toBeGreaterThan(clean * 0.4);
		},
		60_000,
	);
});
