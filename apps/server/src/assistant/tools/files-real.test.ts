import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	onTestFinished,
	test,
} from "vitest";
import type { Context } from "../../context.js";
import {
	type ImageHarness,
	imageHarness,
} from "../../docker/image-projects/test-support.js";
import { createLocalExecutor } from "../../files/executor.js";
import { withImageProjects } from "../../files/ops.js";
import { FilesService } from "../../files/service.js";
import { buildZip } from "../../files/zip-test-support.js";
import { appRouter } from "../../routers/index.js";
import { waitFor } from "../../stacks/test-support.js";
import {
	createRegistry,
	registerToolModules,
	type ToolCtx,
	type ToolDef,
} from "../registry.js";
import { filesTools } from "./files.js";

// The file tools through the real routers (`createCaller` with the Assistant's context), the real stack and image project services
// and the real file helper on a temporary folder, with the roots helper's confinement. What the unit tests of `files.test.ts` show
// with a fake caller, this shows end to end: the files change on disk, the audit rows carry the actor `assistant`, and the helper's
// confinement holds.

let h: ImageHarness;
let registry: ReturnType<typeof createRegistry>;
let files: FilesService;

beforeEach(async () => {
	h = imageHarness();
	files = new FilesService({
		user: "neo",
		maxUploadBytes: 1 << 20,
		places: [{ id: "stacks", label: "Stacks", path: "/projects" }],
		executor: createLocalExecutor({
			root: h.dirs.base,
			user: "neo",
			allow: ["/projects"],
			split: withImageProjects(["/projects"], ["/projects"]),
		}),
	});
	registry = createRegistry();
	registerToolModules(registry, {}, [filesTools]);
	await h.service.create({
		opId: "00000000-0000-4000-8000-0000000000aa",
		name: "web",
		source: { kind: "inline" },
		compose: "services:\n  web:\n    image: nginx:1\n",
		tags: [],
		description: "",
		env: [],
		internal: null,
		publicHostname: null,
		deploy: false,
	} as never);
	await h.images.create("hello");
});
afterEach(async () => {
	await h.close();
});

const context = (): Context =>
	({
		session: { id: "s1", ownerId: "owner" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		assistant: { chatId: "chat1" },
		policy: { transportMode: () => "interim" },
		refusal: () => undefined,
		services: {
			stacks: h.service,
			jobs: h.jobs,
			imageProjects: h.images,
			files,
		},
		deps: {
			db: h.db,
			clock: () => h.now.value,
			config: { origins: [], features: ["terminal"], version: "1" },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	}) as unknown as Context;

const toolCtx = (): ToolCtx => ({
	chatId: "chat1",
	runId: "run1",
	signal: new AbortController().signal,
	caller: appRouter.createCaller(context()),
	audit: () => undefined,
	access: () => undefined,
	machines: {
		granted: () => false,
		created: () => undefined,
		active: () => undefined,
		setActive: () => undefined,
	},
	shots: { save: async () => ({ id: "s" }) },
	ownerControls: () => false,
	emit: () => undefined,
	web: { status: () => ({ scope: null, searchesLeft: 0, fetchesLeft: 0 }) },
});

const defOf = (name: string): ToolDef<unknown> => {
	const def = registry.tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	return def;
};
const run = async (name: string, raw: unknown): Promise<string> => {
	const def = defOf(name);
	return (await def.execute(def.input.parse(raw), toolCtx())).text;
};
const failure = async (promise: Promise<unknown>): Promise<Error> => {
	try {
		await promise;
	} catch (error) {
		return error as Error;
	}
	throw new Error("expected a failure");
};

const imageDir = () => join(h.dirs.projects, ".images", "hello");
const stackDir = () => join(h.dirs.projects, "web");
const fileRows = () =>
	h.db.$client
		.prepare(
			"select actor, action, target, detail from audit where action like 'files.%' order by rowid",
		)
		.all() as {
		actor: string;
		action: string;
		target: string;
		detail: string | null;
	}[];

const HELLO = { imageProject: "hello" };
const WEB = { stack: "web" };

describe("the file tools over the real routers and helper", () => {
	test("read, edit and write an image project's Dockerfile: the file changes on disk and the audit rows are the Assistant's", async () => {
		const read = await run("files_read", { scope: HELLO, path: "Dockerfile" });
		expect(read).toMatch(/^2\tFROM debian:13-slim$/m);
		await run("files_edit", {
			scope: HELLO,
			path: "Dockerfile",
			oldString: "debian:13-slim",
			newString: "alpine:3.20",
		});
		expect(readFileSync(join(imageDir(), "Dockerfile"), "utf8")).toContain(
			"FROM alpine:3.20",
		);
		await run("files_write", {
			scope: HELLO,
			path: "app.txt",
			content: "one\ntwo\n",
		});
		expect(readFileSync(join(imageDir(), "app.txt"), "utf8")).toBe(
			"one\ntwo\n",
		);
		const rows = fileRows();
		expect(rows.map((r) => [r.actor, r.action])).toEqual([
			["assistant", "files.write"],
			["assistant", "files.create"],
			["assistant", "files.write"],
		]);
		expect(rows[0]?.target).toBe("/projects/.images/hello/Dockerfile");
		expect(JSON.parse(rows[0]?.detail ?? "{}")).toEqual({ chatId: "chat1" });
		// no file content in the audit
		expect(JSON.stringify(rows)).not.toContain("alpine");
	});

	test("mkdir, move, extract and delete: each is done on disk and audited as the Assistant", async () => {
		await run("files_mkdir", { scope: HELLO, path: "src/deep" });
		expect(existsSync(join(imageDir(), "src/deep"))).toBe(true);
		writeFileSync(join(imageDir(), "a.txt"), "a");
		await run("files_move", { scope: HELLO, from: "a.txt", to: "src/b.txt" });
		expect(existsSync(join(imageDir(), "src/b.txt"))).toBe(true);
		writeFileSync(
			join(imageDir(), "site.zip"),
			buildZip([{ name: "index.html", data: Buffer.from("<p>hi</p>") }]),
		);
		const conflictFree = await run("files_extract", {
			scope: HELLO,
			path: "site.zip",
			target: "folder",
		});
		expect(conflictFree).toContain("1 file");
		expect(readFileSync(join(imageDir(), "site/index.html"), "utf8")).toBe(
			"<p>hi</p>",
		);
		// a second extract finds the file and lists it; nothing is replaced
		writeFileSync(join(imageDir(), "site/index.html"), "mine");
		const asked = await run("files_extract", {
			scope: HELLO,
			path: "site.zip",
			target: "folder",
		});
		expect(asked).toContain("index.html");
		expect(asked).toContain("Nothing was written");
		expect(readFileSync(join(imageDir(), "site/index.html"), "utf8")).toBe(
			"mine",
		);
		await run("files_delete", {
			scope: HELLO,
			paths: ["site", "src"],
			recursive: true,
		});
		expect(existsSync(join(imageDir(), "site"))).toBe(false);
		expect(existsSync(join(imageDir(), "src"))).toBe(false);
		const rows = fileRows();
		expect(rows.every((r) => r.actor === "assistant")).toBe(true);
		expect(rows.map((r) => r.action)).toEqual([
			"files.mkdir",
			"files.mkdir",
			"files.rename",
			"files.extract",
			"files.extract.conflicts",
			"files.delete.recursive",
			"files.delete.recursive",
		]);
	});

	test("compose.yaml and .env of a stack are not touched, and the refusal is not a Files call at all", async () => {
		const before = readFileSync(join(stackDir(), "compose.yaml"), "utf8");
		for (const path of ["compose.yaml", ".env"]) {
			const error = await failure(
				run("files_write", { scope: WEB, path, content: "services: {}\n" }),
			);
			expect(error.message).toMatch(/stack_update|read-only/);
		}
		expect(readFileSync(join(stackDir(), "compose.yaml"), "utf8")).toBe(before);
		expect(existsSync(join(stackDir(), ".env"))).toBe(false);
		expect(fileRows()).toEqual([]);
		// a file of the stack that is not one of those is written
		await run("files_write", { scope: WEB, path: "notes.txt", content: "hi" });
		expect(readFileSync(join(stackDir(), "notes.txt"), "utf8")).toBe("hi");
	});

	test("lists and searches a stack folder as it is on disk", async () => {
		mkdirSync(join(stackDir(), "src"), { recursive: true });
		writeFileSync(join(stackDir(), "src/main.ts"), "const needle = 1;\n");
		const list = await run("files_list", { scope: WEB });
		expect(list).toContain("compose.yaml");
		expect(list).toMatch(/^src\/$/m);
		expect(list).toMatch(/^ {2}main\.ts/m);
		const grep = await run("files_grep", {
			scope: WEB,
			pattern: "needle",
			literal: true,
		});
		expect(grep).toContain("src/main.ts:1: const needle = 1;");
		expect(fileRows()).toEqual([]);
	});

	test("a search never reaches an env file: no hit, no count (I-4)", async () => {
		mkdirSync(join(stackDir(), "conf"), { recursive: true });
		writeFileSync(join(stackDir(), "conf/.env"), "DB_PASSWORD=hunter2\n");
		writeFileSync(join(stackDir(), "prod.env"), "DB_PASSWORD=hunter2\n");
		writeFileSync(join(stackDir(), "conf/app.conf"), "password = visible\n");
		const grep = await run("files_grep", {
			scope: WEB,
			pattern: "^DB_PASSWORD=h",
		});
		expect(grep).toContain("No matches");
		expect(grep).not.toMatch(/hunter2|\d+ match(es)? in/);
		expect(grep).toContain(".env files are not searched");
		const other = await run("files_grep", {
			scope: WEB,
			pattern: "visible",
			literal: true,
		});
		expect(other).toContain("conf/app.conf:1:");
	});

	test("a file that is a link is neither changed nor searched: a file is changed under its own name", async () => {
		writeFileSync(join(imageDir(), "conf.env"), "DB_PIN=zz-made-up\nOTHER=1\n");
		symlinkSync("conf.env", join(imageDir(), "notes.txt"));
		for (const [name, input] of [
			["files_edit", { oldString: "OTHER=1", newString: "OTHER=2" }],
			["files_write", { content: "OTHER=2\n" }],
		] as const) {
			const error = await failure(
				run(name, { scope: HELLO, path: "notes.txt", ...input }),
			);
			expect(error.message).toContain(
				"notes.txt is a link; change the file it points to instead",
			);
		}
		expect(readFileSync(join(imageDir(), "conf.env"), "utf8")).toBe(
			"DB_PIN=zz-made-up\nOTHER=1\n",
		);
		const grep = await run("files_grep", {
			scope: HELLO,
			pattern: "zz-made-up",
			literal: true,
		});
		expect(grep).toContain("No matches");
	});

	test("a link in one image project to another project is refused by the helper", async () => {
		await h.images.create("other");
		writeFileSync(
			join(h.dirs.projects, ".images", "other", "secret.txt"),
			"only in other",
		);
		symlinkSync(
			join(h.dirs.projects, ".images", "other", "secret.txt"),
			join(imageDir(), "to-other"),
		);
		const error = await failure(
			run("files_read", { scope: HELLO, path: "to-other" }),
		);
		// the tool sees the link first (N-2); the helper would refuse it too
		expect(error.message).toMatch(/is a link|link leads outside/);
		expect(error.message).not.toContain("only in other");
		const grep = await run("files_grep", {
			scope: HELLO,
			pattern: "only in other",
			literal: true,
		});
		expect(grep).toContain("No matches");
	});

	test("files_status of an image project: none before a build, clean after it, changed after an edit through the tool", async () => {
		expect(await run("files_status", { scope: HELLO })).toContain(
			"no build yet",
		);
		await h.images.build("hello");
		await waitFor(
			() =>
				h.store.build(h.store.byName("hello")?.id ?? "", 1)?.state ===
				"succeeded",
			"build 1",
		);
		expect(await run("files_status", { scope: HELLO })).toContain(
			"No files changed since build #1",
		);
		await run("files_edit", {
			scope: HELLO,
			path: "Dockerfile",
			oldString: "debian",
			newString: "ubuntu",
		});
		const out = await run("files_status", { scope: HELLO });
		expect(out).toContain("1 file changed since build #1");
		expect(out).toContain("Dockerfile");
	});

	// I-3: a directory stack outside the Stacks place is served by the login user's helper, which follows links unless the call
	// names the folder it is confined to
	test("a link out of a directory stack outside the Stacks place is refused for reads, writes and listings", async () => {
		const dir = join(h.dirs.base, "dirapp");
		const outside = join(h.dirs.base, "outside");
		mkdirSync(dir, { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(
			join(dir, "compose.yaml"),
			"services:\n  web:\n    image: nginx:1\n",
		);
		writeFileSync(join(dir, "ok.txt"), "plain");
		writeFileSync(join(outside, "secret.txt"), "TOPSECRET");
		symlinkSync(outside, join(dir, "conf"));
		await h.service.create({
			opId: "00000000-0000-4000-8000-0000000000bb",
			name: "dirapp",
			source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
			tags: [],
			description: "",
			env: [],
			internal: null,
			publicHostname: null,
			deploy: false,
		} as never);
		// the login user's helper: real paths, no served folders, links followed
		files = new FilesService({
			user: "neo",
			maxUploadBytes: 1 << 20,
			places: [{ id: "stacks", label: "Stacks", path: h.dirs.projects }],
			executor: createLocalExecutor({ user: "neo" }),
		});
		const DIR = { stack: "dirapp" };
		expect(await run("files_read", { scope: DIR, path: "ok.txt" })).toContain(
			"plain",
		);
		const read = await failure(
			run("files_read", { scope: DIR, path: "conf/secret.txt" }),
		);
		expect(read.message).not.toContain("TOPSECRET");
		expect(read.message).toContain("link leads outside");
		const write = await failure(
			run("files_write", { scope: DIR, path: "conf/evil.txt", content: "x" }),
		);
		expect(write.message).toContain("link leads outside");
		expect(existsSync(join(outside, "evil.txt"))).toBe(false);
		const edit = await failure(
			run("files_edit", {
				scope: DIR,
				path: "conf/secret.txt",
				oldString: "TOPSECRET",
				newString: "changed",
			}),
		);
		expect(edit.message).toContain("link leads outside");
		expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("TOPSECRET");
		for (const [tool, input] of [
			["files_list", { scope: DIR, path: "conf" }],
			["files_mkdir", { scope: DIR, path: "conf/newdir" }],
			["files_move", { scope: DIR, from: "ok.txt", to: "conf/ok.txt" }],
			["files_delete", { scope: DIR, paths: ["conf/secret.txt"] }],
		] as const) {
			const error = await failure(run(tool, input));
			expect(error.message, tool).toContain("link leads outside");
		}
		expect(existsSync(join(outside, "newdir"))).toBe(false);
		expect(existsSync(join(outside, "ok.txt"))).toBe(false);
		expect(existsSync(join(outside, "secret.txt"))).toBe(true);
		const grep = await run("files_grep", {
			scope: DIR,
			pattern: "TOPSECRET",
			literal: true,
		});
		expect(grep).toContain("No matches");
	});

	// N-4: extract goes through the same confinement (the zip, the folder it is made in, and the folders below)
	test("files_extract through a confined directory stack: a link out for the folder, for the zip and for a folder below is refused, nothing is written outside", async () => {
		const dir = join(h.dirs.base, "dirzip");
		const outside = join(h.dirs.base, "outzip");
		mkdirSync(join(dir, "sub", "inner"), { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(
			join(dir, "compose.yaml"),
			"services:\n  web:\n    image: nginx:1\n",
		);
		const entry = { name: "a.txt", data: Buffer.from("zipped") };
		writeFileSync(join(dir, "sub", "pack.zip"), buildZip([entry]));
		writeFileSync(join(outside, "evil.zip"), buildZip([entry]));
		writeFileSync(join(outside, "secret.txt"), "TOPSECRET");
		symlinkSync(outside, join(dir, "conf"));
		symlinkSync(join(outside, "evil.zip"), join(dir, "sub", "linked.zip"));
		await h.service.create({
			opId: "00000000-0000-4000-8000-0000000000cc",
			name: "dirzip",
			source: { kind: "directory", path: dir, composeFile: "compose.yaml" },
			tags: [],
			description: "",
			env: [],
			internal: null,
			publicHostname: null,
			deploy: false,
		} as never);
		files = new FilesService({
			user: "neo",
			maxUploadBytes: 1 << 20,
			places: [{ id: "stacks", label: "Stacks", path: h.dirs.projects }],
			executor: createLocalExecutor({ user: "neo" }),
		});
		const DIR = { stack: "dirzip" };
		const outsideNames = () => readdirSync(outside).sort();
		const before = outsideNames();
		// the zip is a plain file in a plain folder: it works (the confinement is not in the way)
		expect(
			await run("files_extract", {
				scope: DIR,
				path: "sub/pack.zip",
				target: "here",
			}),
		).toContain("extracted 1 file");
		expect(readFileSync(join(dir, "sub", "a.txt"), "utf8")).toBe("zipped");
		// the folder the zip is in leads out
		writeFileSync(join(outside, "pack.zip"), buildZip([entry]));
		const before2 = outsideNames();
		for (const target of ["here", "folder"] as const) {
			const folder = await failure(
				run("files_extract", {
					scope: DIR,
					path: "conf/pack.zip",
					target,
					onConflict: "skip",
				}),
			);
			expect(folder.message, target).toContain("link leads outside");
		}
		// the zip itself is a link out
		const zip = await failure(
			run("files_extract", {
				scope: DIR,
				path: "sub/linked.zip",
				target: "here",
			}),
		);
		expect(zip.message).toContain("link leads outside");
		// a folder below that is a link out: the entries `sub/inner/..` are made through it
		rmSync(join(dir, "sub", "inner"), { recursive: true });
		symlinkSync(outside, join(dir, "sub", "inner"));
		writeFileSync(
			join(dir, "sub", "deep.zip"),
			buildZip([{ name: "inner/escaped.txt", data: Buffer.from("x") }]),
		);
		// refused or skipped: either way nothing is written outside
		await run("files_extract", {
			scope: DIR,
			path: "sub/deep.zip",
			target: "here",
			onConflict: "skip",
		}).catch(() => undefined);
		expect(existsSync(join(outside, "escaped.txt"))).toBe(false);
		expect(outsideNames()).toEqual(before2);
		expect(before2).toEqual([...before, "pack.zip"].sort());
		expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("TOPSECRET");
	});

	// final review I-1: a directory stack whose folder was a link from the start (accepted because its target is inside the
	// roots) keeps every file tool; a link swapped in later at any level, or a folder that now leads out of the roots, is refused
	test("a directory stack made through a link inside the roots works with every file tool; a later swap at any level is refused", async () => {
		const parent = join(h.dirs.base, "apps");
		const realDir = join(parent, "real");
		// outside the harness's directory roots (`h.dirs.base`)
		const outside = realpathSync(mkdtempSync(join(tmpdir(), "neo-i1-out-")));
		onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
		mkdirSync(join(realDir, "sub"), { recursive: true });
		writeFileSync(
			join(realDir, "compose.yaml"),
			"services:\n  web:\n    image: nginx:1\n",
		);
		writeFileSync(join(realDir, "ok.txt"), "plain needle");
		writeFileSync(join(realDir, "sub", "zipme.txt"), "z");
		writeFileSync(
			join(realDir, "sub", "pack.zip"),
			buildZip([{ name: "a.txt", data: Buffer.from("zipped") }]),
		);
		symlinkSync(realDir, join(parent, "linked"));
		await h.service.create({
			opId: "00000000-0000-4000-8000-0000000000dd",
			name: "linked",
			source: {
				kind: "directory",
				path: join(parent, "linked"),
				composeFile: "compose.yaml",
			},
			tags: [],
			description: "",
			env: [],
			internal: null,
			publicHostname: null,
			deploy: false,
		} as never);
		files = new FilesService({
			user: "neo",
			maxUploadBytes: 1 << 20,
			places: [{ id: "stacks", label: "Stacks", path: h.dirs.projects }],
			executor: createLocalExecutor({ user: "neo" }),
		});
		const DIR = { stack: "linked" };
		const listing = await run("files_list", { scope: DIR, path: "" });
		expect(listing).toContain("ok.txt");
		expect(listing).toContain("zipme.txt");
		expect(await run("files_read", { scope: DIR, path: "ok.txt" })).toContain(
			"plain needle",
		);
		expect(
			await run("files_grep", { scope: DIR, pattern: "needle", literal: true }),
		).toContain("ok.txt");
		await run("files_write", { scope: DIR, path: "new.txt", content: "new" });
		expect(readFileSync(join(realDir, "new.txt"), "utf8")).toBe("new");
		await run("files_edit", {
			scope: DIR,
			path: "new.txt",
			oldString: "new",
			newString: "edited",
		});
		expect(readFileSync(join(realDir, "new.txt"), "utf8")).toBe("edited");
		await run("files_mkdir", { scope: DIR, path: "made" });
		await run("files_move", {
			scope: DIR,
			from: "new.txt",
			to: "made/new.txt",
		});
		expect(existsSync(join(realDir, "made", "new.txt"))).toBe(true);
		expect(
			await run("files_extract", {
				scope: DIR,
				path: "sub/pack.zip",
				target: "here",
			}),
		).toContain("extracted 1 file");
		expect(readFileSync(join(realDir, "sub", "a.txt"), "utf8")).toBe("zipped");
		await run("files_delete", { scope: DIR, paths: ["made/new.txt"] });
		expect(existsSync(join(realDir, "made", "new.txt"))).toBe(false);

		// the parent folder swapped for a link to a folder that holds a look-alike of the stack: refused, nothing written there
		mkdirSync(join(outside, "real"), { recursive: true });
		writeFileSync(join(outside, "real", "ok.txt"), "TOPSECRET");
		symlinkSync("real", join(outside, "linked"));
		rmSync(parent, { recursive: true });
		symlinkSync(outside, parent);
		const read = await failure(
			run("files_read", { scope: DIR, path: "ok.txt" }),
		);
		expect(read.message).not.toContain("TOPSECRET");
		expect(read.message).toBe(
			"The folder of the stack linked was moved or replaced by a link that leads elsewhere",
		);
		const write = await failure(
			run("files_write", { scope: DIR, path: "evil.txt", content: "x" }),
		);
		expect(write.message).toContain("moved or replaced by a link");
		expect(existsSync(join(outside, "real", "evil.txt"))).toBe(false);
	});

	test("an unknown project and a missing file are short failures", async () => {
		expect(
			(await failure(run("files_list", { scope: { imageProject: "nope" } })))
				.message,
		).toBe("There is no image project nope");
		const missing = await failure(
			run("files_read", { scope: HELLO, path: "nope.txt" }),
		);
		expect(missing.message).toContain("Not found");
	});
});

// The texts the model and MCP read are pinned byte for byte, as beta.10 wrote them: what a result carries besides its text
// (a view, what it is made of) never changes it.
describe("the sentences of files_write and files_edit", () => {
	test("are these, to the byte", async () => {
		expect([
			await run("files_write", {
				scope: HELLO,
				path: "notes.txt",
				content: "one\ntwo\n",
			}),
			await run("files_write", {
				scope: HELLO,
				path: "notes.txt",
				content: "one\nAPI_TOKEN=abcdefgh1234\n",
			}),
			await run("files_edit", {
				scope: HELLO,
				path: "notes.txt",
				oldString: "one",
				newString: "uno",
			}),
			await run("files_edit", {
				scope: HELLO,
				path: "notes.txt",
				oldString: "o",
				newString: "0",
				replaceAll: true,
			}),
		]).toEqual([
			"image project hello: created notes.txt (8 B).",
			"image project hello: replaced notes.txt (27 B).",
			"image project hello: 1 replacement in notes.txt.",
			"image project hello: 1 replacement in notes.txt.",
		]);
	});
});
