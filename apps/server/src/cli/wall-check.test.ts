import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ComposeProject,
	type DockerDriver,
	type WallState,
	wallDeniedError,
} from "@neo/host";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { writeWallReport } from "../stacks/wall-report.js";
import { type CliIo, EXIT, runNeo } from "./neo.js";

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-cli-wall-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** A database with only what the command reads, as an older release left it. */
function database(
	stacks: { name: string; box?: string }[],
	withBox = true,
): string {
	const path = join(base, "neo.db");
	const db = new Database(path);
	db.exec(
		`CREATE TABLE stack (id TEXT, name TEXT, source TEXT${withBox ? ", box TEXT" : ""})`,
	);
	stacks.forEach((s, i) => {
		const row = [
			`abcdefghijk${"lmnopq"[i]}`,
			s.name,
			'{"kind":"inline"}',
			...(withBox ? [s.box ?? "local"] : []),
		];
		db.prepare(
			`INSERT INTO stack VALUES (${row.map(() => "?").join(",")})`,
		).run(...row);
		const dir = join(base, "projects", s.name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "compose.yaml"), "services:\n  web: {}\n");
	});
	db.close();
	return path;
}

async function run(o: {
	db: string;
	here?: WallState;
	server?: WallState;
	broken?: string[];
}) {
	const out: string[] = [];
	const err: string[] = [];
	const asked: string[] = [];
	const report = join(base, "report.json");
	if (o.server) writeWallReport(report, o.server, 0);
	const io = {
		out: (line: string) => out.push(line),
		err: (line: string) => err.push(line),
	} as unknown as CliIo;
	const docker = {
		wall: async () => o.here ?? { on: true },
		compose: {
			config: async (project: ComposeProject) => {
				asked.push(project.name);
				if (o.broken?.includes(project.name))
					throw wallDeniedError({ path: "/srv/x.env" });
				return { model: { services: { web: {} } }, warnings: [] };
			},
		},
	} as unknown as DockerDriver;
	const code = await runNeo(
		["docker", "wall-check"],
		{
			NEO_DB: o.db,
			NEO_STACKS_ROOT: join(base, "projects"),
			NEO_STACKS_STATE: join(base, "state"),
			NEO_WALL_REPORT: report,
		},
		io,
		() => 0,
		{ wallCheck: { docker, now: () => 3 * 60_000 } },
	);
	return { code, out, err, asked, text: out.join("\n") };
}

describe("neo docker wall-check", () => {
	test("says what it looks at, asks the running neod, and lists the stacks", async () => {
		const db = database([{ name: "blog" }, { name: "far", box: "box-2" }]);
		const before = readFileSync(db);
		const r = await run({ db, server: { on: true } });
		expect(r.code).toBe(EXIT.done);
		expect(r.text).toContain("This only reads");
		expect(r.text).toContain("neod runs in a unit of its own");
		expect(r.out).toContain("from this shell: yes");
		expect(r.out).toContain("neod itself:     yes (found 3 min ago)");
		expect(r.out).toContain("blog  ok");
		// a stack on another box is checked there
		expect(r.asked).toEqual(["blog"]);
		expect(readFileSync(db).equals(before)).toBe(true);
	});

	test("a stack the limit would stop ends it with a failure", async () => {
		const db = database([{ name: "blog" }, { name: "news" }], false);
		const r = await run({ db, broken: ["news"] });
		expect(r.code).toBe(EXIT.failed);
		expect(r.out).toContain("blog  ok");
		expect(r.out).toContain(
			`news  PROBLEM: ${wallDeniedError({ path: "/srv/x.env" }).message}`,
		);
		expect(r.text).toContain("neod itself:     it does not say");
	});

	test("what the shell may do is not what neod may do: its own answer counts", async () => {
		const r = await run({
			db: database([{ name: "blog" }]),
			server: { on: false, why: "sandbox" },
		});
		expect(r.code).toBe(EXIT.failed);
		expect(r.out).toContain("from this shell: yes");
		expect(r.text).toMatch(/neod itself: +no: the unit neod runs in/);
	});

	test("not possible here: said, failed, no stack asked; switched off: said, done", async () => {
		const db = database([{ name: "blog" }]);
		const cannot = await run({ db, here: { on: false, why: "kernel" } });
		expect(cannot.code).toBe(EXIT.failed);
		expect(cannot.text).toContain("from this shell: no: this server's kernel");
		expect(cannot.asked).toEqual([]);
		const off = await run({ db, here: { on: false, why: "off" } });
		expect(off.code).toBe(EXIT.done);
		expect(off.text).toContain("It is switched off");
		expect(off.asked).toEqual([]);
	});

	test("no database is an error, and none is made", async () => {
		const r = await run({ db: join(base, "nothing.db") });
		expect(r.code).toBe(EXIT.failed);
		expect(r.err.join("\n")).toContain("could not be read");
		expect(() => readFileSync(join(base, "nothing.db"))).toThrow();
	});
});
