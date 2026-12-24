import { NeoError } from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { describe, expect, test } from "vitest";
import { type ToolCtx, ToolFailure } from "../registry.js";
import {
	checkWrite,
	FilesScope,
	isLiveData,
	type ResolvedScope,
	resolveScope,
	ScopePath,
	toAbsolute,
} from "./files-scope.js";

// The scope rules of the Assistant's file tools, over a small fake caller (the shape of what `stacks.get`, `imageProjects.get`
// and `files.home` answer).

type Caller = ToolCtx["caller"];

const mount = (source: string | null, kind = "bind") => ({
	kind,
	source,
	target: "/data",
	readOnly: false,
	origin: "compose",
	exists: true,
	nas: null,
	service: "web",
});

interface FakeStack {
	source: "inline" | "git" | "directory";
	projectDir: string;
	composeFile: string;
	services: { name: string; mounts: ReturnType<typeof mount>[] }[];
	/** What `stacks.directoryFolder` answers for a directory stack: its real path (default: `projectDir`), or a refusal. */
	realDir?: string | NeoError;
	unanswered?: string;
	servicesUnread?: boolean;
}

const stackOf = (over: Partial<FakeStack> = {}): FakeStack => ({
	source: "inline",
	projectDir: "/srv/stacks/web",
	composeFile: "/srv/stacks/web/compose.yaml",
	services: [],
	...over,
});

function fakeCaller(
	options: {
		stacks?: Record<string, FakeStack>;
		projects?: string[];
		stacksAvailable?: boolean;
		stacksPath?: string;
		wrap?: boolean;
	} = {},
): Caller {
	const missing = (message: string) =>
		options.wrap
			? new TRPCError({
					code: "NOT_FOUND",
					message,
					cause: new NeoError("NOT_FOUND", message),
				})
			: new NeoError("NOT_FOUND", message);
	return {
		files: {
			home: async () => ({
				home: "/home/neo",
				user: "neo",
				maxUploadBytes: 1,
				places: [
					{
						id: "home",
						label: "Home",
						path: "/home/neo",
						available: true,
						as: "login",
					},
					{
						id: "stacks",
						label: "Stacks",
						path: options.stacksPath ?? "/srv/stacks",
						available: options.stacksAvailable ?? true,
						as: "neo",
					},
				],
			}),
		},
		stacks: {
			get: async ({ name }: { name: string }) => {
				const stack = options.stacks?.[name];
				if (!stack) throw missing(`The stack ${name} does not exist`);
				const { realDir: _realDir, ...detail } = stack;
				return { name, ...detail };
			},
			directoryFolder: async ({ name }: { name: string }) => {
				const stack = options.stacks?.[name];
				if (!stack) throw missing(`The stack ${name} does not exist`);
				if (stack.source !== "directory")
					throw new NeoError("INVALID", "not a directory stack");
				if (stack.realDir instanceof NeoError) {
					throw options.wrap
						? new TRPCError({
								code: "BAD_REQUEST",
								message: stack.realDir.message,
								cause: stack.realDir,
							})
						: stack.realDir;
				}
				return { path: stack.realDir ?? stack.projectDir };
			},
		},
		imageProjects: {
			// `get` runs Docker: the file tools ask `exists` (M-13) and a call of `get` is a failure of the test
			get: async () => {
				throw new Error(
					"imageProjects.get must not be called by the file tools",
				);
			},
			exists: async ({ name }: { name: string }) => ({
				exists: options.projects?.includes(name) ?? false,
			}),
		},
	} as unknown as Caller;
}

const failure = (promise: Promise<unknown>) =>
	promise.then(
		() => {
			throw new Error("expected a failure");
		},
		(error: unknown) => error,
	);

describe("FilesScope and ScopePath", () => {
	test("a scope is a stack or an image project, nothing else, no extra keys", () => {
		expect(FilesScope.safeParse({ stack: "web" }).success).toBe(true);
		expect(FilesScope.safeParse({ imageProject: "hello" }).success).toBe(true);
		expect(FilesScope.safeParse({ stack: "Web App" }).success).toBe(false);
		expect(FilesScope.safeParse({ imageProject: ".images" }).success).toBe(
			false,
		);
		expect(
			FilesScope.safeParse({ stack: "web", imageProject: "x" }).success,
		).toBe(false);
		expect(FilesScope.safeParse({ path: "/etc" }).success).toBe(false);
		expect(FilesScope.safeParse({}).success).toBe(false);
	});

	test("a path is relative and normalised; the empty string is the scope's root", () => {
		for (const ok of ["", "a", "a/b.txt", ".env", "dir/.hidden/x"]) {
			expect(ScopePath.safeParse(ok).success, ok).toBe(true);
		}
		for (const bad of [
			"/etc/x",
			"../x",
			"a/../b",
			"a//b",
			"a/",
			"./a",
			".",
			"a/.",
			"a\0b",
			"a\nb",
		]) {
			expect(ScopePath.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
		}
	});
});

describe("resolveScope", () => {
	test("an inline stack lives in the Stacks place under its name and is writable", async () => {
		const scope = await resolveScope(
			fakeCaller({
				stacks: { web: stackOf() },
				stacksPath: "/mnt/stacks-view",
			}),
			{ stack: "web" },
		);
		expect(scope).toMatchObject({
			label: "stack web",
			root: "/mnt/stacks-view/web",
			kind: "stack-inline",
			readOnlyReason: null,
			protectedNames: ["compose.yaml", ".env"],
			liveData: [],
			confineTo: null,
		});
	});

	test("a stack that names a path that does not answer: which files are in use cannot be told", async () => {
		await expect(
			resolveScope(
				fakeCaller({
					stacks: { web: stackOf({ unanswered: "/mnt/neo/nas/data" }) },
				}),
				{ stack: "web" },
			),
		).rejects.toThrow(
			"/mnt/neo/nas/data does not answer (is the server of that share reachable?), so neod cannot tell which files of web are in use",
		);
	});

	test("with a compose file that cannot be read, every file of the stack counts as live data", async () => {
		const scope = await resolveScope(
			fakeCaller({ stacks: { web: stackOf({ servicesUnread: true }) } }),
			{ stack: "web" },
		);
		expect(() => checkWrite(scope, ["data/x"], { liveData: false })).toThrow(
			"neod cannot read the compose file, so it cannot tell which files are in use; repeat the call with liveData: true",
		);
	});

	test("a git stack is read-only with the reason the Files tab gives", async () => {
		const scope = await resolveScope(
			fakeCaller({ stacks: { web: stackOf({ source: "git" }) } }),
			{ stack: "web" },
		);
		expect(scope).toMatchObject({
			kind: "stack-git",
			root: "/srv/stacks/web",
			readOnlyReason:
				"The files of a git stack come from its repository and are replaced on each deploy.",
		});
	});

	test("a directory stack lives where its source says, and is writable", async () => {
		const scope = await resolveScope(
			fakeCaller({
				stacks: {
					web: stackOf({
						source: "directory",
						projectDir: "/srv/stacks/other/web",
						composeFile: "/srv/stacks/other/web/docker-compose.yml",
					}),
				},
			}),
			{ stack: "web" },
		);
		expect(scope).toMatchObject({
			kind: "stack-directory",
			root: "/srv/stacks/other/web",
			readOnlyReason: null,
			// I-3: the host's helper serves such a folder without links confined, so the tools ask it to confine every call
			confineTo: "/srv/stacks/other/web",
		});
		// the compose file keeps its own name
		expect(scope.protectedNames).toEqual(["docker-compose.yml", ".env"]);
	});

	// final review I-1: a folder that is a link (accepted at creation because its target is inside the roots) is served by its
	// real path, which is both the root and the confinement folder; live data stays relative to the path Compose was given
	test("a directory stack whose folder is a link is confined to the folder's real path", async () => {
		const scope = await resolveScope(
			fakeCaller({
				stacks: {
					web: stackOf({
						source: "directory",
						projectDir: "/opt/stacks/app",
						composeFile: "/opt/stacks/app/compose.yaml",
						realDir: "/mnt/x/app",
						services: [{ name: "db", mounts: [mount("/opt/stacks/app/data")] }],
					}),
				},
			}),
			{ stack: "web" },
		);
		expect(scope).toMatchObject({
			kind: "stack-directory",
			root: "/mnt/x/app",
			confineTo: "/mnt/x/app",
			liveData: ["data"],
			protectedNames: ["compose.yaml", ".env"],
		});
	});

	test("a directory stack whose folder now leads out of the roots is a short failure", async () => {
		for (const wrap of [false, true]) {
			const error = await failure(
				resolveScope(
					fakeCaller({
						wrap,
						stacks: {
							web: stackOf({
								source: "directory",
								projectDir: "/srv/app",
								composeFile: "/srv/app/compose.yaml",
								realDir: new NeoError(
									"INVALID",
									"The folder of the stack web was moved or replaced by a link that leads elsewhere",
								),
							}),
						},
					}),
					{ stack: "web" },
				),
			);
			expect(error, String(wrap)).toBeInstanceOf(ToolFailure);
			expect((error as Error).message).toBe(
				"The folder of the stack web was moved or replaced by a link that leads elsewhere",
			);
		}
	});

	test("an image project lives under .images, with nothing protected", async () => {
		const scope = await resolveScope(fakeCaller({ projects: ["hello"] }), {
			imageProject: "hello",
		});
		expect(scope).toEqual({
			label: "image project hello",
			root: "/srv/stacks/.images/hello",
			kind: "image-project",
			readOnlyReason: null,
			protectedNames: [],
			liveData: [],
			confineTo: null,
		});
	});

	test("live data is the bind mounts of the services inside the stack folder, as relative paths", async () => {
		const scope = await resolveScope(
			fakeCaller({
				stacks: {
					web: stackOf({
						services: [
							{
								name: "db",
								mounts: [
									mount("/srv/stacks/web/data"),
									mount("/srv/stacks/web/conf/app.ini"),
									mount("/srv/stacks/web/data/"),
									mount("/srv/stacks/web"),
									mount("/srv/stacks/web-other/x"),
									mount("/var/lib/elsewhere"),
									mount(null),
									mount("/srv/stacks/web/vol", "volume"),
								],
							},
						],
					}),
				},
			}),
			{ stack: "web" },
		);
		expect(scope.liveData.sort()).toEqual([".", "conf/app.ini", "data"]);
	});

	test("an unknown stack or project fails with a short message, also when the router wraps the error", async () => {
		for (const wrap of [false, true]) {
			const caller = fakeCaller({ wrap });
			const stack = await failure(resolveScope(caller, { stack: "nope" }));
			expect(stack).toBeInstanceOf(ToolFailure);
			expect((stack as Error).message).toBe("There is no stack nope");
			const project = await failure(
				resolveScope(caller, { imageProject: "nope" }),
			);
			expect(project).toBeInstanceOf(ToolFailure);
			expect((project as Error).message).toBe("There is no image project nope");
		}
	});

	test("other failures go up unchanged (a login that is too old waits for the dialog)", async () => {
		const caller = {
			stacks: {
				get: async () => {
					throw new TRPCError({ code: "FORBIDDEN", message: "login" });
				},
			},
		} as unknown as Caller;
		expect(
			await failure(resolveScope(caller, { stack: "web" })),
		).toBeInstanceOf(TRPCError);
	});

	test("the Stacks folder being unavailable is said", async () => {
		const error = await failure(
			resolveScope(
				fakeCaller({
					stacks: { web: stackOf() },
					projects: ["hello"],
					stacksAvailable: false,
				}),
				{ stack: "web" },
			),
		);
		expect((error as Error).message).toBe("The Stacks folder is not available");
		const project = await failure(
			resolveScope(
				fakeCaller({ projects: ["hello"], stacksAvailable: false }),
				{ imageProject: "hello" },
			),
		);
		expect((project as Error).message).toBe(
			"The Stacks folder is not available",
		);
	});
});

const scopeOf = (over: Partial<ResolvedScope> = {}): ResolvedScope => ({
	label: "stack web",
	root: "/srv/stacks/web",
	kind: "stack-inline",
	readOnlyReason: null,
	protectedNames: ["compose.yaml", ".env"],
	liveData: [],
	confineTo: null,
	...over,
});

describe("toAbsolute", () => {
	test("joins the scope's root and the path; the empty path is the root", () => {
		const scope = scopeOf();
		expect(toAbsolute(scope, "")).toBe("/srv/stacks/web");
		expect(toAbsolute(scope, "a/b.txt")).toBe("/srv/stacks/web/a/b.txt");
	});

	test("a path that would leave the scope is refused even if it got past the schema", () => {
		const scope = scopeOf();
		for (const bad of ["../x", "/etc/x", "a/../../x", "a//b"]) {
			expect(() => toAbsolute(scope, bad), bad).toThrow(ToolFailure);
		}
	});

	test("a root of the Files app that ends in a slash is joined cleanly", () => {
		expect(toAbsolute(scopeOf({ root: "/srv/stacks/web/" }), "a")).toBe(
			"/srv/stacks/web/a",
		);
	});
});

describe("checkWrite", () => {
	const refused = (
		scope: ResolvedScope,
		paths: string[],
		liveData = false,
	): string => {
		try {
			checkWrite(scope, paths, { liveData });
		} catch (error) {
			expect(error).toBeInstanceOf(ToolFailure);
			return (error as Error).message;
		}
		throw new Error("expected a refusal");
	};

	test("compose.yaml and .env at the stack's root are refused, with the tool that owns them", () => {
		const scope = scopeOf();
		expect(refused(scope, ["compose.yaml"])).toBe(
			"compose.yaml is owned by the stack_update tool",
		);
		expect(refused(scope, [".env"])).toBe(".env is read-only here");
		expect(refused(scope, ["ok.txt", ".env"])).toBe(".env is read-only here");
	});

	test("the top folder of a stack itself is refused as a place to change (it holds those names), the one of an image project is not", () => {
		expect(refused(scopeOf(), [""])).toContain("use a subfolder");
		expect(refused(scopeOf(), ["."])).toContain("compose.yaml and .env");
		expect(() =>
			checkWrite(scopeOf({ kind: "image-project", protectedNames: [] }), [""], {
				liveData: false,
			}),
		).not.toThrow();
	});

	test("the same names in a subfolder are fine", () => {
		const scope = scopeOf();
		expect(() =>
			checkWrite(scope, ["sub/compose.yaml", "sub/.env"], { liveData: false }),
		).not.toThrow();
	});

	test("a directory stack's own compose file name is protected", () => {
		const scope = scopeOf({
			kind: "stack-directory",
			protectedNames: ["docker-compose.yml", ".env"],
		});
		expect(refused(scope, ["docker-compose.yml"])).toBe(
			"docker-compose.yml is owned by the stack_update tool",
		);
		expect(() =>
			checkWrite(scope, ["compose.yaml"], { liveData: false }),
		).not.toThrow();
	});

	test("every write in a git stack is refused with the reason", () => {
		const scope = scopeOf({
			kind: "stack-git",
			readOnlyReason: "The files of a git stack come from its repository.",
		});
		expect(refused(scope, ["a.txt"])).toBe(
			"The files of a git stack come from its repository.",
		);
		expect(refused(scope, ["sub/x"], true)).toContain("git stack");
	});

	test("a live-data path, what lies inside it and what holds it are refused until liveData is set", () => {
		// no protected names here, so that the folder itself ("" and ".") is judged by the live data alone
		const scope = scopeOf({ liveData: ["data"], protectedNames: [] });
		const message = (path: string) => refused(scope, [path]);
		expect(message("data")).toBe(
			"data is live data of a running service; repeat the call with liveData: true to ask the owner",
		);
		expect(message("data/x")).toContain("live data");
		expect(message("data/a/b")).toContain("live data");
		expect(message("")).toContain("live data");
		expect(refused(scope, ["."])).toContain("live data");
		for (const ok of ["database", "data2/x", "conf/data", "x.txt"]) {
			expect(
				() => checkWrite(scope, [ok], { liveData: false }),
				ok,
			).not.toThrow();
		}
		for (const path of ["data", "data/x", "", "."]) {
			expect(
				() => checkWrite(scope, [path], { liveData: true }),
				path,
			).not.toThrow();
		}
	});

	test("liveData: true does not lift the protected names or a git stack's refusal", () => {
		const scope = scopeOf({ liveData: ["data"] });
		expect(refused(scope, ["compose.yaml"], true)).toContain("stack_update");
		const git = scopeOf({ kind: "stack-git", readOnlyReason: "read only" });
		expect(refused(git, ["data/x"], true)).toBe("read only");
	});

	test("a live bind of the whole folder makes every path live data", () => {
		const scope = scopeOf({ liveData: ["."] });
		expect(refused(scope, ["a.txt"])).toContain("live data");
		expect(() =>
			checkWrite(scope, ["a.txt"], { liveData: true }),
		).not.toThrow();
	});

	test("an image project has no protected names and no live data", () => {
		const scope = scopeOf({
			kind: "image-project",
			label: "image project hello",
			protectedNames: [],
		});
		expect(() =>
			checkWrite(scope, ["compose.yaml", ".env", "Dockerfile"], {
				liveData: false,
			}),
		).not.toThrow();
	});

	test("a message does not repeat a path longer than a name should be", () => {
		const scope = scopeOf({ liveData: ["data"] });
		const long = `data/${"x".repeat(500)}`;
		expect(refused(scope, [long]).length).toBeLessThan(300);
	});
});

describe("isLiveData", () => {
	test("is true for a live path and everything inside it, not for what holds it or a sibling", () => {
		const scope = scopeOf({ liveData: ["data", "conf/app.ini"] });
		expect(isLiveData(scope, "data")).toBe(true);
		expect(isLiveData(scope, "data/x/y")).toBe(true);
		expect(isLiveData(scope, "conf/app.ini")).toBe(true);
		expect(isLiveData(scope, "conf")).toBe(false);
		expect(isLiveData(scope, "")).toBe(false);
		expect(isLiveData(scope, "database")).toBe(false);
	});

	test("with the whole folder live, everything is", () => {
		const scope = scopeOf({ liveData: ["."] });
		expect(isLiveData(scope, "")).toBe(true);
		expect(isLiveData(scope, "a/b")).toBe(true);
	});
});
