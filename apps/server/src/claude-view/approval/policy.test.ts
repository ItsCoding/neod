import { describe, expect, it } from "vitest";
import {
	type Classification,
	classify,
	factorFor,
	offeredSuggestions,
	pathPlace,
	projectRootOf,
	pushLine,
	READ_TOOLS,
	SENSITIVE_SEGMENTS,
	WRITE_TOOLS,
} from "./policy.js";
import type { HookRequest } from "./request.js";

const SID = "11111111-1111-4111-8111-111111111111";
const req = (extra: Partial<HookRequest>): HookRequest => ({
	id: "1766000000-4242-0123456789ab",
	event: "PermissionRequest",
	session: SID,
	cwd: "/work/demo",
	input: {},
	suggestions: [],
	...extra,
});
const ctx = (
	hosts: string[] = [],
	priorMode: string | undefined = "default",
) => ({
	root: projectRootOf("/work/demo"),
	knownHosts: new Set(hosts),
	priorMode,
	enteredPlan: true,
});

describe("paths", () => {
	it("judges paths by the normalised project root and treats escalation paths as critical", () => {
		const root = projectRootOf("/work/demo");
		expect(pathPlace("/work/demo/src/a.ts", root)).toBe("inside");
		expect(pathPlace("/work/demo", root)).toBe("inside");
		expect(pathPlace("/work/demo/../../etc/passwd", root)).toBe("outside");
		expect(pathPlace("/work/demo-evil/x", root)).toBe("outside");
		expect(pathPlace("src/a.ts", root)).toBe("outside");
		expect(pathPlace("/work/demo/src//./a.ts", root)).toBe("inside");
		expect(pathPlace("/work/demo/.claude/settings.json", root)).toBe(
			"sensitive",
		);
		expect(pathPlace("/work/demo/.git/hooks/pre-commit", root)).toBe(
			"sensitive",
		);
		expect(pathPlace("/work/demo/sub/.mcp.json", root)).toBe("sensitive");
		expect(pathPlace("/work/demo/.GIT/config", root)).toBe("sensitive");
		expect(pathPlace("/work/demo/my.code-workspace", root)).toBe("sensitive");
		// the list is the one Claude Code itself protects
		for (const path of [
			".github/workflows/ci.yml",
			".githooks/pre-commit",
			".devcontainer/devcontainer.json",
			".cargo/config.toml",
			".yarn/plugins/x.cjs",
			".mvn/wrapper/a",
			".mise/config.toml",
			"mise/config.toml",
			".config/lefthook/x.yml",
			".gitea/workflows/a.yml",
			"gradle/wrapper/gradle-wrapper.jar",
			"tools/bazel",
			"sub/Jenkinsfile",
			"sub/CODEOWNERS",
			"lefthook.yml",
			"action.yml",
		])
			expect(pathPlace(`/work/demo/${path}`, root), path).toBe("sensitive");
		expect(pathPlace("/work/demo/src/github.ts", root)).toBe("inside");
		expect(pathPlace("/work/demo/docs/gradle/notes.md", root)).toBe("inside");
		expect(pathPlace("/work/demo/a\u0000b", root)).toBe("outside");
		expect(projectRootOf("/home/user")).toBeNull();
		expect(projectRootOf("/Users/user")).toBeNull();
		expect(projectRootOf("/root")).toBeNull();
		expect(projectRootOf("/var/root")).toBeNull();
		expect(projectRootOf("/")).toBeNull();
		expect(projectRootOf("/work")).toBeNull();
		expect(projectRootOf("relative/dir")).toBeNull();
		expect(projectRootOf(undefined)).toBeNull();
		expect(projectRootOf("/work/demo/")).toBe("/work/demo");
		expect(projectRootOf("/work/a/../demo")).toBe("/work/demo");
		expect(projectRootOf("/home/user/proj")).toBe("/home/user/proj");
		expect(pathPlace("/home/user/.bashrc", projectRootOf("/home/user"))).toBe(
			"outside",
		);
		expect(pathPlace("/work/demo/a.ts", null)).toBe("outside");
		expect(SENSITIVE_SEGMENTS).toContain(".git");
	});
});

describe("classify", () => {
	it("classifies by tool and input, never by the description", () => {
		const bash = classify(
			req({
				tool: "Bash",
				input: { command: "rm -rf /", description: "only reads a file" },
			}),
			ctx(),
		);
		expect(bash).toEqual({
			class: "critical",
			reasons: ["bash"],
			readOnly: false,
		});
		for (const tool of ["BashOutput", "KillShell"])
			expect(classify(req({ tool }), ctx()).reasons).toEqual(["bash"]);
		expect(
			classify(
				req({
					tool: "Edit",
					input: { file_path: "/work/demo/a.ts" },
					realFile: "/work/demo/a.ts",
					realRoot: "/work/demo",
				}),
				ctx(),
			),
		).toEqual({ class: "ordinary", reasons: [], readOnly: false });
		expect(
			classify(
				req({ tool: "Write", input: { file_path: "/work/other/a.ts" } }),
				ctx(),
			).reasons,
		).toEqual(["outside-project"]);
		expect(
			classify(
				req({
					tool: "MultiEdit",
					input: { file_path: "/work/demo/.claude/settings.json" },
					realFile: "/work/demo/.claude/settings.json",
					realRoot: "/work/demo",
				}),
				ctx(),
			).reasons,
		).toEqual(["sensitive-path"]);
		expect(
			classify(
				req({ tool: "NotebookEdit", input: { notebook_path: "/etc/x.ipynb" } }),
				ctx(),
			).reasons,
		).toEqual(["outside-project"]);
		// a write with no readable path is outside
		expect(classify(req({ tool: "Write", input: {} }), ctx()).reasons).toEqual([
			"outside-project",
		]);
		// a project that is a home directory has no inside
		expect(
			classify(req({ tool: "Edit", input: { file_path: "/home/user/a" } }), {
				root: projectRootOf("/home/user"),
				knownHosts: new Set(),
			}).reasons,
		).toEqual(["outside-project"]);
		expect(classify(req({ tool: "mcp__x__y" }), ctx()).reasons).toEqual([
			"mcp",
		]);
		const fetch = (url: string, hosts: string[] = []) =>
			classify(req({ tool: "WebFetch", input: { url } }), ctx(hosts));
		expect(fetch("https://docs.example.org/x").reasons).toEqual(["new-domain"]);
		expect(fetch("https://docs.example.org/x", ["docs.example.org"])).toEqual({
			class: "ordinary",
			reasons: [],
			readOnly: false,
		});
		expect(fetch("not a url", ["docs.example.org"]).reasons).toEqual([
			"new-domain",
		]);
		expect(fetch("file:///etc/passwd").reasons).toEqual(["new-domain"]);
		const read = classify(req({ tool: "Read" }), ctx());
		expect(read).toEqual({ class: "ordinary", reasons: [], readOnly: true });
		for (const tool of ["Agent", "Skill", "FutureTool", "Task"])
			expect(classify(req({ tool }), ctx())).toEqual({
				class: "critical",
				reasons: ["other-tool"],
				readOnly: false,
			});
		expect(
			classify(req({ event: "Elicitation", mcp: "forms" }), ctx()),
		).toEqual({ class: "critical", reasons: ["mcp"], readOnly: false });
		expect(classify(req({ tool: "AskUserQuestion" }), ctx())).toEqual({
			class: "ordinary",
			reasons: [],
			readOnly: true,
		});
		expect(classify(req({ tool: "ExitPlanMode" }), ctx())).toEqual({
			class: "ordinary",
			reasons: [],
			readOnly: false,
		});
		expect(classify(req({}), ctx()).class).toBe("critical");
		expect(READ_TOOLS).toContain("Grep");
		expect(WRITE_TOOLS).toContain("Edit");
	});
});

describe("a plan approval brings back the mode the session had before plan mode (real Claude Code 2.1.353)", () => {
	it("is ordinary only when that mode was default, and critical when it was another one or is not known", () => {
		for (const mode of ["acceptEdits", "auto", "bypassPermissions", "dontAsk"])
			expect(classify(req({ tool: "ExitPlanMode" }), ctx([], mode))).toEqual({
				class: "critical",
				reasons: ["plan-restores-mode"],
				readOnly: false,
			});
		expect(
			classify(req({ tool: "ExitPlanMode" }), {
				...ctx(),
				priorMode: undefined,
			}).reasons,
		).toEqual(["plan-restores-mode"]);
		expect(
			classify(req({ tool: "ExitPlanMode" }), ctx([], "default")).class,
		).toBe("ordinary");
		// default as the last mode seen is stale when plan mode was entered another way (Shift-Tab fires no event)
		expect(
			classify(req({ tool: "ExitPlanMode" }), {
				...ctx([], "default"),
				enteredPlan: false,
			}),
		).toEqual({
			class: "critical",
			reasons: ["plan-restores-mode"],
			readOnly: false,
		});
		// other tools do not care about the earlier mode
		expect(
			classify(req({ tool: "AskUserQuestion" }), ctx([], "acceptEdits")).class,
		).toBe("ordinary");
	});
});

describe("offeredSuggestions", () => {
	const rules = {
		type: "addRules",
		rules: [{ toolName: "Bash", ruleContent: "npm test" }],
		behavior: "allow",
		destination: "localSettings",
	};
	it("offers only Claude Code's own suggestions, with plain words", () => {
		const all = offeredSuggestions(
			req({
				tool: "Bash",
				suggestions: [
					rules,
					{ type: "setMode", mode: "acceptEdits" },
					{ type: "setMode", mode: "bypassPermissions" },
					{ type: "addRules", rules: [] },
					{ type: "setMode", mode: "godMode" },
					{ type: "replaceRules" },
				],
			}),
			"all",
		);
		expect(all.map((s) => s.index)).toEqual([0, 1, 2]);
		expect(all[0]).toMatchObject({
			type: "addRules",
			label: "Allow Bash(npm test) for the rest of this session",
			bypass: false,
		});
		expect(all[1]).toMatchObject({
			type: "setMode",
			mode: "acceptEdits",
			label: "File edits stop asking for the rest of this session",
			bypass: false,
		});
		expect(all[1]?.warning).toBeUndefined();
		expect(all[2]).toMatchObject({
			mode: "bypassPermissions",
			label: "Turns off every permission prompt for the rest of this session",
			bypass: true,
			warning:
				"Only works if this session was started with bypass mode available. Every later command runs without asking.",
		});
		const directories = offeredSuggestions(
			req({
				tool: "Read",
				suggestions: [
					{ type: "addDirectories", directories: ["/work/a", "/work/b"] },
					{ type: "addDirectories", directories: [] },
					{ type: "addDirectories", directories: [5] },
				],
			}),
			"all",
		);
		expect(directories).toHaveLength(1);
		expect(directories[0]?.label).toBe(
			"Allow access to /work/a, /work/b for the rest of this session",
		);
		// auto mode warns, plan and default and dontAsk are plain
		const modes = offeredSuggestions(
			req({
				tool: "Bash",
				suggestions: ["auto", "plan", "default", "dontAsk"].map((mode) => ({
					type: "setMode",
					mode,
				})),
			}),
			"all",
		);
		expect(modes.map((s) => s.warning !== undefined)).toEqual([
			true,
			false,
			false,
			false,
		]);
	});

	it("never offers anything for questions, plans, forms or a read-only arm", () => {
		const suggestions = [rules, { type: "setMode", mode: "acceptEdits" }];
		for (const r of [
			req({ tool: "AskUserQuestion", suggestions }),
			req({ tool: "ExitPlanMode", suggestions }),
			req({ event: "Elicitation", suggestions }),
		])
			expect(offeredSuggestions(r, "all")).toEqual([]);
		expect(
			offeredSuggestions(req({ tool: "Bash", suggestions }), "read-only"),
		).toEqual([]);
	});

	it("does not offer a rule that is not an allow, or one it cannot show whole", () => {
		expect(
			offeredSuggestions(
				req({
					tool: "Bash",
					suggestions: [
						{ ...rules, behavior: "deny" },
						{
							type: "addRules",
							rules: [{ toolName: "Bash", ruleContent: "x".repeat(600) }],
							behavior: "allow",
						},
					],
				}),
				"all",
			),
		).toEqual([]);
	});

	it("shows hidden characters of a rule and lists every rule", () => {
		const many = {
			type: "addRules",
			rules: Array.from({ length: 10 }, (_, i) => ({
				toolName: "Bash",
				ruleContent: i === 0 ? "a\u202eb" : `cmd${i}`,
			})),
			behavior: "allow",
		};
		const [s] = offeredSuggestions(
			req({ tool: "Bash", suggestions: [many] }),
			"all",
		);
		// every rule the hook applies is on the label: none is hidden behind "and N more"
		expect(s?.label).toContain("Bash(a⟨U+202E⟩b)");
		for (let i = 1; i < 10; i++) expect(s?.label).toContain(`Bash(cmd${i})`);
		expect(s?.label).not.toMatch(/more/);
		expect(s?.label).toMatch(/ for the rest of this session$/);
		// a list too long to show whole is not offered at all
		const huge = {
			type: "addRules",
			rules: Array.from({ length: 200 }, (_, i) => ({
				toolName: "Bash",
				ruleContent: `command-number-${i}`,
			})),
			behavior: "allow",
		};
		expect(
			offeredSuggestions(req({ tool: "Bash", suggestions: [huge] }), "all"),
		).toEqual([]);
	});
});

describe("factorFor", () => {
	it("needs a fresh factor for critical allows and every Always", () => {
		const ordinary: Classification = {
			class: "ordinary",
			reasons: [],
			readOnly: false,
		};
		const critical: Classification = {
			class: "critical",
			reasons: ["bash"],
			readOnly: false,
		};
		const suggestion = {
			index: 0,
			type: "addRules",
			label: "x",
			bypass: false,
		} as const;
		expect(factorFor(critical, { verdict: "deny" })).toBe("window");
		expect(factorFor(ordinary, { verdict: "deny" })).toBe("window");
		expect(factorFor(ordinary, { verdict: "allow" })).toBe("window");
		expect(factorFor(ordinary, { verdict: "allow", suggestion })).toBe("fresh");
		expect(factorFor(critical, { verdict: "allow" })).toBe("fresh");
		expect(factorFor(critical, { verdict: "deny", suggestion })).toBe("window");
	});
});

describe("pushLine", () => {
	it("masks secrets before cutting the push line", () => {
		expect(
			pushLine(
				"curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123' https://x\nrm -rf /",
			),
		).not.toMatch(/abcdefghij|rm -rf/);
		const masked = pushLine("export TOKEN=s3cr3tvalue && make");
		expect(masked).toContain("TOKEN …");
		expect(masked).not.toContain("s3cr3t");
		expect(pushLine("x".repeat(200))).toHaveLength(80);
		expect(pushLine("echo \u202eabc")).toContain("⟨U+202E⟩");
	});

	it("masks a short bearer value and a long mixed run, and keeps a plain command", () => {
		expect(pushLine("curl -H 'Authorization: Bearer sk1234' x")).not.toContain(
			"sk1234",
		);
		expect(pushLine("git push origin Ab12Cd34Ef56Gh78Ij90Kl12")).toBe(
			"git push origin …",
		);
		expect(pushLine("npm test -- --watch")).toBe("npm test -- --watch");
		expect(pushLine("password=hunter2 ./run")).not.toContain("hunter2");
		expect(pushLine("x\ny")).toBe("x");
		expect(pushLine(`${"a".repeat(79)}bc`)).toBe(`${"a".repeat(79)}…`);
	});
});

describe("fields that change what runs", () => {
	const bashInput = {
		command: "npm install",
		description: "install",
		run_in_background: false,
		timeout: 120000,
	};

	it("keeps a plain Bash call at bash only and adds a reason for each risky flag", () => {
		expect(
			classify(req({ tool: "Bash", input: bashInput }), ctx()).reasons,
		).toEqual(["bash"]);
		const c = classify(
			req({
				tool: "Bash",
				input: {
					...bashInput,
					dangerouslyDisableSandbox: true,
					wantsUnfiltered: true,
				},
			}),
			ctx(),
		);
		expect(c.class).toBe("critical");
		expect(c.reasons).toEqual(["bash", "dangerous-flag", "unknown-input"]);
	});

	it("makes an ordinary edit critical for any dangerous* switch or unknown field", () => {
		const edit = (extra: Record<string, unknown>) =>
			classify(
				req({
					tool: "Edit",
					input: {
						file_path: "/work/demo/a.ts",
						old_string: "a",
						new_string: "b",
						...extra,
					},
					realFile: "/work/demo/a.ts",
					realRoot: "/work/demo",
				}),
				ctx(),
			);
		expect(edit({}).class).toBe("ordinary");
		expect(edit({ replace_all: true }).class).toBe("ordinary");
		expect(edit({ futureField: 1 })).toMatchObject({
			class: "critical",
			reasons: ["unknown-input"],
		});
		expect(edit({ dangerouslyBypass: true }).reasons).toContain(
			"dangerous-flag",
		);
		expect(edit({ dangerousThing: "yes" }).reasons).toContain("dangerous-flag");
		// off, it is still a field neo does not know
		expect(edit({ dangerouslyDisableSandbox: false }).reasons).toEqual([
			"unknown-input",
		]);
		// a known name with an unexpected type
		expect(edit({ replace_all: "true" }).reasons).toEqual(["unknown-input"]);
	});

	it("makes a question or a plan critical when it carries a field neo does not show", () => {
		const q = {
			questions: [
				{
					question: "Q?",
					header: "h",
					multiSelect: false,
					options: [{ label: "a", description: "d" }],
				},
			],
		};
		expect(
			classify(
				req({ event: "PreToolUse", tool: "AskUserQuestion", input: q }),
				ctx(),
			).class,
		).toBe("ordinary");
		const withPreview = {
			questions: [
				{
					...q.questions[0],
					options: [{ label: "a", description: "d", preview: "x" }],
				},
			],
		};
		expect(
			classify(
				req({
					event: "PreToolUse",
					tool: "AskUserQuestion",
					input: withPreview,
				}),
				ctx(),
			).reasons,
		).toEqual(["unknown-input"]);
		expect(
			classify(
				req({
					event: "PreToolUse",
					tool: "ExitPlanMode",
					input: { plan: "p" },
				}),
				ctx(),
			).class,
		).toBe("ordinary");
		expect(
			classify(
				req({
					event: "PreToolUse",
					tool: "ExitPlanMode",
					input: { plan: "p", allowedPrompts: [{ tool: "Bash", prompt: "x" }] },
				}),
				ctx(),
			).reasons,
		).toEqual(["unknown-input"]);
	});

	it("knows the real input fields of the read tools", () => {
		for (const [tool, input] of [
			["Read", { file_path: "/work/demo/a", offset: 1, limit: 2 }],
			[
				"Grep",
				{
					pattern: "x",
					path: "/work/demo",
					"-i": true,
					output_mode: "content",
					head_limit: 5,
				},
			],
			["Glob", { pattern: "*.ts", path: "/work/demo" }],
			["LS", { path: "/work/demo" }],
			["WebSearch", { query: "x" }],
		] as const)
			expect(classify(req({ tool, input }), ctx()).class, tool).toBe(
				"ordinary",
			);
		expect(
			classify(
				req({
					tool: "Read",
					input: { file_path: "/work/demo/a", secretFlag: 1 },
				}),
				ctx(),
			).reasons,
		).toEqual(["unknown-input"]);
	});
});

describe("symlinks and sensitive roots", () => {
	const write = (
		path: string,
		real: { file?: string; root?: string },
		cwd = "/work/demo",
	) =>
		classify(
			req({
				tool: "Write",
				cwd,
				input: { file_path: path, content: "x" },
				...(real.file !== undefined ? { realFile: real.file } : {}),
				...(real.root !== undefined ? { realRoot: real.root } : {}),
			}),
			{ root: projectRootOf(cwd), knownHosts: new Set() },
		);

	it("takes the worse of the written path and the resolved one", () => {
		const plain = write("/work/demo/docs/a.md", {
			file: "/work/demo/docs/a.md",
			root: "/work/demo",
		});
		expect(plain.class).toBe("ordinary");
		// docs/hooks -> ../.git/hooks
		expect(
			write("/work/demo/docs/hooks/pre-commit", {
				file: "/work/demo/.git/hooks/pre-commit",
				root: "/work/demo",
			}).reasons,
		).toEqual(["sensitive-path"]);
		// notes -> /home/user
		expect(
			write("/work/demo/notes/.bashrc", {
				file: "/home/user/.bashrc",
				root: "/work/demo",
			}).reasons,
		).toEqual(["outside-project"]);
		// the project root itself is a link to somewhere else
		expect(
			write("/work/demo/a", { file: "/srv/other/a", root: "/srv/other" }).class,
		).toBe("ordinary");
		expect(
			write("/work/demo/a", { file: "/srv/other/a", root: "/work/demo" })
				.reasons,
		).toEqual(["outside-project"]);
	});

	it("counts a request without a resolved path as outside", () => {
		expect(write("/work/demo/a", {}).reasons).toEqual(["outside-project"]);
		expect(write("/work/demo/a", { root: "/work/demo" }).reasons).toEqual([
			"outside-project",
		]);
		expect(write("/work/demo/a", { file: "/work/demo/a" }).reasons).toEqual([
			"outside-project",
		]);
	});

	it("gives a project inside a login's own configuration no inside", () => {
		for (const root of [
			"/home/user/.claude",
			"/home/user/.claude/plugins",
			"/home/user/.ssh",
			"/home/user/.config/neo",
			"/home/user/.gnupg",
			"/home/user/.aws",
			"/home/user/.kube",
			"/home/user/.local/bin",
			"/home/user/.docker",
			"/home/user/.oh-my-zsh/custom",
			"/home/user/.vim",
			"/etc",
			"/etc/nginx",
			"/Users/user/.CLAUDE",
		])
			expect(projectRootOf(root), root).toBeNull();
		expect(projectRootOf("/home/user/work/app")).toBe("/home/user/work/app");
		for (const [cwd, file] of [
			["/home/user/.claude", "/home/user/.claude/settings.json"],
			["/home/user/.ssh", "/home/user/.ssh/authorized_keys"],
			["/etc/nginx", "/etc/nginx/nginx.conf"],
		] as const)
			expect(write(file, { file, root: cwd }, cwd).reasons, file).toEqual([
				"outside-project",
			]);
		// the resolved root decides too: a link whose target is a sensitive folder
		expect(
			write("/work/demo/a", {
				file: "/home/user/.ssh/a",
				root: "/home/user/.ssh",
			}).reasons,
		).toEqual(["outside-project"]);
	});
});

describe("reads of credentials and outside the project", () => {
	const read = (tool: string, input: Record<string, unknown>) =>
		classify(req({ tool, input }), ctx());

	it("makes a read of a credential critical", () => {
		for (const file_path of [
			"/home/user/.ssh/id_ed25519",
			"/home/user/.aws/credentials",
			"/home/user/.config/neo/state.json",
			"/home/user/.claude/.credentials.json",
			"/work/demo/key.pem",
			"/work/demo/.env",
			"/work/demo/.env.local",
			"/home/user/.gnupg/pubring.kbx",
		])
			expect(read("Read", { file_path }), file_path).toMatchObject({
				class: "critical",
				reasons: ["sensitive-path"],
				readOnly: true,
			});
		expect(read("Grep", { pattern: "x", path: "/home/user/.ssh" }).class).toBe(
			"critical",
		);
		expect(read("Glob", { pattern: "/home/user/.aws/*" }).class).toBe(
			"critical",
		);
		expect(read("Read", { file_path: "/work/demo/.envelope.txt" }).class).toBe(
			"ordinary",
		);
	});

	it("keeps an outside read ordinary and says so", () => {
		expect(read("Read", { file_path: "/etc/hosts" })).toEqual({
			class: "ordinary",
			reasons: [],
			readOnly: true,
			readsOutside: true,
		});
		expect(
			read("Read", { file_path: "/work/demo/a.ts" }).readsOutside,
		).toBeUndefined();
		expect(read("Grep", { pattern: "x" }).readsOutside).toBeUndefined();
	});
});

describe("pushLine masks secrets after an underscore", () => {
	it("masks DB_PASSWORD, GITHUB_TOKEN and MYSQL_PWD", () => {
		for (const [line, secret] of [
			["DB_PASSWORD=hunter2 ./run", "hunter2"],
			["export GITHUB_TOKEN=abc123 && x", "abc123"],
			["MYSQL_PWD=x mysql -u root", "=x"],
			["curl --header Authorization: Bearer ab1", "ab1"],
		] as const) {
			const out = pushLine(line);
			expect(out, line).not.toContain(secret);
			expect(out, line).toContain("…");
		}
		expect(pushLine("ls -la /tmp")).toBe("ls -la /tmp");
	});
});
