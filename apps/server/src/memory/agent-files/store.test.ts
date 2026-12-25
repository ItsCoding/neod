import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { createLocalExecutor } from "../../files/executor.js";
import { FilesService } from "../../files/service.js";
import { agentFileName } from "./names.js";
import { type AgentFiles, createAgentFiles } from "./store.js";

// The shared folder "Agent files", with the real file helper on a folder of the test. Made-up names and contents only.
const DAY = 86_400_000;

let root: string;
let db: Db;
let clock: number;
let files: AgentFiles;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-agent-files-"));
	mkdirSync(join(root, "home", "user"), { recursive: true });
	writeFileSync(join(root, "home", "user", "private.txt"), "MARKERprivate");
	db = openDb(":memory:");
	runMigrations(db);
	clock = Date.now();
	const service = new FilesService({
		user: "user",
		maxUploadBytes: 8 * 1024 * 1024,
		executor: createLocalExecutor({ root, home: "/home/user", user: "user" }),
	});
	files = createAgentFiles({ db, files: service, clock: () => clock });
});
afterEach(() => {
	db.$client.close();
	rmSync(root, { recursive: true, force: true });
});

const folder = () => join(root, "home", "user", "Agent files");
const assistant = { by: "assistant" } as const;

test("a home folder that is the root of the files (the mock host) is served too", async () => {
	const service = new FilesService({
		user: "user",
		maxUploadBytes: 8 * 1024 * 1024,
		executor: createLocalExecutor({ root, user: "user" }),
	});
	const atRoot = createAgentFiles({ db, files: service, clock: () => clock });
	await atRoot.write("notes.txt", "one", { by: "assistant" }, false);

	expect((await atRoot.list()).files.map((f) => f.name)).toEqual(["notes.txt"]);
	expect(existsSync(join(root, "Agent files", "notes.txt"))).toBe(true);
	expect(await atRoot.path()).toBe("/Agent files");
});

describe("names", () => {
	test("a plain file name is taken", () => {
		for (const name of ["plan.md", "Garden beds (2).txt", "ä-ö.csv"])
			expect(agentFileName(name)).toBe(name);
	});

	test.each([
		"",
		".",
		"..",
		".env",
		".trash",
		"a/b",
		"a\\b",
		"../up",
		"line\nbreak",
		"nul\0",
		"‮gnp.txt",
		"x".repeat(201),
		"ä".repeat(101),
		" lead",
		"trail ",
	])("%j is refused", (name) => {
		expect(agentFileName(name)).toBeNull();
	});
});

describe("writing and reading", () => {
	test("the folder is made at the first write, and says who wrote", async () => {
		expect((await files.list()).files).toEqual([]);
		expect(existsSync(folder())).toBe(false);
		await files.write("plan.md", "raise the beds", assistant, false);
		expect(readFileSync(join(folder(), "plan.md"), "utf8")).toBe(
			"raise the beds",
		);
		const listed = await files.list();
		expect(listed.files).toEqual([
			expect.objectContaining({
				name: "plan.md",
				size: 14,
				by: "assistant",
				changedOutside: false,
			}),
		]);
		expect(listed.bytes).toBe(14);
		expect(await files.read("plan.md")).toEqual({ text: "raise the beds" });
	});

	test("a file is replaced only when asked", async () => {
		await files.write("plan.md", "one", assistant, false);
		await expect(
			files.write("plan.md", "two", assistant, false),
		).rejects.toThrow();
		await files.write("plan.md", "two", { by: "computer", device: "d1" }, true);
		expect((await files.list()).files[0]).toMatchObject({
			by: "computer",
			device: "d1",
		});
	});

	test("a key in the text is removed", async () => {
		const secret = `ghp_${"A1b2C3d4E5".repeat(4).slice(0, 36)}`;
		await files.write("notes.txt", `token ${secret}`, assistant, false);
		expect(readFileSync(join(folder(), "notes.txt"), "utf8")).not.toContain(
			secret,
		);
	});

	test("over 1 MiB is refused and nothing is left", async () => {
		await expect(
			files.write("big.txt", "x".repeat(1024 * 1024 + 1), assistant, false),
		).rejects.toThrow();
		expect((await files.list()).files).toEqual([]);
	});

	test("the 501st file and the byte over 200 MiB are refused", async () => {
		mkdirSync(folder(), { recursive: true });
		for (let i = 0; i < 500; i++) writeFileSync(join(folder(), `f${i}`), "");
		await expect(
			files.write("one-more", "x", assistant, false),
		).rejects.toThrow();
		await files.write("f0", "still fits", assistant, true);
		for (let i = 1; i < 500; i++) rmSync(join(folder(), `f${i}`));
		writeFileSync(join(folder(), "huge.bin"), Buffer.alloc(200 * 1024 * 1024));
		await expect(
			files.write("small.txt", "x", assistant, false),
		).rejects.toThrow();
	}, 60_000);

	test("a long text comes in parts", async () => {
		const text = `${"a".repeat(200 * 1024 - 1)}😀${"b".repeat(10)}`;
		await files.write("long.txt", text, assistant, false);
		const first = (await files.read("long.txt")) as {
			text: string;
			next: number;
		};
		const rest = (await files.read("long.txt", first.next)) as {
			text: string;
			next?: number;
		};
		expect(first.text + rest.text).toBe(text);
		expect(rest.next).toBeUndefined();
	});

	test("a binary file and a large file give no content", async () => {
		mkdirSync(folder(), { recursive: true });
		writeFileSync(join(folder(), "p.bin"), Buffer.from([0, 1, 2, 0, 255]));
		writeFileSync(join(folder(), "large.txt"), "x".repeat(1024 * 1024 + 1));
		expect(await files.read("p.bin")).toEqual({ binary: true });
		expect(await files.read("large.txt")).toEqual({ tooLarge: true });
	});

	test("a file changed outside says so", async () => {
		await files.write("plan.md", "one", assistant, false);
		writeFileSync(join(folder(), "plan.md"), "changed by hand");
		writeFileSync(join(folder(), "mine.txt"), "put there by the owner");
		const listed = (await files.list()).files;
		expect(listed.find((f) => f.name === "plan.md")?.changedOutside).toBe(true);
		expect(listed.find((f) => f.name === "mine.txt")).toMatchObject({
			by: null,
			changedOutside: false,
		});
	});
});

describe("the folder is the fence", () => {
	test("a link inside the folder is not read, written, deleted or listed", async () => {
		mkdirSync(folder(), { recursive: true });
		symlinkSync(
			join(root, "home", "user", "private.txt"),
			join(folder(), "link.txt"),
		);
		expect((await files.list()).files).toEqual([]);
		await expect(files.read("link.txt")).rejects.toThrow();
		await expect(
			files.write("link.txt", "x", assistant, true),
		).rejects.toThrow();
		await expect(files.delete("link.txt")).rejects.toThrow();
		expect(
			readFileSync(join(root, "home", "user", "private.txt"), "utf8"),
		).toBe("MARKERprivate");
	});

	test("a folder that is a link is refused", async () => {
		mkdirSync(join(root, "home", "user", "elsewhere"));
		writeFileSync(join(root, "home", "user", "elsewhere", "a.txt"), "MARKER");
		symlinkSync(join(root, "home", "user", "elsewhere"), folder());
		await expect(files.list()).rejects.toThrow();
		await expect(files.read("a.txt")).rejects.toThrow();
		await expect(files.write("b.txt", "x", assistant, false)).rejects.toThrow();
		expect(readdirSync(join(root, "home", "user", "elsewhere"))).toEqual([
			"a.txt",
		]);
	});

	test("a name that is no plain name is refused everywhere", async () => {
		for (const name of ["../private.txt", ".trash", "a/b"]) {
			await expect(files.read(name)).rejects.toThrow();
			await expect(files.write(name, "x", assistant, true)).rejects.toThrow();
			await expect(files.delete(name)).rejects.toThrow();
		}
	});

	test("an error never carries a name", async () => {
		const error = await files.read("MARKERname.txt").catch((e: Error) => e);
		expect((error as Error).message).not.toContain("MARKERname");
	});
});

describe("delete", () => {
	test("goes to the trash, and the sweep removes it after 30 days", async () => {
		await files.write("plan.md", "one", assistant, false);
		await files.delete("plan.md");
		expect((await files.list()).files).toEqual([]);
		const trash = () => readdirSync(join(folder(), ".trash"));
		expect(trash()).toEqual([`${clock}-plan.md`]);
		clock += 29 * DAY;
		await files.sweep();
		expect(trash()).toHaveLength(1);
		clock += 2 * DAY;
		await files.sweep();
		expect(trash()).toEqual([]);
	});

	test("the same name can be deleted twice", async () => {
		for (const text of ["one", "two"]) {
			await files.write("plan.md", text, assistant, false);
			await files.delete("plan.md");
			clock += 1;
		}
		expect(readdirSync(join(folder(), ".trash"))).toHaveLength(2);
	});
});

describe("erasing what a deletion of Memory's data takes", () => {
	const laptop = (project: string, device = "laptop") =>
		({ by: "computer", device, project }) as const;
	const left = async () => (await files.list()).files.map((f) => f.name).sort();
	const trashed = () =>
		existsSync(join(folder(), ".trash"))
			? readdirSync(join(folder(), ".trash")).map((name) =>
					name.replace(/^\d+-/, ""),
				)
			: [];

	beforeEach(async () => {
		await files.write("shed.md", "shed", laptop("p-shed"), false);
		await files.write("shed-old.md", "old", laptop("p-shed"), false);
		await files.write("shed-tower.md", "t", laptop("p-shed", "tower"), false);
		await files.write("beds.md", "beds", laptop("p-beds"), false);
		await files.write("own.md", "own", assistant, false);
		await files.delete("shed-old.md");
	});

	test("a project: its files are gone for good, also those in the trash", async () => {
		await files.erase({ project: "p-shed" });
		expect(await left()).toEqual(["beds.md", "own.md"]);
		expect(trashed()).toEqual([]);
		expect(existsSync(join(folder(), "shed.md"))).toBe(false);
	});

	test("a project on some computers only", async () => {
		await files.erase({ project: "p-shed", devices: ["tower"] });
		expect(await left()).toEqual(["beds.md", "own.md", "shed.md"]);
		expect(trashed()).toEqual(["shed-old.md"]);
	});

	test("what one computer wrote", async () => {
		await files.erase({ device: "laptop" });
		expect(await left()).toEqual(["own.md", "shed-tower.md"]);
		expect(trashed()).toEqual([]);
	});

	test("everything: what computers wrote; what was written on the server stays", async () => {
		await files.erase("computers");
		expect(await left()).toEqual(["own.md"]);
		expect(trashed()).toEqual([]);
	});

	test("a file that is gone already does not stop it", async () => {
		rmSync(join(folder(), "shed.md"));
		await files.erase({ project: "p-shed" });
		expect(await left()).toEqual(["beds.md", "own.md"]);
		expect(
			db.$client
				.prepare("select name from memory_agent_file order by name")
				.all(),
		).toEqual([{ name: "beds.md" }, { name: "own.md" }]);
	});

	test("the sweep forgets what it removed", async () => {
		clock += 31 * DAY;
		await files.sweep();
		expect(
			db.$client
				.prepare(
					"select count(*) as n from memory_agent_file where name like '.trash/%'",
				)
				.get(),
		).toEqual({ n: 0 });
	});

	test("a file the owner changed or replaced since stays, whoever wrote it first", async () => {
		writeFileSync(join(folder(), "shed.md"), "the owner's own words");
		await files.erase({ device: "laptop" });
		expect(await left()).toEqual(["own.md", "shed-tower.md", "shed.md"]);
		expect(readFileSync(join(folder(), "shed.md"), "utf8")).toBe(
			"the owner's own words",
		);
		await files.erase("computers");
		expect(await left()).toEqual(["own.md", "shed.md"]);
	});

	test.each([
		["no text", Buffer.from([1, 0, 2, 3, 0])],
		["over 1 MiB", Buffer.alloc(1024 * 1024 + 10, "x")],
		["not UTF-8", Buffer.from([0xff, 0xfe, 0x41])],
	])(
		"the owner's file that is %s, in place of a computer's empty one, stays",
		async (_, mine) => {
			await files.write("empty.md", "", laptop("p-shed"), false);
			rmSync(join(folder(), "empty.md"));
			writeFileSync(join(folder(), "empty.md"), mine);
			await files.erase({ device: "laptop" });
			expect(readFileSync(join(folder(), "empty.md"))).toEqual(mine);
		},
	);

	test.each([
		["a NUL byte", "from a computer\u0000 more"],
		["a byte order mark", "\ufefffrom a computer"],
	])("a computer's own text with %s is found", async (_, text) => {
		await files.write("odd.md", text, laptop("p-shed"), false);
		await files.erase({ device: "laptop" });
		expect(existsSync(join(folder(), "odd.md"))).toBe(false);
	});

	test("a computer's file the owner only touched is still the computer's, as a file and as a version", async () => {
		const touch = () =>
			utimesSync(
				join(folder(), "beds.md"),
				new Date(clock + 60_000),
				new Date(clock + 60_000),
			);
		touch();
		await files.write("beds.md", "the server's words", assistant, true);
		await files.erase({ project: "p-beds" });
		expect(await files.versions("beds.md")).toEqual([]);
		expect(readdirSync(join(folder(), ".versions"))).toEqual([]);
	});

	test("what was there before the computer wrote comes back, and what the computer wrote goes from the versions", async () => {
		await files.write("own.md", "from the laptop", laptop("p-shed"), true);
		await files.write("beds.md", "the owner's later words", assistant, true);
		await files.erase({ device: "laptop" });
		expect(readFileSync(join(folder(), "own.md"), "utf8")).toBe("own");
		expect(readFileSync(join(folder(), "beds.md"), "utf8")).toBe(
			"the owner's later words",
		);
		expect(await files.versions("beds.md")).toEqual([]);
	});
});

describe("versions", () => {
	const laptop = { by: "computer", device: "laptop" } as const;
	const textOf = async (name: string, id: string) => {
		const found = await files.readVersion(name, id);
		return "text" in found ? found.text : found;
	};

	test("writing over a file keeps what was there, the last ten of them", async () => {
		await files.write("plan.md", "draft 0", assistant, false);
		for (let i = 1; i <= 12; i++)
			await files.write("plan.md", `draft ${i}`, laptop, true);
		const kept = await files.versions("plan.md");
		expect(kept).toHaveLength(10);
		expect(kept[0]).toMatchObject({ by: "computer", device: "laptop" });
		expect(await textOf("plan.md", kept[0]?.id as string)).toBe("draft 11");
		expect(await textOf("plan.md", kept[9]?.id as string)).toBe("draft 2");
		expect(readdirSync(join(folder(), ".versions"))).toHaveLength(10);
		expect((await files.list()).files.map((f) => f.name)).toEqual(["plan.md"]);
	});

	test("a file put there by hand is kept too", async () => {
		await files.write("plan.md", "first", assistant, false);
		writeFileSync(join(folder(), "plan.md"), "changed by hand");
		await files.write("plan.md", "over it", laptop, true);
		const [kept] = await files.versions("plan.md");
		expect(kept).toMatchObject({ by: null });
		expect(await textOf("plan.md", kept?.id as string)).toBe("changed by hand");
	});

	test("going back to a version keeps the one it replaces", async () => {
		await files.write("plan.md", "good", assistant, false);
		await files.write("plan.md", "worse", laptop, true);
		const [kept] = await files.versions("plan.md");
		await files.restore("plan.md", kept?.id as string);
		expect(await files.read("plan.md")).toMatchObject({ text: "good" });
		expect((await files.list()).files[0]).toMatchObject({
			by: "owner",
			changedOutside: false,
		});
		const [replaced, ...rest] = await files.versions("plan.md");
		expect(rest).toEqual([]);
		expect(await textOf("plan.md", replaced?.id as string)).toBe("worse");
	});

	test("a computer's text the owner went back to is theirs to read, and still goes with the computer's data", async () => {
		await files.write("plan.md", "from the laptop", laptop, false);
		await files.write("plan.md", "over it", assistant, true);
		const [computers] = await files.versions("plan.md");
		await files.restore("plan.md", computers?.id as string);
		// the owner chose it: nobody is told it is unconfirmed
		expect(await files.about("plan.md")).toMatchObject({
			by: "owner",
			unseen: false,
		});
		await files.erase({ device: "laptop" });
		expect((await files.read("plan.md")) as object).toMatchObject({
			text: "over it",
		});
		expect(await files.versions("plan.md")).toEqual([]);
	});

	test("what nobody wrote through neod is not lost to later writes: past ten it goes to the trash", async () => {
		mkdirSync(folder(), { recursive: true });
		writeFileSync(join(folder(), "plan.md"), "the owner's own text");
		for (let i = 0; i < 12; i++)
			await files.write("plan.md", `draft ${i}`, laptop, true);
		expect(await files.versions("plan.md")).toHaveLength(10);
		const trash = readdirSync(join(folder(), ".trash"));
		expect(trash).toHaveLength(1);
		expect(
			readFileSync(join(folder(), ".trash", trash[0] as string), "utf8"),
		).toBe("the owner's own text");
		// and it is no computer's: deleting a computer's data leaves it
		await files.erase("computers");
		expect(readdirSync(join(folder(), ".trash"))).toEqual(trash);
	});

	test("the versions of a file that is gone for good go with the sweep", async () => {
		await files.write("plan.md", "one", assistant, false);
		await files.write("plan.md", "two", assistant, true);
		await files.delete("plan.md");
		await files.sweep();
		expect(await files.versions("plan.md")).toHaveLength(1);
		clock += 31 * DAY;
		await files.sweep();
		expect(await files.versions("plan.md")).toEqual([]);
		expect(readdirSync(join(folder(), ".versions"))).toEqual([]);
	});

	test("a change is told as unseen until the owner looked", async () => {
		await files.write("plan.md", "one", laptop, false);
		const about = () => files.about("plan.md");
		expect(await about()).toMatchObject({
			by: "computer",
			device: "laptop",
			unseen: true,
			outside: false,
		});
		await files.looked("plan.md");
		expect(await about()).toMatchObject({ unseen: false, outside: false });
		clock += 1000;
		await files.write("plan.md", "two", assistant, true);
		expect(await about()).toMatchObject({ by: "assistant", unseen: true });
		await files.looked("plan.md");
		writeFileSync(join(folder(), "plan.md"), "by hand, later");
		utimesSync(
			join(folder(), "plan.md"),
			new Date(clock + 60_000),
			new Date(clock + 60_000),
		);
		expect(await about()).toMatchObject({ unseen: true, outside: true });
	});
});

describe("writing what was shown", () => {
	test("a preview says the size and the lines that change, and that very file is written", async () => {
		await files.write("plan.md", "a\nb\nc\n", assistant, false);
		const shown = await files.preview("plan.md", "a\nB\nc\nd\n");
		expect(shown).toMatchObject({
			exists: true,
			was: 6,
			size: 8,
			added: 2,
			removed: 1,
			change: ["  a", "- b", "+ B", "  c", "+ d"],
		});
		await files.write("plan.md", "a\nB\nc\nd\n", assistant, true, shown.base);
		expect(await files.read("plan.md")).toMatchObject({
			text: "a\nB\nc\nd\n",
		});
	});

	test("a file that changed since it was shown is not written", async () => {
		await files.write("plan.md", "a\n", assistant, false);
		const shown = await files.preview("plan.md", "b\n");
		writeFileSync(join(folder(), "plan.md"), "the owner was here");
		await expect(
			files.write("plan.md", "b\n", assistant, true, shown.base),
		).rejects.toThrow("changed since");
		const fresh = await files.preview("new.md", "x");
		expect(fresh).toMatchObject({ exists: false, was: null, base: null });
		writeFileSync(join(folder(), "new.md"), "appeared meanwhile");
		await expect(
			files.write("new.md", "x", assistant, true, fresh.base),
		).rejects.toThrow("changed since");
		expect(readFileSync(join(folder(), "new.md"), "utf8")).toBe(
			"appeared meanwhile",
		);
	});
});
