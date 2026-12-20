import { describe, expect, it } from "vitest";
import {
	BUILTIN_COMMANDS,
	type FsView,
	filterCommands,
	frontmatter,
	listSlashCommands,
	parseSlash,
} from "./commands.js";

// An in-memory file system: path -> text; a directory exists when a path starts with it.
function memoryFs(files: Record<string, string>): FsView {
	return {
		readFile: (path) => files[path] ?? null,
		readdir(path) {
			const prefix = path.endsWith("/") ? path : `${path}/`;
			const names = new Map<string, boolean>();
			for (const file of Object.keys(files)) {
				if (!file.startsWith(prefix)) continue;
				const rest = file.slice(prefix.length);
				const slash = rest.indexOf("/");
				names.set(slash < 0 ? rest : rest.slice(0, slash), slash >= 0);
			}
			return names.size === 0
				? null
				: [...names].map(([name, dir]) => ({ name, dir }));
		},
	};
}

const HOME = "/home/dev/.claude";
const files: Record<string, string> = {
	[`${HOME}/commands/standup.md`]:
		"---\ndescription: Daily standup\nargument-hint: [team]\n---\nBody",
	[`${HOME}/commands/git/sync.md`]:
		"---\ndescription: Sync branches\n---\nBody",
	[`${HOME}/skills/deploy-notes/SKILL.md`]:
		"---\nname: deploy-notes\ndescription: Write deploy notes\n---\n",
	[`${HOME}/skills/hidden/SKILL.md`]:
		"---\nname: hidden\nuser-invocable: false\ndescription: not for typing\n---\n",
	"/work/demo/.claude/commands/lint-all.md": "Run the linters",
	[`${HOME}/plugins/installed_plugins.json`]: JSON.stringify({
		plugins: {
			"demo-plugin@market": [{ installPath: "/plugins/demo-plugin/1.0" }],
			"off-plugin@market": [{ installPath: "/plugins/off-plugin/1.0" }],
		},
	}),
	[`${HOME}/settings.json`]: JSON.stringify({
		enabledPlugins: { "off-plugin@market": false },
	}),
	"/plugins/demo-plugin/1.0/commands/demo.md":
		"---\ndescription: Open the demo panel\n---\n",
	"/plugins/demo-plugin/1.0/skills/review/SKILL.md":
		"---\nname: review\ndescription: Review a thing\n---\n",
	"/plugins/off-plugin/1.0/commands/nope.md": "x",
};

describe("frontmatter", () => {
	it("reads simple keys and strips quotes", () => {
		expect(
			frontmatter(
				'---\nname: "x y"\ndescription: hello\nargument-hint: [a] [b]\n---\nbody',
			),
		).toEqual({
			name: "x y",
			description: "hello",
			"argument-hint": "[a] [b]",
		});
		expect(frontmatter("no frontmatter")).toEqual({});
	});
});

describe("listSlashCommands", () => {
	const list = listSlashCommands({
		fs: memoryFs(files),
		claudeHome: HOME,
		cwd: "/work/demo",
	});
	const names = list.map((c) => c.name);

	it("includes the built-ins", () => {
		for (const builtin of BUILTIN_COMMANDS)
			expect(names).toContain(builtin.name);
		expect(list.find((c) => c.name === "usage")).toMatchObject({
			source: "builtin",
			kind: "text",
		});
		expect(list.find((c) => c.name === "plugin")).toMatchObject({
			kind: "tui",
		});
		expect(list.find((c) => c.name === "exit")).toMatchObject({ kind: "life" });
	});

	it("finds user and project commands and skills, with descriptions and argument hints", () => {
		expect(list.find((c) => c.name === "standup")).toMatchObject({
			source: "user",
			kind: "prompt",
			description: "Daily standup",
			argumentHint: "[team]",
		});
		expect(names).toContain("git:sync");
		expect(names).toContain("deploy-notes");
		expect(list.find((c) => c.name === "lint-all")).toMatchObject({
			source: "project",
		});
	});

	it("namespaces plugin commands and skills, and honours enabledPlugins and user-invocable", () => {
		expect(list.find((c) => c.name === "demo-plugin:demo")).toMatchObject({
			source: "plugin",
			plugin: "demo-plugin",
			description: "Open the demo panel",
		});
		expect(names).toContain("demo-plugin:review");
		expect(names.some((n) => n.startsWith("off-plugin"))).toBe(false);
		expect(names).not.toContain("hidden");
	});

	it("survives a missing home", () => {
		const bare = listSlashCommands({
			fs: memoryFs({}),
			claudeHome: HOME,
			cwd: "/x",
		});
		expect(bare.map((c) => c.name)).toEqual(
			[...BUILTIN_COMMANDS.map((c) => c.name)].sort((a, b) =>
				a.localeCompare(b),
			),
		);
	});

	it("drops a file name that could not be a command", () => {
		const odd = listSlashCommands({
			fs: memoryFs({
				[`${HOME}/commands/bad name.md`]: "x",
				[`${HOME}/commands/ok.md`]: "x",
			}),
			claudeHome: HOME,
			cwd: "/x",
		});
		expect(odd.some((c) => c.name === "ok")).toBe(true);
		expect(odd.some((c) => c.name === "bad name")).toBe(false);
	});
});

describe("filterCommands", () => {
	const list = listSlashCommands({
		fs: memoryFs(files),
		claudeHome: HOME,
		cwd: "/work/demo",
	});

	it("matches a plugin command by its bare name, prefix before substring", () => {
		expect(filterCommands(list, "/dem")[0]?.name).toBe("demo-plugin:demo");
		expect(filterCommands(list, "comp").map((c) => c.name)).toContain(
			"compact",
		);
		expect(filterCommands(list, "zzzz")).toEqual([]);
	});
});

describe("parseSlash", () => {
	it("splits name and args, and refuses text that is not a command", () => {
		expect(parseSlash("/model sonnet")).toEqual({
			name: "model",
			args: "sonnet",
		});
		expect(parseSlash("/demo-plugin:demo")).toEqual({
			name: "demo-plugin:demo",
			args: "",
		});
		expect(parseSlash("  /compact  focus on tests\nmore")).toEqual({
			name: "compact",
			args: "focus on tests\nmore",
		});
		expect(parseSlash("look at /etc/hosts")).toBeNull();
		expect(parseSlash("/ spaced")).toBeNull();
	});
});
