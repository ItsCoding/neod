import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { convertAny } from "@neo/catalog";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type GitExec,
	type GitRunOptions,
	localConfigArgs,
} from "../git/git.js";
import {
	COOLIFY_URL,
	defaultBranch,
	fetchCoolify,
	fetchSource,
	sparseCheckout,
} from "./fetch.js";

const COMMIT = "a".repeat(40);
let root: string;
let dir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-fetch-test-"));
	dir = join(root, "catalog/coolify");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(path: string, content: string | Buffer = "x"): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

const TEMPLATE = "services:\n  web:\n    image: a\n";

/** A git that writes a small checkout instead of downloading one. */
function fakeGit(
	o: { files?: (worktree: string) => void; fail?: string[] } = {},
) {
	const calls: { argv: string[]; opts: GitRunOptions }[] = [];
	const exec: GitExec = async (argv, opts) => {
		calls.push({ argv, opts });
		const verb = argv[localConfigArgs().length] as string;
		if (o.fail?.includes(verb))
			return { code: 128, stdout: "", stderr: "fatal: no network" };
		if (verb === "clone") {
			const tree = argv.at(-1) as string;
			mkdirSync(join(tree, ".git"), { recursive: true });
		}
		if (verb === "checkout" || verb === "reset") {
			const tree = opts.env.GIT_WORK_TREE as string;
			(o.files ?? ((t) => put(join(t, "templates/compose/a.yaml"), TEMPLATE)))(
				tree,
			);
		}
		return {
			code: 0,
			stdout: verb === "rev-parse" ? `${COMMIT}\n` : "",
			stderr: "",
		};
	};
	return { exec, calls };
}

const verbsOf = (git: ReturnType<typeof fakeGit>) =>
	git.calls.map((c) => c.argv.slice(localConfigArgs().length));

describe("fetchCoolify", () => {
	test("makes a shallow, sparse checkout with fixed arguments", async () => {
		const git = fakeGit();
		const checkout = await fetchCoolify({ dir, exec: git.exec, mock: false });
		const fresh = dir + "-coolify.new";
		expect(COOLIFY_URL).toBe("https://github.com/coollabsio/coolify");
		expect(git.calls.map((c) => c.argv)).toEqual(
			[
				[
					"clone",
					"--depth",
					"1",
					"--filter=blob:none",
					"--no-checkout",
					"--no-tags",
					"--no-recurse-submodules",
					"--branch",
					"main",
					"--",
					COOLIFY_URL,
					fresh,
				],
				[
					"sparse-checkout",
					"set",
					"--no-cone",
					"/templates/compose/*.yaml",
					"/templates/compose/*.yml",
					"/public/svgs/*.png",
				],
				["checkout"],
				["rev-parse", "HEAD"],
			].map((args) => [
				...localConfigArgs().map((v) =>
					v.startsWith("core.hooksPath=")
						? "core.hooksPath=" + fresh + "-empty-hooks"
						: v,
				),
				...args,
			]),
		);
		for (const { opts } of git.calls) {
			expect(opts.env).toMatchObject({
				GIT_ALLOW_PROTOCOL: "https",
				HOME: "",
				GIT_LFS_SKIP_SMUDGE: "1",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
			});
		}
		expect(git.calls[0]?.argv).toContain(
			"core.hooksPath=" + fresh + "-empty-hooks",
		);
		expect(checkout.commit).toBe(COMMIT);
		expect(checkout.templates).toEqual([{ file: "a.yaml", text: TEMPLATE }]);
		expect(existsSync(join(dir, "templates/compose/a.yaml"))).toBe(false);
		expect(existsSync(fresh)).toBe(false);
	});

	test("always clones afresh and cleans failures without modifying old data", async () => {
		put(join(dir, "old"), TEMPLATE);
		const git = fakeGit({ fail: ["checkout"] });
		await expect(
			fetchCoolify({ dir, exec: git.exec, mock: false }),
		).rejects.toThrow();
		expect(verbsOf(git)[0]?.[0]).toBe("clone");
		expect(existsSync(dir + "-coolify.new")).toBe(false);
		expect(readFileSync(join(dir, "old"), "utf8")).toBe(TEMPLATE);
	});
	test("reads only regular template files of at most 256 KiB", async () => {
		put(join(root, "secret.yaml"), "secret");
		const git = fakeGit({
			files: (tree) => {
				const folder = join(tree, "templates/compose");
				put(join(folder, "a.yaml"), TEMPLATE);
				put(join(folder, "big.yaml"), "x".repeat(256 * 1024 + 1));
				put(join(folder, "nested/c.yaml"), TEMPLATE);
				put(join(folder, "readme.md"), "x");
				symlinkSync(join(root, "secret.yaml"), join(folder, "link.yaml"));
			},
		});
		const checkout = await fetchCoolify({ dir, exec: git.exec, mock: false });
		expect(checkout.templates.map((t) => t.file)).toEqual(["a.yaml"]);
	});

	test("reads nothing through a linked template folder", async () => {
		put(join(root, "elsewhere/x.yaml"), TEMPLATE);
		const git = fakeGit({
			files: (tree) => {
				mkdirSync(join(tree, "templates"), { recursive: true });
				symlinkSync(join(root, "elsewhere"), join(tree, "templates/compose"));
			},
		});
		const checkout = await fetchCoolify({ dir, exec: git.exec, mock: false });
		expect(checkout.templates).toEqual([]);
	});

	test("rejects SVG and paths outside the cache", async () => {
		const { icon } = await fetchCoolify({
			dir,
			exec: fakeGit().exec,
			mock: false,
		});
		for (const name of ["../evil", "svgs/demo-gallery.svg", "/etc/passwd"])
			expect(await icon(name)).toBeNull();
	});
	test("the mock host reads the fixtures and never starts git", async () => {
		const git = fakeGit();
		const checkout = await fetchCoolify({ dir, exec: git.exec, mock: true });
		expect(git.calls).toEqual([]);
		expect(checkout.templates.map((t) => t.file)).toContain(
			"demo-gallery.yaml",
		);
		expect(
			(await checkout.icon("svgs/demo-gallery.svg"))?.toString(),
		).toContain("PNG");
	});
});
test("Runtipi does not follow a linked seed folder", async () => {
	const git = fakeGit({
		files: (t) => {
			put(join(t, "apps/demo/config.json"), "{}");
			put(join(t, "apps/demo/docker-compose.json"), "{}");
			symlinkSync(root, join(t, "apps/demo/data"));
		},
	});
	const result = await fetchSource("runtipi", {
		dir,
		exec: git.exec,
		mock: false,
	});
	expect(result.templates[0]?.input?.incomplete).toBe(true);
	expect(existsSync(git.calls[0]?.argv.at(-1) ?? "")).toBe(false);
});

test("reads LinuxServer as a separate repository using the CasaOS layout", async () => {
	const git = fakeGit({
		files: (tree) =>
			put(
				join(tree, "Apps/Firefox/docker-compose.yml"),
				"services: {firefox: {image: linuxserver/firefox}}\nx-casaos: {main: firefox, title: {en_US: Firefox}}\n",
			),
	});
	const result = await fetchSource("linuxserver", {
		dir,
		exec: git.exec,
		mock: false,
	});
	expect(result.templates).toMatchObject([
		{
			file: "Firefox",
			input: {
				id: "Firefox",
				compose: expect.stringContaining("linuxserver/firefox"),
			},
		},
	]);
});

test("reads GeiserX as a separate repository using the Runtipi layout", async () => {
	const git = fakeGit({
		files: (tree) => {
			put(join(tree, "apps/notes/config.json"), '{"name":"Notes"}');
			put(
				join(tree, "apps/notes/docker-compose.yml"),
				"services: {notes: {image: geiserx/notes}}\n",
			);
		},
	});
	const result = await fetchSource("geiserx", {
		dir,
		exec: git.exec,
		mock: false,
	});
	expect(result.templates).toMatchObject([
		{
			file: "notes",
			input: {
				id: "notes",
				config: '{"name":"Notes"}',
				compose: expect.stringContaining("geiserx/notes"),
				yamlOnly: true,
			},
		},
	]);
});
describe("Dokploy", () => {
	const toml = '[config]\n[[config.domains]]\nserviceName = "web"\nport = 80\n';
	const compose = "services:\n  web:\n    image: dokploy/notes\n";
	const png = Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		Buffer.from("not really a picture"),
	]);

	test("reads a blueprint folder as compose, template.toml and meta.json", async () => {
		const git = fakeGit({
			files: (tree) => {
				const folder = join(tree, "blueprints/notes");
				put(join(folder, "docker-compose.yml"), compose);
				put(join(folder, "template.toml"), toml);
				put(join(folder, "meta.json"), '{"id":"notes","logo":"logo.png"}');
				put(join(folder, "logo.png"), png);
				put(join(folder, ".env"), "SECRET=1");
				put(join(tree, "blueprints/README.md"), "not a template");
			},
		});
		const result = await fetchSource("dokploy", {
			dir,
			exec: git.exec,
			mock: false,
		});
		expect(result.templates).toMatchObject([
			{
				file: "notes",
				input: {
					id: "notes",
					compose,
					config: toml,
					meta: '{"id":"notes","logo":"logo.png"}',
				},
			},
		]);
		expect(result.templates[0]?.icon).toMatch(/^[0-9a-f]{64}$/);
		expect(await result.icon(result.templates[0]?.icon ?? "")).toEqual(png);
		// the checkout names only what the reader uses, and never a dotfile or a script
		expect(
			git.calls.find((c) => c.argv.includes("sparse-checkout"))?.argv.slice(-4),
		).toEqual([
			"/blueprints/*/docker-compose.yml",
			"/blueprints/*/template.toml",
			"/blueprints/*/meta.json",
			"/blueprints/*/*.png",
		]);
	});

	test("a logo that is not a file of the folder gives no icon", async () => {
		const git = fakeGit({
			files: (tree) => {
				const folder = join(tree, "blueprints/notes");
				put(join(folder, "docker-compose.yml"), compose);
				put(join(folder, "template.toml"), toml);
				put(join(folder, "meta.json"), '{"id":"notes","logo":"../../x.png"}');
				put(join(tree, "x.png"), png);
			},
		});
		const result = await fetchSource("dokploy", {
			dir,
			exec: git.exec,
			mock: false,
		});
		expect(result.templates[0]?.icon).toBeUndefined();
	});

	test("an SVG logo is not read: the icon route serves none", async () => {
		const git = fakeGit({
			files: (tree) => {
				const folder = join(tree, "blueprints/notes");
				put(join(folder, "docker-compose.yml"), compose);
				put(join(folder, "template.toml"), toml);
				put(join(folder, "meta.json"), '{"id":"notes","logo":"logo.svg"}');
				put(join(folder, "logo.svg"), "<svg/>");
			},
		});
		const result = await fetchSource("dokploy", {
			dir,
			exec: git.exec,
			mock: false,
		});
		expect(result.templates[0]?.icon).toBeUndefined();
	});

	test("the folder name is the id: a meta.json for another app is a skip", async () => {
		const git = fakeGit({
			files: (tree) => {
				const folder = join(tree, "blueprints/notes");
				put(join(folder, "docker-compose.yml"), compose);
				put(join(folder, "template.toml"), toml);
				put(join(folder, "meta.json"), '{"id":"other","name":"Other"}');
			},
		});
		const { templates } = await fetchSource("dokploy", {
			dir,
			exec: git.exec,
			mock: false,
		});
		expect(templates).toHaveLength(1);
		expect(
			convertAny("dokploy", templates[0] ?? {}, undefined, "dokploy"),
		).toEqual({ skip: "meta.json names another app" });
	});

	test("a folder without any of the three files is not a template", async () => {
		const git = fakeGit({
			files: (tree) => put(join(tree, "blueprints/empty/logo.png"), png),
		});
		const { templates } = await fetchSource("dokploy", {
			dir,
			exec: git.exec,
			mock: false,
		});
		expect(templates).toEqual([]);
	});

	test("the mock host reads the synthetic blueprint", async () => {
		const { templates } = await fetchSource("dokploy", {
			dir,
			exec: fakeGit().exec,
			mock: true,
		});
		expect(templates.map((t) => t.file)).toEqual(["notes"]);
	});
});

describe("CapRover", () => {
	const compose =
		"captainVersion: 5\nservices:\n    $$cap_appname:\n        image: acme/notes\n";
	const png = Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		Buffer.from("not really a picture"),
	]);

	test("reads one YAML file per app, with its logo from the logos folder", async () => {
		const git = fakeGit({
			files: (tree) => {
				put(join(tree, "public/v5/apps/notes.yml"), compose);
				put(join(tree, "public/v5/apps/notes.txt"), "not an app");
				put(join(tree, "public/v5/apps/nested/x.yml"), compose);
				put(join(tree, "public/v5/logos/notes.png"), png);
			},
		});
		const result = await fetchSource("caprover", {
			dir,
			exec: git.exec,
			mock: false,
		});
		expect(result.templates).toMatchObject([
			{ file: "notes.yml", input: { id: "notes", config: "", compose } },
		]);
		expect(result.templates[0]?.icon).toMatch(/^[0-9a-f]{64}$/);
		expect(await result.icon(result.templates[0]?.icon ?? "")).toEqual(png);
		// the checkout names only the apps and their logos
		expect(
			git.calls.find((c) => c.argv.includes("sparse-checkout"))?.argv.slice(-2),
		).toEqual(["/public/v5/apps/*.yml", "/public/v5/logos/*.png"]);
	});

	test("the mock host reads the synthetic app", async () => {
		const { templates } = await fetchSource("caprover", {
			dir,
			exec: fakeGit().exec,
			mock: true,
		});
		expect(templates.map((t) => t.file)).toEqual(["notes.yml"]);
	});
});

describe("Haxxnet Compose Examples", () => {
	const compose = "services:\n  web:\n    image: acme/notes\n";

	test("reads one folder per app: its compose file and README, never its other files", async () => {
		const git = fakeGit({
			files: (tree) => {
				put(join(tree, "examples/notes/docker-compose.yml"), compose);
				put(join(tree, "examples/notes/README.md"), "# Notes\n");
				put(join(tree, "examples/notes/.env"), "TOKEN=private");
				put(join(tree, "examples/notes/setup.sh"), "#!/bin/sh\n");
				put(join(tree, "examples/plain/compose.yml"), compose);
				put(join(tree, "examples/empty/README.md"), "# Empty\n");
				put(
					join(tree, "README.md"),
					"# Index\n- [Notes Keeper](examples/notes) - A synthetic notes app.\n",
				);
			},
		});
		const result = await fetchSource("haxxnet", {
			dir,
			exec: git.exec,
			mock: false,
		});
		expect(result.templates).toMatchObject([
			{
				file: "notes",
				input: {
					id: "notes",
					config: "# Notes\n",
					compose,
					meta: JSON.stringify({
						name: "Notes Keeper",
						summary: "A synthetic notes app.",
					}),
				},
			},
			{ file: "plain", input: { id: "plain", config: "", compose } },
		]);
		expect(result.templates[1]?.input?.meta).toBeUndefined();
		expect(JSON.stringify(result.templates)).not.toContain("private");
		expect(result.templates.every((t) => t.icon === undefined)).toBe(true);
		// the checkout names the compose files and the READMEs of the examples, and nothing else
		expect(
			git.calls.find((c) => c.argv.includes("sparse-checkout"))?.argv.slice(-5),
		).toEqual([
			"/examples/*/docker-compose.yml",
			"/examples/*/docker-compose.yaml",
			"/examples/*/compose.yml",
			"/examples/*/README.md",
			"/README.md",
		]);
	});
});

test("raster cache evicts least recently used icons and prunes disabled keys", async () => {
	const { pruneIcons } = await import("./fetch.js");
	const { utimesSync, truncateSync } = await import("node:fs");
	const folder = dir + "-icons";
	for (const key of ["old", "new", "off"]) put(join(folder, key));
	for (const key of ["old", "new"])
		truncateSync(join(folder, key), 17 * 1024 * 1024);
	utimesSync(join(folder, "old"), 1, 1);
	await pruneIcons(dir, new Set(["old", "new"]));
	expect(existsSync(join(folder, "old"))).toBe(false);
	expect(existsSync(join(folder, "off"))).toBe(false);
	expect(existsSync(join(folder, "new"))).toBe(true);
});

describe("defaultBranch", () => {
	const signal = new AbortController().signal;
	const url = "https://github.com/acme/notes";

	test("reads the branch HEAD points to, with the hardened environment", async () => {
		const calls: { argv: string[]; opts: GitRunOptions }[] = [];
		const exec: GitExec = async (argv, opts) => {
			calls.push({ argv, opts });
			return {
				code: 0,
				stdout: `ref: refs/heads/trunk\tHEAD\n${COMMIT}\tHEAD\n`,
				stderr: "",
			};
		};
		expect(await defaultBranch(url, exec, signal)).toBe("trunk");
		expect(calls[0]?.argv.slice(localConfigArgs().length)).toEqual([
			"ls-remote",
			"--symref",
			"--",
			url,
			"HEAD",
		]);
		expect(calls[0]?.opts.env).toMatchObject({
			HOME: "",
			GIT_ALLOW_PROTOCOL: "https",
		});
	});

	test("refuses a branch name that git would read as an option", async () => {
		const exec: GitExec = async () => ({
			code: 0,
			stdout: "ref: refs/heads/-x\tHEAD\n",
			stderr: "",
		});
		await expect(defaultBranch(url, exec, signal)).rejects.toThrow(
			"The default branch is not readable",
		);
	});
});

describe("the readers follow no link", () => {
	const compose = "services:\n  web:\n    image: acme/notes\n";
	const dokployToml =
		'[config]\n[[config.domains]]\nserviceName = "web"\nport = 80\n';
	const capRover =
		"captainVersion: 5\nservices:\n    $$cap_appname:\n        image: acme/notes\n";
	/** A file outside the checkout that must stay unread. */
	const outside = (name: string, text: string) => {
		const path = join(root, "outside", name);
		put(path, text);
		return path;
	};
	const read = (
		source: "caprover" | "haxxnet" | "dokploy",
		files: (tree: string) => void,
	) => fetchSource(source, { dir, exec: fakeGit({ files }).exec, mock: false });

	test("a linked CapRover app file is not read", async () => {
		const target = outside("notes.yml", capRover);
		const result = await read("caprover", (tree) => {
			mkdirSync(join(tree, "public/v5/apps"), { recursive: true });
			symlinkSync(target, join(tree, "public/v5/apps/notes.yml"));
			put(join(tree, "public/v5/apps/real.yml"), capRover);
		});
		expect(result.templates.map((t) => t.file)).toEqual(["real.yml"]);
	});

	test("a linked Compose file is not read: the folder is no app", async () => {
		const target = outside("docker-compose.yml", compose);
		const result = await read("haxxnet", (tree) => {
			mkdirSync(join(tree, "examples/notes"), { recursive: true });
			symlinkSync(target, join(tree, "examples/notes/docker-compose.yml"));
			put(join(tree, "examples/notes/README.md"), "# Notes\n");
		});
		expect(result.templates).toEqual([]);
	});

	test("a linked example README is not read", async () => {
		const target = outside("README.md", "# Stolen\n");
		const result = await read("haxxnet", (tree) => {
			put(join(tree, "examples/notes/docker-compose.yml"), compose);
			symlinkSync(target, join(tree, "examples/notes/README.md"));
		});
		expect(result.templates).toMatchObject([
			{ file: "notes", input: { id: "notes", config: "", compose } },
		]);
		expect(JSON.stringify(result.templates)).not.toContain("Stolen");
	});

	test("a linked top-level README gives no index", async () => {
		const target = outside(
			"README.md",
			"- [Stolen Name](examples/notes) - Stolen summary.\n",
		);
		const result = await read("haxxnet", (tree) => {
			put(join(tree, "examples/notes/docker-compose.yml"), compose);
			symlinkSync(target, join(tree, "README.md"));
		});
		expect(result.templates).toHaveLength(1);
		expect(result.templates[0]?.input?.meta).toBeUndefined();
		expect(JSON.stringify(result.templates)).not.toContain("Stolen");
	});

	test("a linked Dokploy blueprint folder is not read", async () => {
		const folder = join(root, "outside/notes");
		put(join(folder, "docker-compose.yml"), compose);
		put(join(folder, "template.toml"), dokployToml);
		put(join(folder, "meta.json"), '{"id":"notes"}');
		const result = await read("dokploy", (tree) => {
			mkdirSync(join(tree, "blueprints"), { recursive: true });
			symlinkSync(folder, join(tree, "blueprints/notes"));
		});
		expect(result.templates).toEqual([]);
	});
});

describe("the size watcher", () => {
	/** A git that fills the checkout beyond the limit and then hangs until it is stopped. */
	function filling() {
		const git = fakeGit();
		const exec: GitExec = async (argv, opts) => {
			const verb = argv[localConfigArgs().length];
			if (verb !== "checkout") return git.exec(argv, opts);
			// 200 MiB, a sparse file: nothing is written
			const tree = opts.env.GIT_WORK_TREE as string;
			put(join(tree, "big"), "x");
			truncateSync(join(tree, "big"), 200 * 1024 * 1024);
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 10000);
				opts.signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					resolve();
				});
			});
			return { code: 1, stdout: "", stderr: "stopped" };
		};
		return exec;
	}

	test("sparseCheckout stops a checkout that outgrows the limit, for every caller", async () => {
		const tree = join(root, "tree");
		const hooks = join(root, "hooks");
		mkdirSync(hooks);
		await expect(
			sparseCheckout({
				url: "https://example.test/x.git",
				branch: "main",
				patterns: ["/a"],
				root: tree,
				hooks,
				exec: filling(),
				signal: AbortSignal.timeout(20000),
			}),
		).rejects.toThrow("Checkout exceeded disk limit");
	});

	test("the caller's own stop is not reported as the limit", async () => {
		const tree = join(root, "tree2");
		const hooks = join(root, "hooks2");
		mkdirSync(hooks);
		const stop = new AbortController();
		const exec = fakeGit().exec;
		stop.abort();
		await expect(
			sparseCheckout({
				url: "https://example.test/x.git",
				branch: "main",
				patterns: ["/a"],
				root: tree,
				hooks,
				exec,
				signal: stop.signal,
			}),
		).rejects.not.toThrow("Checkout exceeded disk limit");
	});

	test("fetchSource reports the same limit", async () => {
		await expect(
			fetchSource("coolify", { dir, exec: filling(), mock: false }),
		).rejects.toThrow("Checkout exceeded disk limit");
		expect(existsSync(`${dir}-coolify.new`)).toBe(false);
	});
});

test("the icons of one source stay below the budget, whatever the checkout holds", async () => {
	const { ICON_BYTES_PER_SOURCE } = await import("./fetch.js");
	const { readdirSync, statSync } = await import("node:fs");
	const logo = Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		Buffer.alloc(200 * 1024, 7),
	]);
	// every logo differs, so that none is the same cache file
	const git = fakeGit({
		files: (tree) => {
			for (let n = 0; n < 100; n++) {
				const folder = join(tree, `blueprints/app${n}`);
				put(join(folder, "docker-compose.yml"), TEMPLATE);
				put(join(folder, "template.toml"), "[config]\n");
				put(join(folder, "meta.json"), `{"id":"app${n}","logo":"logo.png"}`);
				put(join(folder, "logo.png"), Buffer.concat([logo, Buffer.from([n])]));
			}
		},
	});
	const result = await fetchSource("dokploy", {
		dir,
		exec: git.exec,
		mock: false,
	});
	const withIcon = result.templates.filter((t) => t.icon !== undefined).length;
	expect(withIcon).toBeGreaterThan(0);
	expect(withIcon).toBeLessThan(100);
	const folder = dir + "-icons";
	const bytes = readdirSync(folder)
		.map((name) => statSync(join(folder, name)).size)
		.reduce((a, b) => a + b, 0);
	expect(bytes).toBeLessThanOrEqual(ICON_BYTES_PER_SOURCE);
});

test("a logo the cache already holds costs none of the budget, so a second refresh keeps every icon it kept", async () => {
	const logo = Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		Buffer.alloc(200 * 1024, 7),
	]);
	const git = fakeGit({
		files: (tree) => {
			for (let n = 0; n < 100; n++) {
				const folder = join(tree, `blueprints/app${n}`);
				put(join(folder, "docker-compose.yml"), TEMPLATE);
				put(join(folder, "template.toml"), "[config]\n");
				put(join(folder, "meta.json"), `{"id":"app${n}","logo":"logo.png"}`);
				put(join(folder, "logo.png"), Buffer.concat([logo, Buffer.from([n])]));
			}
		},
	});
	const refresh = () =>
		fetchSource("dokploy", { dir, exec: git.exec, mock: false });
	const first = await refresh();
	const kept = first.templates.filter((t) => t.icon).map((t) => t.file);
	expect(kept.length).toBeGreaterThan(0);
	expect(kept.length).toBeLessThan(100);
	const second = await refresh();
	// the first refresh's icons are still all there, and the budget now reaches further down the list
	for (const file of kept)
		expect(second.templates.find((t) => t.file === file)?.icon).toBeDefined();
	expect(second.templates.filter((t) => t.icon).length).toBeGreaterThan(
		kept.length,
	);
});
