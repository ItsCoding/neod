import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	isSafeNodePath,
	PROBE_COMMAND,
	parseProbe,
	probeMessage,
	probeScript,
} from "./node-lookup.js";
import { MIN_NODE } from "./vm-helper.js";

let root = "";
let home = "";
let tools = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-lookup-"));
	home = join(root, "home");
	tools = join(root, "tools");
	mkdirSync(home);
	mkdirSync(tools);
	// A PATH with the few programs the script uses and no node of the machine that runs the test.
	for (const tool of ["id", "find", "head"]) {
		for (const dir of ["/usr/bin", "/bin"]) {
			if (existsSync(join(dir, tool))) {
				symlinkSync(join(dir, tool), join(tools, tool));
				break;
			}
		}
	}
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A program that prints a version and nothing else, as `node --version` does. */
function fakeNode(path: string, version: string, mode = 0o755) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `#!/bin/sh\necho ${version}\n`);
	chmodSync(path, mode);
	return path;
}
const nvm = (version: string) =>
	join(home, ".nvm", "versions", "node", version, "bin", "node");

/** Runs the real script with `sh`, as the machine's login shell would hand it over (one word of the command line). */
function ask(
	options: {
		home?: string;
		path?: string;
		system?: readonly string[];
		shell?: string;
	} = {},
) {
	const script = probeScript(options.system ?? []);
	const run = spawnSync(
		options.shell ?? "/bin/sh",
		["-c", script, "neo-probe"],
		{
			env: {
				HOME: options.home ?? home,
				PATH: options.path ?? tools,
			},
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	return { out: run.stdout, err: run.stderr, probe: parseProbe(run.stdout) };
}

describe("the probe script", () => {
	test("is one line without a quote or a backslash, so every login shell passes it on as it is", () => {
		const script = probeScript();
		expect(script).not.toContain("'");
		expect(script).not.toContain("\\");
		expect(script).not.toContain("\n");
		expect(PROBE_COMMAND.slice(0, 2)).toEqual(["sh", "-c"]);
		// the machine side tells a probe from a helper call by this
		expect(script).toContain("command -v node");
	});

	test("finds an nvm node that is not on the PATH, and says where", () => {
		fakeNode(nvm("v20.11.1"), "v20.11.1");
		const { probe } = ask();
		expect(probe).toEqual({
			ok: true,
			version: "v20.11.1",
			path: nvm("v20.11.1"),
		});
	});

	test("takes the highest version of several when no default is set", () => {
		for (const v of ["v18.19.0", "v20.11.1", "v22.3.0", "v9.9.9"]) {
			fakeNode(nvm(v), v);
		}
		expect(ask().probe).toMatchObject({ ok: true, version: "v22.3.0" });
	});

	test("compares versions as numbers, not as text", () => {
		for (const v of ["v20.9.0", "v20.11.1", "v20.100.0"]) fakeNode(nvm(v), v);
		expect(ask().probe).toMatchObject({ ok: true, version: "v20.100.0" });
	});

	test("honours nvm's default alias: a major version", () => {
		for (const v of ["v18.19.0", "v20.11.1", "v22.3.0"]) fakeNode(nvm(v), v);
		mkdirSync(join(home, ".nvm", "alias"), { recursive: true });
		writeFileSync(join(home, ".nvm", "alias", "default"), "20\n");
		expect(ask().probe).toMatchObject({ ok: true, version: "v20.11.1" });
	});

	test("honours nvm's default alias: a full version, with the v", () => {
		for (const v of ["v20.11.1", "v22.3.0", "v22.4.0"]) fakeNode(nvm(v), v);
		mkdirSync(join(home, ".nvm", "alias"), { recursive: true });
		writeFileSync(join(home, ".nvm", "alias", "default"), "v22.3.0");
		expect(ask().probe).toMatchObject({ ok: true, version: "v22.3.0" });
	});

	test("honours nvm's default alias: a name one file away (lts/iron)", () => {
		for (const v of ["v18.19.0", "v20.19.4", "v22.3.0"]) fakeNode(nvm(v), v);
		mkdirSync(join(home, ".nvm", "alias", "lts"), { recursive: true });
		writeFileSync(join(home, ".nvm", "alias", "default"), "lts/iron\n");
		writeFileSync(join(home, ".nvm", "alias", "lts", "iron"), "v20.19.4\n");
		expect(ask().probe).toMatchObject({ ok: true, version: "v20.19.4" });
	});

	test("a default alias that is too old gives way to a newer version", () => {
		for (const v of ["v16.20.2", "v22.3.0"]) fakeNode(nvm(v), v);
		mkdirSync(join(home, ".nvm", "alias"), { recursive: true });
		writeFileSync(join(home, ".nvm", "alias", "default"), "16\n");
		expect(ask().probe).toMatchObject({ ok: true, version: "v22.3.0" });
	});

	test.each([
		["a path out of the folder", "../../../etc/passwd"],
		["a command substitution", "$(touch pwned)"],
		["a backtick", "`touch pwned`"],
		["a quote and a semicolon", "20'; touch pwned; '"],
		["a name that is not a version", "stable"],
		["a pattern", "lts/*"],
	])("a default alias with %s is ignored", (_why, content) => {
		for (const v of ["v20.11.1", "v22.3.0"]) fakeNode(nvm(v), v);
		mkdirSync(join(home, ".nvm", "alias"), { recursive: true });
		writeFileSync(join(home, ".nvm", "alias", "default"), content);
		expect(ask().probe).toMatchObject({ ok: true, version: "v22.3.0" });
		expect(existsSync(join(root, "pwned"))).toBe(false);
		expect(existsSync(join(home, "pwned"))).toBe(false);
	});

	test("the PATH comes first", () => {
		fakeNode(join(root, "bin", "node"), "v20.11.1");
		fakeNode(nvm("v22.3.0"), "v22.3.0");
		const { probe } = ask({ path: `${join(root, "bin")}:${tools}` });
		expect(probe).toEqual({
			ok: true,
			version: "v20.11.1",
			path: join(root, "bin", "node"),
		});
	});

	test("a PATH node that is too old gives way to a newer one elsewhere", () => {
		fakeNode(join(root, "bin", "node"), "v16.20.2");
		fakeNode(nvm("v22.3.0"), "v22.3.0");
		const { probe } = ask({ path: `${join(root, "bin")}:${tools}` });
		expect(probe).toMatchObject({ ok: true, version: "v22.3.0" });
	});

	test.each([
		[".local/share/fnm/node-versions/v20.11.1/installation/bin/node"],
		[".fnm/node-versions/v20.11.1/installation/bin/node"],
		[".volta/tools/image/node/20.11.1/bin/node"],
		[".asdf/installs/nodejs/20.11.1/bin/node"],
		[".local/share/mise/installs/node/20.11.1/bin/node"],
		["n/bin/node"],
		[".local/bin/node"],
	])("finds a node of a version manager at ~/%s", (where) => {
		fakeNode(join(home, where), "v20.11.1");
		expect(ask().probe).toEqual({
			ok: true,
			version: "v20.11.1",
			path: join(home, where),
		});
	});

	test("finds a node in a system place", () => {
		const system = fakeNode(
			join(root, "usr", "local", "bin", "node"),
			"v22.1.0",
		);
		expect(ask({ system: [system] }).probe).toMatchObject({
			ok: true,
			path: system,
		});
	});

	test("only too old versions: says which one, and where", () => {
		fakeNode(nvm("v16.20.2"), "v16.20.2");
		fakeNode(nvm("v14.0.0"), "v14.0.0");
		const { probe } = ask();
		expect(probe).toEqual({
			ok: false,
			reason: "old",
			version: "v16.20.2",
			path: nvm("v16.20.2"),
		});
		const message = probeMessage("vm1", probe);
		expect(message).toContain(
			`v16.20.2 (${nvm("v16.20.2")}) in vm1 is too old`,
		);
		expect(message).toContain(`${MIN_NODE.major}.${MIN_NODE.minor}`);
	});

	test("no node at all: missing, and the message says what was looked at", () => {
		const { probe, out } = ask();
		expect(probe).toEqual({ ok: false, reason: "missing" });
		expect(out.trim()).toBe("NEONODE-END");
		const message = probeMessage("vm1", probe);
		expect(message).toContain("Node.js is not installed in vm1");
		expect(message).toContain("PATH");
		expect(message).toContain("nvm");
		expect(message).toContain("/usr/local/bin");
	});

	test("nothing under a home that is not an absolute path", () => {
		fakeNode(nvm("v20.11.1"), "v20.11.1");
		expect(ask({ home: "relative" }).probe).toEqual({
			ok: false,
			reason: "missing",
		});
		expect(ask({ home: "" }).probe).toEqual({ ok: false, reason: "missing" });
	});
});

describe("the probe script in other POSIX shells (dash is /bin/sh on Debian and Ubuntu)", () => {
	const shells = ["/bin/sh", "/bin/dash", "/usr/bin/dash", "/bin/bash"].filter(
		(shell) => existsSync(shell),
	);
	test.each(shells)(
		"%s: alias default, hostile names, highest of the rest",
		(shell) => {
			for (const v of ["v18.19.0", "v20.11.1", "v22.3.0"]) fakeNode(nvm(v), v);
			fakeNode(nvm("v30.0.0 spaced"), "v30.0.0");
			fakeNode(nvm("v30.1.0$(touch pwned)"), "v30.1.0");
			expect(ask({ shell }).probe).toMatchObject({
				ok: true,
				version: "v22.3.0",
			});
			mkdirSync(join(home, ".nvm", "alias"), { recursive: true });
			writeFileSync(join(home, ".nvm", "alias", "default"), "v20\n");
			expect(ask({ shell }).probe).toMatchObject({
				ok: true,
				version: "v20.11.1",
			});
			expect(existsSync(join(home, "pwned"))).toBe(false);
		},
	);
});

describe("the probe script against hostile files", () => {
	test("directories with spaces, quotes, newlines and substitutions are left out, and run nothing", () => {
		fakeNode(nvm("v18.19.0"), "v18.19.0");
		const hostile = [
			"v22.0.0 with spaces",
			"v22.1.0'quote",
			'v22.2.0"dq',
			"v22.3.0\nnewline",
			"v22.4.0$(touch pwned)",
			"v22.5.0`touch pwned`",
			"v22.6.0;touch pwned",
			"v22.7.0\\back",
			"v22.8.0&x",
			"v22.9.0*",
			"v22.10.0|x",
			"v22.11.0é",
		];
		for (const name of hostile) {
			// each of these would print "pwned" if it were run through a shell
			fakeNode(nvm(name), "v22.99.0");
		}
		const { probe, out } = ask();
		expect(probe).toEqual({
			ok: true,
			version: "v18.19.0",
			path: nvm("v18.19.0"),
		});
		expect(out.match(/^NEONODE /gm)).toHaveLength(1);
		expect(existsSync(join(root, "pwned"))).toBe(false);
		expect(existsSync(join(home, "pwned"))).toBe(false);
		expect(existsSync("pwned")).toBe(false);
	});

	test("a home with a space in its name finds nothing (its paths cannot be used safely)", () => {
		const spaced = join(root, "my home");
		mkdirSync(spaced);
		fakeNode(
			join(spaced, ".nvm", "versions", "node", "v20.11.1", "bin", "node"),
			"v20.11.1",
		);
		expect(ask({ home: spaced }).probe).toEqual({
			ok: false,
			reason: "missing",
		});
	});

	test("a symlink to a file that others can write is refused", () => {
		const outside = fakeNode(join(root, "outside", "node"), "v22.3.0", 0o777);
		mkdirSync(dirname(nvm("v22.3.0")), { recursive: true });
		symlinkSync(outside, nvm("v22.3.0"));
		expect(ask().probe).toEqual({
			ok: false,
			reason: "refused",
			refused: [{ reason: "group", path: nvm("v22.3.0") }],
		});
	});

	test("a symlink to a file that the group can write is refused", () => {
		const outside = fakeNode(join(root, "outside", "node"), "v22.3.0", 0o775);
		mkdirSync(dirname(nvm("v22.3.0")), { recursive: true });
		symlinkSync(outside, nvm("v22.3.0"));
		expect(ask().probe).toEqual({
			ok: false,
			reason: "refused",
			refused: [{ reason: "group", path: nvm("v22.3.0") }],
		});
	});

	test("a file that others can write is refused", () => {
		fakeNode(nvm("v22.3.0"), "v22.3.0", 0o757);
		expect(ask().probe).toEqual({
			ok: false,
			reason: "refused",
			refused: [{ reason: "others", path: nvm("v22.3.0") }],
		});
	});

	test("a symlink to a directory, a dangling symlink and a file that is not executable are refused", () => {
		mkdirSync(join(root, "adir"));
		mkdirSync(dirname(nvm("v22.3.0")), { recursive: true });
		symlinkSync(join(root, "adir"), nvm("v22.3.0"));
		mkdirSync(dirname(nvm("v22.4.0")), { recursive: true });
		symlinkSync(join(root, "nowhere"), nvm("v22.4.0"));
		fakeNode(nvm("v22.5.0"), "v22.5.0", 0o644);
		// the dangling link is nothing to tell about; the directory and the file that cannot run are
		expect(ask().probe).toEqual({
			ok: false,
			reason: "refused",
			refused: [
				{ reason: "notexec", path: nvm("v22.3.0") },
				{ reason: "notexec", path: nvm("v22.5.0") },
			],
		});
	});

	test("a symlink to a safe file of the login user is followed", () => {
		const real = fakeNode(join(root, "elsewhere", "node"), "v22.3.0");
		mkdirSync(dirname(nvm("v22.3.0")), { recursive: true });
		symlinkSync(real, nvm("v22.3.0"));
		expect(ask().probe).toMatchObject({ ok: true, version: "v22.3.0" });
	});

	test("a program that prints something else than a version is not a node", () => {
		for (const [name, text] of [
			["v22.0.0", "hello"],
			["v22.1.0", "v22.1.0 and more"],
			["v22.2.0", "v22.2.0; touch pwned"],
			["v22.3.0", ""],
			["v22.4.0", "v22.4.0$(x)"],
		] as const) {
			const path = nvm(name);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${text}'\n`);
			chmodSync(path, 0o755);
		}
		expect(ask().probe).toEqual({ ok: false, reason: "missing" });
	});

	test("a home full of versions asks at most 40 of them", () => {
		for (let i = 0; i < 60; i++) fakeNode(nvm(`v20.${i}.0`), `v20.${i}.0`);
		const { out } = ask();
		expect(out.match(/^NEONODE /gm)?.length).toBeLessThanOrEqual(40);
	});
});

describe("a node that was found but is refused is told precisely", () => {
	test("a PATH node that the group can write: the path, the reason and the fix", () => {
		const bin = join(root, "bin", "node");
		fakeNode(bin, "v22.3.0", 0o775);
		const { probe } = ask({ path: `${join(root, "bin")}:${tools}` });
		expect(probe).toEqual({
			ok: false,
			reason: "refused",
			refused: [{ reason: "group", path: bin }],
		});
		const message = probeMessage("vm1", probe);
		expect(message).toContain(`${bin} is writable by its group`);
		expect(message).toContain(`chmod g-w ${bin}`);
		expect(message).not.toContain("is not installed");
	});

	test("a refused node does not hide a good one", () => {
		fakeNode(join(root, "bin", "node"), "v22.3.0", 0o777);
		fakeNode(nvm("v20.11.1"), "v20.11.1");
		const { probe } = ask({ path: `${join(root, "bin")}:${tools}` });
		expect(probe).toMatchObject({ ok: true, version: "v20.11.1" });
	});

	test("only a node that is too old and another that is refused: both are told", () => {
		fakeNode(nvm("v16.20.2"), "v16.20.2");
		fakeNode(nvm("v22.3.0"), "v22.3.0", 0o775);
		const { probe } = ask();
		expect(probe).toMatchObject({
			ok: false,
			reason: "old",
			version: "v16.20.2",
		});
		const message = probeMessage("vm1", probe);
		expect(message).toContain("is too old");
		expect(message).toContain(`${nvm("v22.3.0")} is writable by its group`);
	});

	test("a PATH node with an unusable name is told without the name", () => {
		const odd = join(root, "my bin", "node");
		fakeNode(odd, "v22.3.0");
		const { probe, out } = ask({ path: `${join(root, "my bin")}:${tools}` });
		expect(out).toContain("NEONODE-REFUSED chars -");
		expect(probe).toEqual({
			ok: false,
			reason: "refused",
			refused: [{ reason: "chars", path: "-" }],
		});
		expect(probeMessage("vm1", probe)).toContain(
			"characters that are not used",
		);
	});

	test("a find that cannot answer is told, not taken for a missing node", () => {
		const broken = join(root, "broken-tools");
		mkdirSync(broken);
		for (const tool of ["id", "head"])
			symlinkSync(join(tools, tool), join(broken, tool));
		writeFileSync(join(broken, "find"), "#!/bin/sh\nexit 1\n");
		chmodSync(join(broken, "find"), 0o755);
		fakeNode(nvm("v22.3.0"), "v22.3.0");
		const { probe } = ask({ path: broken });
		expect(probe).toEqual({
			ok: false,
			reason: "refused",
			refused: [{ reason: "find", path: nvm("v22.3.0") }],
		});
		expect(probeMessage("vm1", probe)).toContain("find does not support");
	});

	test("a missing find (not installed) is the same", () => {
		const bare = join(root, "bare-tools");
		mkdirSync(bare);
		for (const tool of ["id", "head"])
			symlinkSync(join(tools, tool), join(bare, tool));
		fakeNode(nvm("v22.3.0"), "v22.3.0");
		expect(ask({ path: bare }).probe).toMatchObject({
			reason: "refused",
			refused: [{ reason: "find" }],
		});
	});

	test("a home full of refused files tells at most 20 and looks at a bounded number", () => {
		for (let i = 0; i < 150; i++)
			fakeNode(nvm(`v20.${i}.0`), `v20.${i}.0`, 0o775);
		const { out, probe } = ask();
		expect(out.match(/^NEONODE-REFUSED /gm)).toHaveLength(20);
		expect(probe).toMatchObject({ ok: false, reason: "refused" });
		if (!probe.ok) expect(probe.refused).toHaveLength(20);
	});

	test.each([
		["group", "/x/node is writable by its group", "chmod g-w /x/node"],
		["others", "/x/node is writable by everyone", "chmod o-w /x/node"],
		[
			"owner",
			"/x/node belongs to a user other than the login user and root",
			"login user",
		],
		["notexec", "/x/node is not an executable file", "chmod +x /x/node"],
		["find", "/x/node could not be checked", "find does not support"],
	] as const)("the message for %s", (reason, part, fix) => {
		const probe = parseProbe(
			`NEONODE-REFUSED ${reason} /x/node\nNEONODE-END\n`,
		);
		expect(probe).toMatchObject({ ok: false, reason: "refused" });
		const message = probeMessage("vm1", probe);
		expect(message).toContain(part);
		expect(message).toContain(fix);
	});

	test.each([
		"NEONODE-REFUSED group /a b/node",
		"NEONODE-REFUSED group /a;touch x/node",
		"NEONODE-REFUSED group /a/../node",
		"NEONODE-REFUSED group node",
		"NEONODE-REFUSED weird /a/node",
		"NEONODE-REFUSED group /a/node extra",
		"NEONODE-REFUSED group $(id)",
	])("a refusal line like %j is not believed", (line) => {
		expect(parseProbe(`${line}\nNEONODE-END\n`)).toEqual({
			ok: false,
			reason: "missing",
		});
	});
});

describe("nvm alias chains", () => {
	const alias = (name: string, content: string) => {
		const file = join(home, ".nvm", "alias", name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, content);
	};

	test("default -> lts/* -> lts/iron -> a version (three hops)", () => {
		for (const v of ["v18.19.0", "v20.19.4", "v22.3.0"]) fakeNode(nvm(v), v);
		alias("default", "lts/*\n");
		alias("lts/*", "lts/iron\n");
		alias("lts/iron", "v20.19.4\n");
		expect(ask().probe).toMatchObject({ ok: true, version: "v20.19.4" });
	});

	test("a chain longer than three hops, or a loop, is dropped for the highest version", () => {
		for (const v of ["v20.19.4", "v22.3.0"]) fakeNode(nvm(v), v);
		alias("default", "a\n");
		alias("a", "b\n");
		alias("b", "c\n");
		alias("c", "d\n");
		alias("d", "v20.19.4\n");
		expect(ask().probe).toMatchObject({ ok: true, version: "v22.3.0" });
		alias("a", "default\n");
		expect(ask().probe).toMatchObject({ ok: true, version: "v22.3.0" });
	});
});

describe("parseProbe", () => {
	const line = (tag: string, version: string, path: string) =>
		`NEONODE ${tag} ${version} ${path}\n`;
	const end = "NEONODE-END\n";

	test.each([
		["v24.1.0", true],
		["v20.19.0", true],
		["v18.19.0", true],
		["v20.6.0", true],
		["v22.0.0", true],
		["v21.0.0", true],
		["v18.18.2", false],
		["v19.9.0", false],
		["v20.5.1", false],
		["v16.20.2", false],
		["v12.22.9", false],
	])("%s is usable: %s", (version, ok) => {
		expect(parseProbe(line("found", version, "/a/node") + end).ok).toBe(ok);
	});

	test("an answer without its end, or empty, or garbage is unknown", () => {
		for (const text of [
			"",
			"garbage",
			"v20.11.1\n",
			"NONODE\n",
			line("found", "v20.11.1", "/a/node"),
		]) {
			expect(parseProbe(text)).toEqual({ ok: false, reason: "unknown" });
		}
	});

	test("a login banner before and after the lines does not matter", () => {
		const probe = parseProbe(
			`Welcome to vm1!\n${line("found", "v20.11.1", "/a/node")}Last login: today\n${end}`,
		);
		expect(probe).toEqual({ ok: true, version: "v20.11.1", path: "/a/node" });
	});

	test("the PATH wins over the default, which wins over the rest", () => {
		const text =
			line("found", "v24.0.0", "/f/node") +
			line("default", "v20.11.1", "/d/node") +
			line("path", "v18.19.0", "/p/node") +
			end;
		expect(parseProbe(text)).toMatchObject({ path: "/p/node" });
		expect(
			parseProbe(text.replace("NEONODE path", "NEONODE found")),
		).toMatchObject({ path: "/d/node" });
		expect(
			parseProbe(
				line("found", "v20.0.0", "/f1/node") +
					line("found", "v24.0.0", "/f2/node") +
					line("found", "v22.0.0", "/f3/node") +
					end,
			),
		).toMatchObject({ path: "/f2/node" });
	});

	test.each([
		["a space", "/a b/node"],
		["a quote", "/a'b/node"],
		["a double quote", '/a"b/node'],
		["a semicolon", "/a;touch x/node"],
		["a dollar", "/a$HOME/node"],
		["a backtick", "/a`x`/node"],
		["a parent directory", "/a/../b/node"],
		["a relative path", "a/node"],
		["a bare name", "node"],
		["a very long path", `/${"a".repeat(400)}/node`],
		["a backslash", "/a\\b/node"],
		["an ampersand", "/a&b/node"],
	])("a path with %s is never chosen", (_why, path) => {
		expect(parseProbe(line("found", "v22.0.0", path) + end)).toEqual({
			ok: false,
			reason: "missing",
		});
		expect(isSafeNodePath(path)).toBe(false);
	});

	test("a line cannot smuggle a second command in its version or its tag", () => {
		for (const text of [
			"NEONODE found v22.0.0;x /a/node\n",
			"NEONODE found v22.0.0 /a/node extra\n",
			"NEONODE other v22.0.0 /a/node\n",
			"NEONODE found 22.0.0 /a/node\n",
			`NEONODE found v22.0.0${"x".repeat(100)} /a/node\n`,
			" NEONODE found v22.0.0 /a/node and more\n",
		]) {
			expect(parseProbe(text + end)).toEqual({ ok: false, reason: "missing" });
		}
	});

	test("the answer of a machine that lies about a path does not stop a good one", () => {
		const probe = parseProbe(
			line("path", "v22.0.0", "/a b/node") +
				line("found", "v20.11.1", "/ok/node") +
				end,
		);
		expect(probe).toEqual({ ok: true, version: "v20.11.1", path: "/ok/node" });
	});

	test("a long version is cut by the pattern, not shown", () => {
		const probe = parseProbe(
			line("found", `v16.0.0-${"y".repeat(30)}`, "/a/node") + end,
		);
		expect(probe.ok).toBe(false);
		if (!probe.ok) expect((probe.version ?? "").length).toBeLessThanOrEqual(40);
	});
});

describe("probeMessage", () => {
	test("says what to install, where it looked, and what the machine has", () => {
		const missing = probeMessage("vm1", { ok: false, reason: "missing" });
		expect(missing).toContain("Node.js is not installed in vm1");
		expect(missing).toContain("sudo apt install nodejs");
		expect(missing).toContain(`${MIN_NODE.major}.${MIN_NODE.minor}`);
		expect(
			probeMessage("vm1", {
				ok: false,
				reason: "old",
				version: "v16.1.0",
				path: "/x/node",
			}),
		).toContain("v16.1.0 (/x/node) in vm1 is too old");
		expect(probeMessage("vm1", { ok: false, reason: "unknown" })).toContain(
			"vm1",
		);
		expect(
			probeMessage("vm1", { ok: true, version: "v20.0.0", path: "/x/node" }),
		).toBe("");
	});
});
