import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { backupStack } from "../../db/schema.js";
import { bindProblem, checkBind, storedBinds } from "./binds.js";

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(process.cwd(), "node_modules", ".neo-b8-binds-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const env = (over: Partial<Parameters<typeof bindProblem>[1]> = {}) => ({
	denied: [] as string[],
	projectsRoot: join(base, "stacks"),
	roots: [base],
	...over,
});

describe("what a bind mount may be (server side)", () => {
	test("the shared rule is applied: system folders, places a backup never reads, outside the roots", () => {
		expect(bindProblem(base, env())).toMatch(/system folder/);
		expect(bindProblem("/etc/ssh", env())).toMatch(/outside the folders/);
		expect(
			bindProblem(join(base, "x"), env({ denied: [join(base, "x")] })),
		).toMatch(/never reads/);
		expect(bindProblem(join(base, "media"), env())).toBeNull();
	});

	test("another item's folder is refused: the stacks' project folders hold their secrets", () => {
		expect(bindProblem(join(base, "stacks", "other"), env())).toMatch(
			/project folders/,
		);
		expect(bindProblem(join(base, "stacks"), env())).toMatch(/project folders/);
		// a folder that holds the stacks' folder as a whole
		expect(
			bindProblem(join(base, "x"), env({ projectsRoot: join(base, "x", "s") })),
		).toMatch(/project folders/);
		expect(bindProblem(join(base, "stacksfoo"), env())).toBeNull();
	});

	test("a folder in the home is refused with the true reason: neod cannot read /home, it is not a missing folder", () => {
		for (const p of ["/home/user/Pictures", "/home/user", "/home"])
			expect(bindProblem(p, env()), p).toMatch(/cannot read \/home/);
		expect(bindProblem("/homework/x", env())).not.toMatch(/cannot read/);
	});

	test("the home stays refused on a real host (no given roots); only a test's own roots may lie below /home (a CI checkout does)", () => {
		const checkout = "/home/runner/work/neod/neod/node_modules/.rig";
		// a real host gives no roots: its fixed list is used, and nothing in /home is taken, a checkout's folder neither
		expect(
			bindProblem(`${checkout}/media`, {
				denied: [],
				projectsRoot: "/srv/stacks",
			}),
		).toMatch(/cannot read \/home/);
		// a test's folder below /home is its own root: the same rules apply inside it
		expect(
			bindProblem(`${checkout}/media`, env({ roots: [checkout] })),
		).toBeNull();
		expect(bindProblem(checkout, env({ roots: [checkout] }))).toMatch(
			/system folder/,
		);
		// every other place below /home stays refused, also next to the test's root
		expect(
			bindProblem("/home/runner/Pictures", env({ roots: [checkout] })),
		).toMatch(/cannot read \/home/);
	});
});

describe("neod's own places are refused by the same rule as the compose file's (RB3 I1)", () => {
	const keys = ["NEO_STACKS_STATE", "NEO_NOTES_DIR", "NEO_RESTIC_CACHE"];
	let before: (string | undefined)[];
	beforeEach(() => {
		before = keys.map((k) => process.env[k]);
	});
	afterEach(() =>
		keys.forEach((k, i) => {
			const v = before[i];
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}),
	);

	test("the state volume and the releases, whatever the allowed roots are", () => {
		const open = { roots: ["/srv", "/opt", "/home"] };
		for (const p of [
			"/srv/neo-state/binds/var/lib/neo",
			"/srv/neo-state/binds/root",
			"/srv/neo-state",
			"/opt/neo/releases/x",
		])
			expect(bindProblem(p, env(open)), p).toMatch(/never reads/);
	});

	test("a folder neo.env moved under an allowed root, and every folder above it", () => {
		process.env.NEO_STACKS_STATE = "/srv/data/neo/stacks";
		process.env.NEO_NOTES_DIR = "/srv/data/neo/notes";
		process.env.NEO_RESTIC_CACHE = "/opt/cache/restic";
		const open = { roots: ["/srv", "/opt"] };
		for (const p of [
			"/srv/data/neo/stacks",
			"/srv/data/neo/stacks/abc",
			"/srv/data/neo/notes/x",
			"/opt/cache/restic",
		])
			expect(bindProblem(p, env(open)), p).toMatch(/never reads/);
		// above a moved folder: cannot be bound whole
		for (const p of ["/srv/data/neo", "/srv/data", "/opt/cache"])
			expect(bindProblem(p, env(open)), p).toMatch(/never reads/);
		expect(bindProblem("/srv/data/photos", env(open))).toBeNull();
		expect(bindProblem("/srv/data/neo-photos", env(open))).toBeNull();
	});

	test("checkBind refuses them too, also where a link leads", async () => {
		const state = join(base, "state");
		mkdirSync(join(state, "binds"), { recursive: true });
		process.env.NEO_STACKS_STATE = state;
		await expect(checkBind(join(state, "binds"), env())).rejects.toThrow(
			/never reads/,
		);
		symlinkSync(state, join(base, "to-state"));
		await expect(checkBind(join(base, "to-state"), env())).rejects.toThrow(
			/leads into/,
		);
	});
});

describe("checkBind: where it really leads and what it is", () => {
	test("a folder and a regular file are told apart", async () => {
		mkdirSync(join(base, "dir"));
		writeFileSync(join(base, "file.txt"), "x");
		const dir = await checkBind(join(base, "dir"), env());
		expect(dir.file).toBe(false);
		const file = await checkBind(join(base, "file.txt"), env());
		expect(file.file).toBe(true);
	});

	test("a link that leads into a denied place is refused, one that stays inside is followed", async () => {
		mkdirSync(join(base, "dir"));
		mkdirSync(join(base, "secret"));
		symlinkSync(join(base, "secret"), join(base, "dir", "link"));
		symlinkSync(join(base, "secret"), join(base, "to-secret"));
		await expect(
			checkBind(
				join(base, "to-secret"),
				env({ denied: [join(base, "secret")] }),
			),
		).rejects.toThrow(/leads into/);
		const ok = await checkBind(join(base, "to-secret"), env());
		expect(ok.real).toContain("secret");
	});

	test("a link into another item's folder is refused too", async () => {
		mkdirSync(join(base, "stacks", "other"), { recursive: true });
		symlinkSync(join(base, "stacks", "other"), join(base, "sneaky"));
		await expect(checkBind(join(base, "sneaky"), env())).rejects.toThrow(
			/project folders/,
		);
	});

	test("a socket is not backed up", async () => {
		const sock = join(base, "s.sock");
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(sock, resolve));
		try {
			await expect(checkBind(sock, env())).rejects.toThrow(
				/neither a folder nor a regular file/,
			);
		} finally {
			server.close();
		}
	});

	test("a missing folder is refused when it must exist, and unknown otherwise", async () => {
		await expect(checkBind(join(base, "gone"), env())).rejects.toThrow(
			/does not exist/,
		);
		const fine = await checkBind(join(base, "gone"), env(), {
			mustExist: false,
		});
		expect(fine.file).toBeNull();
	});
});

describe("the stored switches", () => {
	test("only well-formed entries are read", () => {
		const db = openDb(":memory:");
		runMigrations(db);
		db.insert(backupStack)
			.values({
				stackId: "abc",
				config: {
					bindMounts: [
						{ source: "/srv/a", enabled: true },
						{ source: "/srv/b", enabled: false },
						{ source: 3, enabled: true },
						{ enabled: true },
					],
				},
				updatedAt: 1,
			})
			.run();
		expect(storedBinds(db, "abc")).toEqual([
			{ source: "/srv/a", enabled: true },
			{ source: "/srv/b", enabled: false },
		]);
		expect(storedBinds(db, "none")).toEqual([]);
	});
});
