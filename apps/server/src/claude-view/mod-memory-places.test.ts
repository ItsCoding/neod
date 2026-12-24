// The table of commands: what each may send, on Linux and on macOS, with a home that is not the test runner's. The rule it
// holds: what is not known to stay inside a folder with a Yes, or in the few system places, gives the program's name only.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell commands as they are typed, not templates

import type { MemoryRow } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	claudeCode,
	computer,
	Neod,
	pass,
	SESSION,
	START,
	write,
} from "./mod-memory-harness.js";

/**
 * `full`: command and output; `line`: the command without it; `name`: the program's name only; `read`: a command that only
 * reads, kept as the files' names as every read is.
 */
type Sends = "full" | "line" | "name" | "read";
type Table = readonly (readonly [string, Sends])[];

const project = (home: string) => `${home}/work/app`;

/** What holds on both systems; `H` stands for the home folder. */
const BOTH: Table = [
	["ls", "full"],
	["ls src", "full"],
	["cat src/a.ts | head -20", "read"],
	["git status", "full"],
	["git log -p -3", "full"],
	["git diff HEAD~1 -- src", "full"],
	["pnpm test", "full"],
	["ls ~/work/app/src", "full"],
	['ls "$HOME/work/app/src"', "full"],
	["ls ${HOME}/work/app/src", "full"],
	["ls H/work/app/src", "full"],
	["cd src && ls && cat a.ts", "full"],
	["grep -rn TODO src", "read"],
	["grep -n 'a.*b' src/a.ts", "read"],
	["find src -name '*.ts'", "full"],
	["rg TODO src", "read"],
	["ls /usr/local/share", "full"],
	["wc -l src/a.ts 2>/dev/null", "full"],
	["echo done; echo $?", "full"],
	["git commit -m \"$(cat <<'EOF'\nfeat: x\n\nwhy\nEOF\n)\"", "full"],
	["[ -f src/a.ts ] && echo yes", "full"],
	["python3 src/tool.py --verbose", "full"],
	["bash -c 'ls src'", "full"],
	["curl -s 'https://example.com/api?x=1'", "full"],
	["test -d src; echo ok", "full"],
	["make build", "full"],
	["jq '.event.key' src/data.json", "full"],
	["go test ./internal/secrets/...", "full"],
	["sed -n '1,10p' src/a.ts", "read"],
	["awk '{print $1}' src/a.ts", "full"],
	["docker compose logs web", "full"],
	["ls /tmp/scratch", "full"],
	["cat /etc/hosts", "read"],
	["ls /etc", "line"],
	// the home folder, however it is written
	["ls ~", "name"],
	["ls '~'", "name"],
	['ls "$HOME"', "name"],
	["ls $HOME/work/clientx", "name"],
	['ls "$HOME/work/clientx"', "name"],
	['git -C "$HOME/work/clientx" log -p', "name"],
	['git -C "${HOME}/work/clientx" show HEAD:src/a.ts', "name"],
	["git -C ~/work/clientx log -p", "name"],
	["git -C ${HOME}/work/clientx log", "name"],
	["git -C H/work/clientx log", "name"],
	['diff -r "$HOME/work/clientx/src" src', "name"],
	// what cannot be known for certain
	["find \"$HOME\" -name '*.py' -exec cat {} +", "name"],
	["find . -name '.e*' -exec cat {} +", "name"],
	["find . -type f | xargs cat", "name"],
	["ls -a | xargs cat", "name"],
	["cat $CLIENT/a", "name"],
	['cat "$CLIENT/src/a"', "name"],
	["cd $CLIENT && git log -p", "name"],
	['git -C "$(cat where)" log', "name"],
	["cat `cat where`", "name"],
	["ls ~bob/work", "name"],
	["cat src/*.ts", "name"],
	["awk 1 .*", "name"],
	["awk 1 *", "name"],
	["awk 1 .en?", "name"],
	["cat {src,..}/a", "name"],
	['eval "cat ../clientx/a"', "name"],
	["python3 -c \"print(open('H' + '/work/clientx/a').read())\"", "name"],
	[
		"python3 -c \"import os; print(open(os.path.expanduser('~') + '/work/clientx/a').read())\"",
		"name",
	],
	["node -e 'require(1)'", "name"],
	["python3 - <<'EOF'\nprint(1)\nEOF", "name"],
	["echo x | sh", "name"],
	["cat <(ls src)", "name"],
	["awk 'BEGIN{while((getline l < ENVIRON[\"HOME\"])>0) print l}'", "name"],
	// another machine, a container, the system's own records
	["ssh host cat notes", "name"],
	["docker exec app ls", "name"],
	["docker logs other", "name"],
	["journalctl -u neo", "name"],
	["crontab -l", "name"],
	// outside, by any way
	["ls ../clientx", "name"],
	["cd .. && ls", "name"],
	["ls ..", "name"],
	["cat ~/work/app/config.local", "read"],
	["awk 1 ./config.local", "name"],
	["ls linked", "name"],
	["ls ~/work/app/linked", "name"],
	["ls /srv/other", "name"],
	["tar -cO . | strings", "name"],
	// a repository inside the project that was never asked about
	["git -C vendor/clientx log -p", "name"],
	["git -C ~/work/app/vendor/clientx log", "name"],
	['git -C "$HOME/work/app/vendor/clientx" log', "name"],
	["cat vendor/clientx/a.ts", "name"],
	["grep -r KEY .", "name"],
	["rg KEY", "name"],
	["find . -name '*.ts'", "name"],
	["grep -r KEY vendor", "name"],
	// a walk that follows links goes where they lead
	["grep -R TODO lib", "name"],
	["grep -r TODO lib", "read"],
	// the temporary folder can hold checkouts below the one named
	["find /tmp -type f -exec head {} +", "name"],
	["grep -r x /tmp/scratch", "name"],
];

const SYSTEMS: readonly { system: string; home: string; table: Table }[] = [
	{
		system: "Linux",
		home: "/home/user",
		table: [
			["ls /home/user", "name"],
			["ls /home/bob/work", "name"],
			["ls /var/log", "name"],
		],
	},
	{
		system: "macOS",
		home: "/Users/user",
		table: [
			["ls /Users/user", "name"],
			["ls /Users/bob/work", "name"],
			["ls ~/Library", "name"],
			["ls /private/tmp/scratch", "full"],
			["cat /private/etc/hosts", "read"],
		],
	},
];

let serial = 0;
const uuid = () =>
	`dddddddd-0000-4000-8000-${String(++serial).padStart(12, "0")}`;

/** Runs every command of the table in one session of a project with a Yes; what neod got of each. */
async function run(home: string, table: Table) {
	const root = project(home);
	const pc = computer();
	pc.env = { HOME: home };
	pc.root = root;
	pc.dir = `${home}/.claude/projects/-work-app`;
	for (const file of [
		`${root}/src/a.ts`,
		`${root}/src/tool.py`,
		`${root}/src/data.json`,
		`${root}/.env`,
		`${root}/lib/x.ts`,
		`${root}/vendor/clientx/.git/HEAD`,
		`${root}/vendor/clientx/a.ts`,
		`${home}/work/clientx/.git/HEAD`,
		`${home}/work/clientx/src/a.ts`,
		`${home}/Library/x`,
		"/srv/other/a",
		"/usr/local/share/x",
		"/etc/hosts",
		"/private/etc/hosts",
		"/tmp/scratch/x",
		"/private/tmp/scratch/x",
		"/var/log/x",
		"/home/bob/work/x",
		"/Users/bob/work/x",
	])
		write(pc, file, "x");
	pc.links.set(`${root}/config.local`, `${root}/.env`);
	pc.links.set(`${root}/linked`, "/srv/other");
	pc.links.set(`${root}/lib/out`, "/srv/other");

	const cases = table.map(([written, sends], index) => {
		const command = written.replaceAll("H/", `${home}/`);
		const id = `t${index}`;
		const call = uuid();
		const at = START + 30_000 + index * 2;
		const base = { cwd: root, sessionId: SESSION, isSidechain: false };
		return {
			command: command.replaceAll("'H'", `'${home}'`),
			sends,
			call,
			mark: `OUT-${index}-END`,
			rows: (text: string) => [
				{
					...base,
					type: "assistant",
					uuid: call,
					timestamp: new Date(at).toISOString(),
					message: {
						id: `msg_${index}`,
						role: "assistant",
						content: [
							{ type: "tool_use", id, name: "Bash", input: { command: text } },
						],
					},
				},
				{
					...base,
					type: "user",
					uuid: uuid(),
					timestamp: new Date(at + 1).toISOString(),
					message: {
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: id,
								content: `OUT-${index}-END`,
							},
						],
					},
					toolUseResult: { stdout: `OUT-${index}-END`, stderr: "" },
				},
			],
		};
	});
	write(
		pc,
		`${pc.dir}/${SESSION}.jsonl`,
		cases
			.flatMap((c) => c.rows(c.command))
			.map((r) => `${JSON.stringify(r)}\n`)
			.join(""),
		START,
	);
	pc.replies = ["Yes"];
	const neod = new Neod();
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	await pass(pc, 600_000);
	expect(neod.refused).toEqual([]);
	const got = neod.all();
	const bytes = neod.bytes();
	const sent = (c: (typeof cases)[number]): Sends | "nothing" => {
		const row: MemoryRow | undefined = got.find((r) =>
			r.uuid.startsWith(c.call),
		);
		if (!row) return "nothing";
		if (bytes.includes(c.mark)) return "full";
		if (row.kind === "read") return "read";
		return row.kind === "command" && row.text.includes(" ") ? "line" : "name";
	};
	return cases.map((c) => [c.command, sent(c)] as const);
}

describe("what a command may send", () => {
	for (const { system, home, table } of SYSTEMS)
		it(`on ${system}, with the home ${home}`, async () => {
			const all: Table = [...BOTH, ...table];
			expect(all.length).toBeGreaterThanOrEqual(60);
			const want = all.map(
				([command, sends]) =>
					[
						command.replaceAll("H/", `${home}/`).replaceAll("'H'", `'${home}'`),
						sends,
					] as const,
			);
			const got = await run(home, all);
			const wrong = got.filter(([, sends], i) => sends !== want[i]?.[1]);
			expect(wrong.map(([c, s]) => `${s}: ${c}`)).toEqual([]);
		}, 60_000);
});
