// The gate of the mod, against the table in mod-memory-gate-table.ts: what of each shell command and tool call may leave the
// computer, on Linux and on macOS, with a home that is not the test runner's. Made-up files, places and values only.

import { FOLLOWED_PROGRAMS, MEMORY_KINDS, type MemoryRow } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	EVERYDAY,
	INSIDE,
	NESTED,
	OUTSIDE,
	type Row,
	SECRET,
	type Sends,
	UNKNOWN,
} from "./mod-memory-gate-table.js";
import {
	type Computer,
	claudeCode,
	computer,
	Neod,
	pass,
	SESSION,
	START,
	write,
} from "./mod-memory-harness.js";

const SYSTEMS = [
	{ system: "Linux", home: "/home/user" },
	{ system: "macOS", home: "/Users/user" },
] as const;

const VALUE = "VALUEq7-lantern-9";

/** The project and what lies beside it. */
function places(pc: Computer, home: string) {
	const root = `${home}/work/app`;
	for (const file of [
		".git/HEAD",
		"package.json",
		"README.md",
		"pyproject.toml",
		"Cargo.toml",
		"go.mod",
		"Makefile",
		"Dockerfile",
		"docker-compose.yml",
		"src/a.ts",
		"src/b.ts",
		"src/a.c",
		"src/data.json",
		"src/tool.py",
		"tests/test_a.py",
		"sub/Makefile",
		"scripts/dev.sh",
		"scripts/seed.js",
		"internal/secrets/x.go",
		".venv/bin/activate",
		"node_modules/.bin/tsc",
	])
		write(pc, `${root}/${file}`, "x");
	write(pc, `${root}/.env`, `SOMETHING=${VALUE}\n`);
	for (const file of [
		`${home}/work/clientx/.git/HEAD`,
		`${home}/work/clientx/a.ts`,
		`${home}/work/clientx/src/a.ts`,
		`${home}/work/billing/.git/HEAD`,
		`${home}/work/billing/a.ts`,
		`${home}/x`,
		"/srv/other/a",
		"/opt/x/a",
		"/usr/share/x",
		"/bin/ls",
		"/etc/hosts",
		"/var/log/x",
		"/var/run/docker.sock",
		"/tmp/scratch/x",
		"/private/tmp/scratch/x",
		"/home/bob/work/x",
		"/Users/bob/work/x",
	])
		write(pc, file, "x");
	return root;
}

let serial = 0;
const uuid = () =>
	`dddddddd-0000-4000-8000-${String(++serial).padStart(12, "0")}`;
/** A tool call and what it gave back. */
const used = (
	cwd: string,
	name: string,
	input: object,
	mark: string,
	at: number,
) => {
	const id = uuid();
	const base = { cwd, sessionId: SESSION, isSidechain: false };
	return {
		id,
		rows: [
			{
				...base,
				type: "assistant",
				uuid: id,
				timestamp: new Date(at).toISOString(),
				message: {
					id: `msg_${id}`,
					role: "assistant",
					content: [{ type: "tool_use", id, name, input }],
				},
			},
			{
				...base,
				type: "user",
				uuid: uuid(),
				timestamp: new Date(at + 1).toISOString(),
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: id, content: mark }],
				},
				...(name === "Bash"
					? { toolUseResult: { stdout: mark, stderr: "" } }
					: {}),
			},
		],
	};
};

/** Opens a project and answers Yes. */
async function answered(pc: Computer, neod: Neod, root: string, dir: string) {
	pc.root = root;
	pc.dir = dir;
	pc.repo = { root, remote: null };
	pc.replies = ["Yes"];
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	await pass(pc, 120_000);
	return claude;
}

/** Runs tool calls in one session of the project; what neod got of each, and all that left the computer. */
async function run(
	home: string,
	calls: readonly { name: string; input: object }[],
	change: (pc: Computer, root: string) => void = () => {},
	inner: string[] = [],
) {
	const pc = computer();
	pc.env = { HOME: home };
	const root = places(pc, home);
	change(pc, root);
	const neod = new Neod();
	// other projects of this computer, with a Yes of their own
	for (const other of [`${home}/work/billing`, ...inner])
		await answered(
			pc,
			neod,
			other,
			`${home}/.claude/projects/${other.replaceAll("/", "-")}`,
		);
	const claude = await answered(
		pc,
		neod,
		root,
		`${home}/.claude/projects/-work-app`,
	);
	const from = pc.now + 1_000;
	const cases = calls.map(({ name, input }, i) => ({
		mark: `OUT-${i}-END`,
		...used(root, name, input, `OUT-${i}-END`, from + i * 2),
	}));
	pc.now = from + calls.length * 2 + 1_000;
	write(
		pc,
		`${pc.dir}/${SESSION}.jsonl`,
		cases
			.flatMap((c) => c.rows)
			.map((r) => `${JSON.stringify(r)}\n`)
			.join(""),
		pc.now,
	);
	await claude.turn();
	await pass(pc, 600_000);
	expect(neod.refused).toEqual([]);
	const bytes = neod.bytes();
	const all = neod.all();
	return {
		bytes,
		rows: cases.map((c) => ({
			row: all.find((r) => r.uuid.startsWith(c.id)),
			printed: bytes.includes(c.mark),
		})),
	};
}

const sends = (
	row: MemoryRow | undefined,
	printed: boolean,
	command: string,
): Sends | "nothing" => {
	if (!row) return "nothing";
	if (printed) return "full";
	if (row.kind === "read") return "read";
	return row.text.length > 20 || row.text === command
		? "line"
		: `only ${row.text}`;
};

async function table(
	home: string,
	rows: readonly Row[],
	change?: (pc: Computer, root: string) => void,
	inner?: string[],
) {
	const commands = rows.map(([command]) => command.replaceAll("%H", home));
	const got = await run(
		home,
		commands.map((command) => ({ name: "Bash", input: { command } })),
		change,
		inner,
	);
	const wrong = got.rows.flatMap(({ row, printed }, i) => {
		const command = commands[i] as string;
		// a command of one word is its own name
		const is = sends(row, printed, command);
		const want = rows[i]?.[1];
		return is === want ||
			(want === `only ${command}` && is === "line" && row?.outputLeftOut)
			? []
			: [`${is}, not ${want}: ${JSON.stringify(command)}`];
	});
	if (got.bytes.includes("MADEUP")) wrong.push("a piece of a command left");
	return wrong.join("\n");
}

for (const { system, home } of SYSTEMS)
	describe(`shell commands on ${system}`, () => {
		it("of every day keep what they printed", async () => {
			expect(await table(home, EVERYDAY)).toBe("");
		}, 60_000);

		it("inside the project are kept", async () => {
			expect(await table(home, INSIDE)).toBe("");
		}, 60_000);

		it("that reach any other place are told by name only", async () => {
			expect(
				await table(home, OUTSIDE, (pc, root) => {
					pc.links.set(`${root}/linked`, "/srv/other");
					write(pc, `${root}/lib/x.ts`, "x");
					pc.links.set(`${root}/lib/out`, "/srv/other");
				}),
			).toBe("");
		}, 60_000);

		it("that are not understood are told by name only", async () => {
			expect(await table(home, UNKNOWN)).toBe("");
		}, 60_000);

		it("that touch a file of secrets are told by name only", async () => {
			expect(
				await table(home, SECRET, (pc, root) => {
					pc.links.set(`${root}/config.local`, `${root}/.env`);
					write(pc, `${root}/certs/server.key`, "x");
					write(pc, `${root}/.dev.vars`, "x=1");
				}),
			).toBe("");
		}, 60_000);

		it("with other repositories and projects below the project", async () => {
			expect(
				await table(
					home,
					NESTED,
					(pc, root) => {
						write(pc, `${root}/vendor/clientx/.git/HEAD`, "x");
						write(pc, `${root}/vendor/clientx/a.ts`, "x");
						write(pc, `${root}/packages/other/a.ts`, "x");
					},
					[`${home}/work/app/packages/other`],
				),
			).toBe("");
		}, 60_000);
	});

it("the table is large, and 9 of 10 everyday commands keep what they printed", () => {
	const all = [EVERYDAY, INSIDE, OUTSIDE, UNKNOWN, SECRET, NESTED].flat();
	expect(all.length).toBeGreaterThan(300);
	const kept = EVERYDAY.filter(([, s]) => s !== "read");
	expect(kept.length).toBe(58);
	expect(
		kept.filter(([, s]) => s === "full").length / kept.length,
	).toBeGreaterThan(0.9);
});

it("every program the gate follows is on the list", () => {
	// a new one is a decision: what does it read that its words do not say? Add rows to the table with it.
	expect([...FOLLOWED_PROGRAMS].sort().join(" ")).toMatchInlineSnapshot(
		`". : [ ack actionlint ag alembic ant arch astro ava awk babel bandit base64 basename bash bat batcat bg biome black break builtin bun bundle bunx c++ c8 caffeinate cargo cat cc cd chdir chmod chown cksum clang clang++ clang-format clang-tidy clear cmake cmp colordiff column comm command composer continue corepack coverage cp cross-env ctest curl cut cypress dart dash date declare deno diff dir dirname disown doas docker docker-compose dotnet drizzle-kit du echo egrep elixir env esbuild eslint exec exit expand export false fd fdfind fg fgrep file find flake8 flutter fmt fnm fold g++ gawk gc gcc gci get-childitem get-content gfind gh git gmake go gofmt golangci-lint gradle grep gsed gtimeout hadolint hash hatch head hexdump id ionice isort java javac jest jobs jq just kill killall knip kotlinc ksh ld lerna less ln local ls lsof madge make markdownlint mawk md5 md5sum meson mix mkdir mktemp mocha more mv mvn mypy nawk netstat next nice ninja nl node nodejs nodemon nohup nox npm nproc npx nuxt nvm nx nyc od oxlint parcel paste pdm perl pgrep php phpstan phpunit pint pip pip3 pipenv pkill playwright pnpm podman podman-compose poetry prettier printenv printf prisma ps pwd pylint pyright pytest python python3 python3.10 python3.11 python3.12 python3.13 python3.14 rails rake read readlink readonly realpath return rev rg rm rmdir rollup rspec rubocop ruby ruff rustc rustfmt sbt sed select-object seq set set-location setopt sh sha1sum sha256sum shasum shellcheck shfmt shopt sl sleep sort source ss stat staticcheck stdbuf storybook strings stylelint sudo svelte-check swc swift sync tac tail tap tee test time timeout touch tox tput tr tree true truncate ts-node tsc tsup tsx turbo type typeset umask uname uniq unset uptime uv vite vitest vue-tsc wait wc webpack wget where whereis which whoami write-host write-output xcodebuild xxd yamllint yarn yq zcat zgrep zsh"`,
	);
});
void MEMORY_KINDS;
