import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUNDLE } from "./bundle.gen.js";
import {
	encodeBundle,
	readBundle,
	renderBundleModule,
	SHARED_COPIES,
} from "./bundle.js";

const pluginDir = dirname(fileURLToPath(import.meta.url));
const genPath = join(pluginDir, "bundle.gen.ts");

describe("the embedded bundle", () => {
	// The mod cannot import a package: the shared modules it needs are copied beside it, byte for byte.
	it("the mod's copies of the shared modules are the modules", () => {
		for (const name of SHARED_COPIES) {
			const source = readFileSync(
				join(pluginDir, "../../../../../packages/shared/src", name),
				"utf8",
			);
			const copy = join(pluginDir, "../mod/hooks/memory", name);
			if (process.env.NEO_UPDATE_BUNDLE === "1") writeFileSync(copy, source);
			expect(readFileSync(copy, "utf8"), name).toBe(source);
		}
	});

	it("the generated module is the plugin directory as it is", () => {
		const text = renderBundleModule(readBundle(pluginDir));
		if (process.env.NEO_UPDATE_BUNDLE === "1") writeFileSync(genPath, text);
		expect(readFileSync(genPath, "utf8")).toBe(text);
	});

	it("a changed file needs a new version", () => {
		// KNOWN maps every released bundle version to its sha256; a content change under the same version fails here.
		const KNOWN: Record<string, string> = {
			"1.0.0":
				"b5ebbbcf68e954dd2d78e192f66efc84049cd71e001fcac2fbfe0a84e5069772",
			"1.1.0":
				"2a223d75b07b5815a26af7aac21baba8d82a55d2e08506c38f74e48f6f5b56d4",
			"1.2.0":
				"39cd674f8829fb29fcf64d5b7e5b7448db8231e98e0afaccf9939d1500e92893",
			"1.2.1":
				"f07211abbbc2632d81acbfdb4e504512defcaa70eb0b662808c88d6865548ffd",
			"1.2.2":
				"d350d0567ca5bbfe8d4d8d1e84a5e7ec6a8fc62bf014a41537b9ba1f2c33d769",
			"1.2.3":
				"905e4b9163b660369326a306b2a2d3a1f5ba4073ce95217ec495277a1a49d6c0",
			"1.3.0":
				"0f1648b56c87623f2b52ce626f3a185e0f94079734e49a7d831f0b5550005a82",
			"1.3.1":
				"0b9779516ed9fe32668a827d32dcae4ef67ac34f4027e89c582ef50a174d47aa",
			"1.3.2":
				"17b63a84d3678c2d9dc94268e790c8d4294721f6cc4cb0e8bff74e1411144034",
			"1.3.3":
				"4f3df049cd51eda10c74189af3f6913d731ef7ecde1f06180d0e2d4361019695",
			"1.3.4":
				"5e2039b1573ae570d40ca40a2c76cfa2b5f24ad320ed28c37ea78a4f764291c2",
			"1.3.5":
				"8685988f691f65e3006186062a458a6f180f6ea00e7693f064f8c63eaa9173cf",
			"1.4.0":
				"b9953deb418811a4f73028910612e268aeba623403b5cc9f2862cab3db759975",
			"1.5.0":
				"8e7a859ddad048bc536c3ac5725eecea06b532d1090de415617fdaf2cdfc3035",
			"1.6.0":
				"5dfbbc82015cb740d5187532e2d68ac51362ae937ffbae52ddc89d6a22b30041",
			"1.7.0":
				"f3f4af517dfee402fb85e4ff317e717a111c0c1a69cb1aa298fe76a88788da39",
			"1.8.0":
				"47a8249608160ff80fe069e11979ad28669cc10ccb66e196756df075122032c4",
			"1.9.0":
				"f0431eed8243bf61d28f94492d278782fbb76861eeefe915d9f2ef8ab0df306a",
			"1.10.0":
				"c6f0488b922bd8ddecc17f9210b26947055d0f62bf487f6629f5269761498f78",
			"1.11.0":
				"5d9d931cc8a179744d63db739dd8b8ede3c687b1e274f59325acb6c4daad5474",
			"1.12.0":
				"ba86945aafd9abde6cc868e4353319c786239e516b9fcbbd3b367298ac2cb49a",
			"1.13.0":
				"20eee1886b3eeac4c7b85550b1aa1fe2179b010a1ab0ba48989e5859e731fb24",
			"1.14.0":
				"e5f8e2f742e0d3cf581bbd7d955a2192cd2d1a14f64f42918ff2d7218b1d2dfe",
			"1.14.1":
				"50480ca701303663bfe1e01d01bf8ecc84b77bbdf8d8a38f7960933dee207399",
			"1.15.0":
				"3aee059f5800bf6eab4bc60163396c6b0eea7abb19e51055d35aa8be80daeb0a",
			"1.16.0":
				"b5fd25bba411ba87805729215bee60b66a99720699f748f6e94d7b4efa9718da",
			"1.17.0":
				"9cbb3a9e4ceeb0a3b33503b0dc156305d9f13e792a134adada0f7b983409d93c",
			"1.18.0":
				"5514c38cd4f2263c2ea31a9a1b039a9cfa57e63f234a7c4784f325748da29a73",
		};
		expect(BUNDLE.sha256).toBe(KNOWN[BUNDLE.version]);
		const manifest = BUNDLE.files.find(
			(f) => f.path === "neo/.claude-plugin/plugin.json",
		);
		expect(JSON.parse(manifest?.content ?? "{}").version).toBe(BUNDLE.version);
	});

	it("ships the marketplace file and the plugin files with the mod, the script executable", () => {
		expect(BUNDLE.files.map((f) => [f.path, f.mode])).toEqual([
			[".claude-plugin/marketplace.json", 0o644],
			["neo/.claude-plugin/plugin.json", 0o644],
			["neo/hooks/hooks.json", 0o644],
			["neo/hooks/neo-event.sh", 0o755],
			["neo/hooks/neo-approve.sh", 0o755],
			["neo/hooks/register.ts", 0o644],
			["neo/hooks/memory/activity.ts", 0o644],
			["neo/hooks/memory/agent-files.ts", 0o644],
			["neo/hooks/memory/ask.ts", 0o644],
			["neo/hooks/memory/claude-mem.ts", 0o644],
			["neo/hooks/memory/counts.ts", 0o644],
			["neo/hooks/memory/file-hint.ts", 0o644],
			["neo/hooks/memory/folders.ts", 0o644],
			["neo/hooks/memory/gate.ts", 0o644],
			["neo/hooks/memory/memory.ts", 0o644],
			["neo/hooks/memory/note-status.ts", 0o644],
			["neo/hooks/memory/note-store.ts", 0o644],
			["neo/hooks/memory/notes.ts", 0o644],
			["neo/hooks/memory/memory-claude-mem-map.ts", 0o644],
			["neo/hooks/memory/memory-code.ts", 0o644],
			["neo/hooks/memory/memory-diff.ts", 0o644],
			["neo/hooks/memory/memory-fence.ts", 0o644],
			["neo/hooks/memory/memory-gives.ts", 0o644],
			["neo/hooks/memory/memory-note-clean.ts", 0o644],
			["neo/hooks/memory/memory-outputs.ts", 0o644],
			["neo/hooks/memory/memory-quote.ts", 0o644],
			["neo/hooks/memory/memory-reach.ts", 0o644],
			["neo/hooks/memory/memory-rows.ts", 0o644],
			["neo/hooks/memory/memory-secrets.ts", 0o644],
			["neo/hooks/memory/memory-shell.ts", 0o644],
			["neo/hooks/memory/memory-told.ts", 0o644],
			["neo/hooks/memory/memory-tools.ts", 0o644],
			["neo/hooks/memory/memory-values.ts", 0o644],
			["neo/hooks/memory/question.ts", 0o644],
			["neo/hooks/memory/rows.ts", 0o644],
			["neo/hooks/memory/scan.ts", 0o644],
			["neo/hooks/memory/send.ts", 0o644],
			["neo/hooks/memory/state.ts", 0o644],
			["neo/hooks/memory/summary.ts", 0o644],
			["neo/hooks/memory/tool.ts", 0o644],
			["neo/hooks/memory/tools.ts", 0o644],
		]);
		const market = JSON.parse(
			BUNDLE.files.find((f) => f.path === ".claude-plugin/marketplace.json")
				?.content ?? "{}",
		);
		expect(market.name).toBe("neo-os");
		expect(market.plugins[0]).toMatchObject({
			name: "neo",
			source: "./neo",
			version: BUNDLE.version,
		});
	});

	it("says when a conversation is sent, and asks for the address and the token of memory", () => {
		const read = (path: string) =>
			JSON.parse(BUNDLE.files.find((f) => f.path === path)?.content ?? "{}");
		const manifest = read("neo/.claude-plugin/plugin.json");
		for (const text of [
			manifest.description,
			read(".claude-plugin/marketplace.json").plugins[0].description,
		]) {
			expect(text).toContain("only for a project you answered Yes");
			expect(text).toContain("Before an answer only the folder's name");
			// a list ticked in the terminal says more before the click
			expect(text).toContain("their names, places and counts");
			// what leaves a computer also without a Yes
			expect(text).toContain(
				"A No or Only facts you answered is remembered and said to neod again, by the folder's random id",
			);
			expect(text).not.toContain("metadata only");
		}
		expect(manifest.userConfig.memory_token.sensitive).toBe(true);
		for (const field of Object.values<{ required?: boolean }>(
			manifest.userConfig,
		))
			expect(field.required).not.toBe(true);
		const script = BUNDLE.files.find(
			(f) => f.path === "neo/hooks/neo-event.sh",
		)?.content;
		expect(script).toContain("only for a project the owner answered Yes to");
	});

	it("carries every file the mod imports", () => {
		const paths = new Set(BUNDLE.files.map((f) => f.path));
		for (const file of BUNDLE.files.filter((f) => f.path.endsWith(".ts"))) {
			const folder = file.path.slice(0, file.path.lastIndexOf("/"));
			for (const [, target] of file.content.matchAll(
				/^(?:import|export)[^;]*? from "(\.[^"]+)\.js";/gm,
			))
				expect(paths, `${file.path} imports ${target}`).toContain(
					join(folder, `${target}.ts`),
				);
		}
	});

	it("names every environment variable as it is, or Claude Code does not load the mod", () => {
		const calls = BUNDLE.files
			.filter((f) => f.path.endsWith(".ts"))
			.flatMap(({ content }) => content.match(/\$\.env\.\w+\([^,)]*/g) ?? []);
		expect(calls.length).toBeGreaterThan(3);
		for (const call of calls) expect(call).toMatch(/^\$\.env\.\w+\("\w+"$/);
	});

	it("is version 1.18.0 and carries the mod from its one source, the hooks beside the module", () => {
		expect(BUNDLE.version).toBe("1.18.0");
		const mod = BUNDLE.files.find((f) => f.path === "neo/hooks/register.ts");
		expect(mod?.content).toBe(
			readFileSync(
				join(pluginDir, "..", "mod", "hooks", "register.ts"),
				"utf8",
			),
		);
		const hooks = JSON.parse(
			BUNDLE.files.find((f) => f.path === "neo/hooks/hooks.json")?.content ??
				"{}",
		);
		expect(hooks.modules).toEqual(["./register.ts"]);
		expect(Object.keys(hooks.hooks).length).toBeGreaterThan(10);
		const market = JSON.parse(
			BUNDLE.files.find((f) => f.path === ".claude-plugin/marketplace.json")
				?.content ?? "{}",
		);
		expect(market.plugins[0].description).toContain(
			"send the prompts and allowed commands you type in neod's chat view",
		);
		expect(market.plugins[0].description).toContain(
			"answer its permission dialogs, questions and plans from neod after you switch that on for a session.",
		);
	});

	it("1.3.x ships the decision hook in the foreground with 930 s, beside every event hook and the mod", () => {
		const text = (path: string) =>
			BUNDLE.files.find((f) => f.path === path)?.content ?? "";
		const hooks = JSON.parse(text("neo/hooks/hooks.json")) as {
			modules: string[];
			hooks: Record<
				string,
				{
					matcher?: string;
					hooks: { command: string; async?: boolean; timeout?: number }[];
				}[]
			>;
		};
		const approve = (event: string) =>
			(hooks.hooks[event] ?? []).filter((g) =>
				g.hooks.some((h) => h.command.includes("neo-approve")),
			);
		const asks = {
			type: "command",
			command: expect.stringMatching(
				/^"\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/neo-approve\.sh"$/,
			),
			timeout: 930,
		};
		for (const event of ["PermissionRequest", "PreToolUse", "Elicitation"]) {
			expect(approve(event), event).toHaveLength(1);
			expect(approve(event)[0]?.hooks, event).toEqual([asks]);
		}
		expect(approve("PreToolUse")[0]?.matcher).toBe(
			"AskUserQuestion|ExitPlanMode",
		);
		expect(approve("PermissionRequest")[0]?.matcher).toBeUndefined();
		// the event hooks stay where they were, async with 5 s
		for (const event of ["PermissionRequest", "PreToolUse"]) {
			const events = (hooks.hooks[event] ?? []).filter((g) =>
				g.hooks.some((h) => h.command.includes("neo-event")),
			);
			expect(events, event).toHaveLength(1);
			expect(events[0]?.hooks[0]).toMatchObject({ async: true, timeout: 5 });
		}
		expect(hooks.modules).toEqual(["./register.ts"]);
		expect(JSON.stringify(hooks)).not.toContain("neo-wait");
		const file = BUNDLE.files.find(
			(f) => f.path === "neo/hooks/neo-approve.sh",
		);
		expect(file?.mode).toBe(0o755);
		expect(file?.content).toBe(
			readFileSync(join(pluginDir, "hooks", "neo-approve.sh"), "utf8"),
		);
	});

	it("encodes one line per file and an end line, and the encoding round-trips", () => {
		const lines = encodeBundle(BUNDLE).split("\n");
		expect(lines.at(-1)).toBe("");
		expect(lines.at(-2)).toBe("end");
		const files = lines.slice(0, -2);
		expect(files).toHaveLength(BUNDLE.files.length);
		files.forEach((line, i) => {
			const [k, mode, path, data] = line.split(" ");
			const file = BUNDLE.files[i];
			expect(k).toBe("f");
			expect(mode).toBe(file?.mode === 0o755 ? "755" : "644");
			expect(path).toBe(file?.path);
			expect(Buffer.from(data ?? "", "base64").toString("utf8")).toBe(
				file?.content,
			);
		});
	});
});
