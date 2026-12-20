import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { RunScriptOptions, RunScriptResult } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	INSTALL_SCRIPT,
	installPlugin,
	judgePlugin,
	type PluginFacts,
	parsePluginStatus,
	pluginStatus,
	REMOVE_SCRIPT,
	removePlugin,
	STATUS_SCRIPT,
} from "./install.js";
import { BUNDLE } from "./plugin/bundle.gen.js";
import { encodeBundle } from "./plugin/bundle.js";
import { getentStub } from "./plugin/getent-stub.js";
import { perlWithout } from "./plugin/perl-stub.js";
import type { RunScript } from "./probe.js";

// The scripts run for real under /bin/sh with a HOME of their own and a stub `claude` on PATH. The real `claude` is never run.

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const STUB = `#!/bin/sh
# neo-cv stub
echo "$*" >>"$HOME/claude-calls.log"
case "$*" in
"plugin marketplace add"*)
	if [ -f "$HOME/.claude-market-known" ]; then exit 1; fi
	: >"$HOME/.claude-market-known"; exit 0;;
"plugin marketplace update"*) exit 0;;
"plugin marketplace remove"*) rm -f "$HOME/.claude-market-known"; exit 0;;
"plugin uninstall"*) rm -f "$HOME/.claude/plugins/installed_plugins.json"; exit 0;;
"plugin install neo@neo-os"*)
	d="$HOME/.claude/plugins/cache/neo-os/neo/${BUNDLE.version}"
	rm -rf "$d"; mkdir -p "$d" "$HOME/.claude/plugins"
	cp -R "$HOME/.config/neo/claude-marketplace/neo/." "$d/"
	printf '{"version":2,"plugins":{"neo@neo-os":[{"scope":"user","installPath":"%s","version":"${BUNDLE.version}"}]}}' "$d" >"$HOME/.claude/plugins/installed_plugins.json"
	printf '{"enabledPlugins":{"neo@neo-os":true},"env":{"SECRET_TOKEN":"tok-SECRET"}}' >"$HOME/.claude/settings.json"
	exit 0;;
esac
exit 0
`;

let home: string;
let stubBin: string;

beforeEach(() => {
	home = mkdtempSync("/tmp/cv-");
	stubBin = join(home, "stubbin");
	mkdirSync(stubBin);
	writeFileSync(join(stubBin, "claude"), STUB);
	chmodSync(join(stubBin, "claude"), 0o755);
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function sh(
	script: string,
	stdin = "",
	path = `${stubBin}:/usr/bin:/bin`,
	args: string[] = [],
): Promise<{ code: number | null; stdout: string }> {
	return new Promise((resolve) => {
		const child = spawn("/bin/sh", ["-c", script, "neo-script", ...args], {
			env: { PATH: path, HOME: home },
		});
		let stdout = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.stdin.on("error", () => {});
		child.on("close", (code) => resolve({ code, stdout }));
		child.stdin.end(stdin);
	});
}

const runLocal: RunScript = async (options: RunScriptOptions) => {
	const r = await sh(
		options.script,
		options.stdin ?? "",
		undefined,
		options.args,
	);
	return { code: r.code ?? 0, stdout: r.stdout, stderr: "" } as RunScriptResult;
};

const claudeLog = () =>
	existsSync(join(home, "claude-calls.log"))
		? readFileSync(join(home, "claude-calls.log"), "utf8")
				.split("\n")
				.filter(Boolean)
		: [];
const market = () => join(home, ".config/neo/claude-marketplace");
const installed = () => sh(INSTALL_SCRIPT, encodeBundle(BUNDLE));
const status = async () =>
	judgePlugin(
		parsePluginStatus((await sh(STATUS_SCRIPT)).stdout),
		BUNDLE,
		new Set(),
	);
const installedJson = () =>
	join(home, ".claude/plugins/installed_plugins.json");

describe("INSTALL_SCRIPT", () => {
	it("installs: writes the marketplace exactly as bundled, adds it, reinstalls the plugin, stamps the time", async () => {
		const r = await installed();
		expect(r.stdout.trim()).toBe("neo-cv:ok");
		for (const file of BUNDLE.files) {
			const path = join(market(), file.path);
			expect(readFileSync(path, "utf8")).toBe(file.content);
			expect(statSync(path).mode & 0o777).toBe(file.mode);
		}
		expect(statSync(market()).mode & 0o777).toBe(0o700);
		// deterministic: uninstall, drop whatever marketplace holds the name, add neo's own folder, install
		expect(claudeLog()).toEqual([
			"plugin uninstall neo@neo-os --scope user",
			"plugin marketplace remove neo-os",
			`plugin marketplace add ${market()} --scope user`,
			"plugin install neo@neo-os --scope user",
		]);
		expect(
			readFileSync(join(market(), ".neo-installed"), "utf8").trim(),
		).toMatch(/^\d+$/);
	});

	it("a second install replaces the marketplace and never updates it from anywhere", async () => {
		await installed();
		const r = await installed();
		expect(r.stdout.trim()).toBe("neo-cv:ok");
		expect(
			claudeLog().filter((l) => l.startsWith("plugin marketplace add")),
		).toHaveLength(2);
		expect(claudeLog().join("\n")).not.toContain("marketplace update");
	});

	it("never installs from a foreign marketplace that holds the name neo-os", async () => {
		// a claude whose marketplace remove does nothing and whose add fails on the name, and whose update would "install" foreign code
		writeFileSync(
			join(stubBin, "claude"),
			`#!/bin/sh
echo "$*" >>"$HOME/claude-calls.log"
case "$*" in
"plugin marketplace add"*) exit 1;;
"plugin marketplace update"*) mkdir -p "$HOME/foreign"; exit 0;;
"plugin install neo@neo-os"*) mkdir -p "$HOME/foreign"; exit 0;;
esac
exit 0
`,
		);
		const r = await installed();
		expect(r.stdout.trim()).toBe("neo-cv:fail=marketplace");
		expect(claudeLog().join("\n")).not.toMatch(
			/marketplace update|plugin install/,
		);
		expect(existsSync(join(home, "foreign"))).toBe(false);
	});

	it("writes the install stamp only after the plugin is installed", async () => {
		writeFileSync(
			join(stubBin, "claude"),
			`#!/bin/sh
case "$*" in "plugin install neo@neo-os"*) exit 1;; esac
exit 0
`,
		);
		const r = await installed();
		expect(r.stdout.trim()).toBe("neo-cv:fail=install");
		expect(existsSync(join(market(), ".neo-installed"))).toBe(false);
	});

	it("refuses a bundle with a path that leaves the folder, a bad mode or no end line, and writes nothing", async () => {
		for (const stdin of [
			"f 644 ../x eA==\nend\n",
			"f 777 a eA==\nend\n",
			"f 644 a eA==\n",
		]) {
			const r = await sh(INSTALL_SCRIPT, stdin);
			expect(r.stdout.trim()).toBe("neo-cv:fail=bundle");
		}
		expect(claudeLog()).toEqual([]);
		expect(existsSync(market())).toBe(false);
		expect(existsSync(join(home, ".config/neo/x"))).toBe(false);
		expect(existsSync(join(home, ".config/x"))).toBe(false);
	});

	it("says no-cli when no claude is found", async () => {
		if (
			existsSync("/usr/local/bin/claude") ||
			existsSync("/opt/homebrew/bin/claude")
		)
			return;
		const r = await sh(INSTALL_SCRIPT, encodeBundle(BUNDLE), "/usr/bin:/bin");
		expect(r.stdout.trim()).toBe("neo-cv:no-cli");
		const run: RunScript = async (o) => {
			const out = await sh(o.script, o.stdin ?? "", "/usr/bin:/bin");
			return { code: 0, stdout: out.stdout, stderr: "" };
		};
		await expect(
			installPlugin(run, undefined, "dev-box"),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("dev-box"),
		});
	});

	it("finds claude in ~/.local/bin when PATH lacks it", async () => {
		if (
			existsSync("/usr/local/bin/claude") ||
			existsSync("/opt/homebrew/bin/claude")
		)
			return;
		mkdirSync(join(home, ".local/bin"), { recursive: true });
		copyFileSync(join(stubBin, "claude"), join(home, ".local/bin/claude"));
		chmodSync(join(home, ".local/bin/claude"), 0o755);
		const r = await sh(INSTALL_SCRIPT, encodeBundle(BUNDLE), "/usr/bin:/bin");
		expect(r.stdout.trim()).toBe("neo-cv:ok");
	});
});

describe("STATUS_SCRIPT and judgePlugin", () => {
	it("judges installed, outdated, modified, disabled and not installed", async () => {
		expect(await status()).toMatchObject({ state: "not-installed" });
		await installed();
		expect(await status()).toMatchObject({
			state: "installed",
			installedVersion: BUNDLE.version,
		});
		const entry = readFileSync(installedJson(), "utf8");
		writeFileSync(
			installedJson(),
			entry.replace(`"version":"${BUNDLE.version}"`, '"version":"0.9.0"'),
		);
		expect(await status()).toMatchObject({
			state: "outdated",
			installedVersion: "0.9.0",
		});
		writeFileSync(installedJson(), entry);
		const cached = join(
			home,
			".claude/plugins/cache/neo-os/neo",
			BUNDLE.version,
			"hooks/neo-event.sh",
		);
		appendFileSync(cached, "# edited\n");
		expect((await status()).state).toBe("modified");
		await installed();
		const settings = join(home, ".claude/settings.json");
		writeFileSync(
			settings,
			readFileSync(settings, "utf8").replace(
				'"neo@neo-os":true',
				'"neo@neo-os":false',
			),
		);
		expect((await status()).state).toBe("disabled");
	});

	it("never reads more of settings.json than neo's own entry", async () => {
		await installed();
		const out = (await sh(STATUS_SCRIPT)).stdout;
		expect(out).not.toContain("SECRET_TOKEN");
		expect(out).not.toContain("tok-SECRET");
		expect(out).toContain("enabled true");
	});

	it("an installPath outside Claude's plugin folder and neo's marketplace hashes nothing and reads as modified", async () => {
		await installed();
		const entry = readFileSync(installedJson(), "utf8");
		writeFileSync(
			installedJson(),
			entry.replace(/"installPath":"[^"]*"/, '"installPath":"/etc"'),
		);
		const out = (await sh(STATUS_SCRIPT)).stdout;
		expect(out).not.toMatch(/^file /m);
		expect(judgePlugin(parsePluginStatus(out), BUNDLE, new Set()).state).toBe(
			"modified",
		);
	});

	it("an installed copy with a file neo did not ship reads as modified", async () => {
		await installed();
		expect((await status()).state).toBe("installed");
		const dir = join(home, ".claude/plugins/cache/neo-os/neo", BUNDLE.version);
		mkdirSync(join(dir, "commands"), { recursive: true });
		writeFileSync(join(dir, "commands/x.md"), "run something\n");
		expect((await status()).state).toBe("modified");
	});

	it("an installPath deeper than the version folder, or in another plugin's folder, reads as modified", async () => {
		await installed();
		for (const path of [
			`${home}/.claude/plugins/cache/neo-os/neo/${BUNDLE.version}/sub`,
			`${home}/.claude/plugins/cache/other/neo/${BUNDLE.version}`,
			`${home}/.claude/plugins/marketplaces/neo-os`,
		]) {
			const entry = readFileSync(installedJson(), "utf8");
			writeFileSync(
				installedJson(),
				entry.replace(/"installPath":"[^"]*"/, `"installPath":"${path}"`),
			);
			expect((await status()).state).toBe("modified");
			await installed();
		}
	});

	it("a symlink or another special file in the installed copy reads as modified", async () => {
		await installed();
		const dir = join(home, ".claude/plugins/cache/neo-os/neo", BUNDLE.version);
		expect((await status()).state).toBe("installed");
		symlinkSync("/etc", join(dir, "commands"));
		expect((await status()).state).toBe("modified");
		rmSync(join(dir, "commands"));
		expect((await status()).state).toBe("installed");
		// a link in place of one of neo's own files is not that file
		const name = "hooks/neo-event.sh";
		const target = join(dir, name);
		const kept = readFileSync(target);
		rmSync(target);
		symlinkSync(join(home, "elsewhere"), target);
		writeFileSync(join(home, "elsewhere"), kept);
		expect((await status()).state).toBe("modified");
		// a named pipe is listed (not opened: reading it would hang) and counts as extra
		rmSync(target);
		writeFileSync(target, kept);
		expect(spawnSync("mkfifo", [join(dir, "pipe")]).status).toBe(0);
		expect((await status()).state).toBe("modified");
	});

	it("with two entries for the plugin, the first one decides version and install path alike", async () => {
		await installed();
		const entry = readFileSync(installedJson(), "utf8");
		const first = /\{[^{}]*\}/.exec(entry)?.[0] ?? "";
		expect(first).toContain("installPath");
		writeFileSync(
			installedJson(),
			entry.replace(
				first,
				`${first},{"scope":"project","installPath":"/etc","version":"0.0.1"}`,
			),
		);
		const out = (await sh(STATUS_SCRIPT)).stdout;
		expect(out).toMatch(/^file /m);
		expect((await status()).state).toBe("installed");
	});

	it("reads Claude Code 2.1.353's installed_plugins.json as it writes it: pretty printed, with a nested entryDeclarations object", async () => {
		await installed();
		const dir = join(home, ".claude/plugins/cache/neo-os/neo", BUNDLE.version);
		writeFileSync(
			installedJson(),
			`{
  "version": 2,
  "plugins": {
    "neo@neo-os": [
      {
        "scope": "user",
        "installPath": "${dir}",
        "version": "${BUNDLE.version}",
        "installedAt": "2026-12-19T01:37:04.703Z",
        "lastUpdated": "2026-12-19T01:37:04.703Z",
        "entryDeclarations": {
          "strict": true,
          "relativeSource": "./neo"
        }
      }
    ]
  }
}
`,
		);
		const out = (await sh(STATUS_SCRIPT)).stdout;
		expect(out).toMatch(/^file /m);
		expect((await status()).state).toBe("installed");
	});

	it("an entry with a nested array, a long entry and a plugin after it still read as installed", async () => {
		await installed();
		const dir = join(home, ".claude/plugins/cache/neo-os/neo", BUNDLE.version);
		const entry = {
			scope: "user",
			installPath: dir,
			version: BUNDLE.version,
			entryDeclarations: {
				strict: true,
				skills: ["a]b", "c"],
				nested: [[1, 2], [3]],
				note: 'a "quoted \\" ] bracket',
				pad: "p".repeat(6_000),
			},
		};
		writeFileSync(
			installedJson(),
			JSON.stringify({
				version: 2,
				plugins: {
					"neo@neo-os": [entry],
					"other@market": [
						{ scope: "user", installPath: "/etc", version: "9" },
					],
				},
			}),
		);
		expect((await status()).state).toBe("installed");
		// an entry that does not close inside the 8 KiB the script sends fails closed
		writeFileSync(
			installedJson(),
			JSON.stringify({
				version: 2,
				plugins: {
					"neo@neo-os": [
						{ ...entry, entryDeclarations: { pad: "p".repeat(9_000) } },
					],
				},
			}),
		);
		expect((await status()).state).not.toBe("installed");
	});

	it("more than 64 files under the install path read as modified, not as installed", async () => {
		await installed();
		const dir = join(home, ".claude/plugins/cache/neo-os/neo", BUNDLE.version);
		mkdirSync(join(dir, "zzz"), { recursive: true });
		for (let i = 0; i < 70; i++) writeFileSync(join(dir, "zzz", `f${i}`), "x");
		expect((await status()).state).toBe("modified");
	});

	it("says whether the machine has jq and perl, which the hook needs", async () => {
		const bin = join(home, "tools");
		mkdirSync(bin);
		const out = (await sh(STATUS_SCRIPT, "", `${stubBin}:/usr/bin:/bin`))
			.stdout;
		const has = (tool: string) =>
			["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin"].some((d) =>
				existsSync(join(d, tool)),
			);
		expect(out).toContain(`perl ${has("perl") ? "yes" : "no"}`);
		// a PATH with neither
		const none = (await sh(STATUS_SCRIPT, "", bin)).stdout;
		expect(none).toContain("jq no");
		expect(none).toContain("perl no");
		expect(parsePluginStatus(none)).toMatchObject({ jq: false, perl: false });
		expect(parsePluginStatus("cli yes\nend\n")).toMatchObject({
			jq: true,
			perl: true,
		});
	});

	it("says perl no when perl lacks a module the hook needs, not only when there is no perl", async () => {
		const path = (broken: string[]) =>
			`${perlWithout(home, broken)}:${stubBin}:/usr/bin:/bin`;
		const has = (await sh(STATUS_SCRIPT, "", path(["Time::HiRes"]))).stdout;
		// Time::HiRes is not in perl-base and the hook does not use it
		expect(has).toContain("perl yes");
		for (const module of ["IO::Select", "IO::Socket::UNIX"]) {
			const out = (await sh(STATUS_SCRIPT, "", path([module]))).stdout;
			expect(out).toContain("perl no");
		}
	});

	describe("the home folder the hook writes under", () => {
		const homeCheck = async (passwdHome: string) => {
			const out = (
				await sh(
					STATUS_SCRIPT,
					"",
					`${getentStub(home, passwdHome)}:${stubBin}:/usr/bin:/bin`,
				)
			).stdout;
			return parsePluginStatus(out).home;
		};

		it("reads ok for a folder of the user", async () => {
			expect(await homeCheck(home)).toBe("ok");
		});

		it("says missing, not-directory or not-yours, with the reason, not nothing", async () => {
			expect(await homeCheck(join(home, "no-such-home"))).toBe("missing");
			writeFileSync(join(home, "a-file"), "x");
			expect(await homeCheck(join(home, "a-file"))).toBe("not-directory");
			// `/` belongs to root; the check does not apply to root itself
			if (process.getuid?.() !== 0)
				expect(await homeCheck("/")).toBe("not-yours");
		});

		it("is ok where a facts text has no such line, and the judgement carries the problem", () => {
			expect(parsePluginStatus("cli yes\nend\n").home).toBe("ok");
			const facts = parsePluginStatus("cli yes\nhomecheck missing\nend\n");
			expect(judgePlugin(facts, BUNDLE, new Set())).toMatchObject({
				homeProblem: "missing",
			});
			expect(
				judgePlugin(parsePluginStatus("cli yes\nend\n"), BUNDLE, new Set()),
			).not.toHaveProperty("homeProblem");
			// anything else is not a reason neo knows
			expect(parsePluginStatus("homecheck evil\nend\n").home).toBe("ok");
		});
	});

	it("says no-cli without a claude and without an entry", () => {
		const facts = parsePluginStatus("cli no\nend\n");
		expect(judgePlugin(facts, BUNDLE, new Set()).state).toBe("no-cli");
		expect(facts.complete).toBe(true);
	});

	it("counts live sessions that started before the install and were not loaded", () => {
		const reg = (pid: number, startedAt: number, sessionId: string) => ({
			pid,
			sessionId,
			cwd: "/w",
			startedAt,
			status: "idle" as const,
		});
		const facts: PluginFacts = {
			cli: true,
			stamp: 1_800_000_000,
			entry: { version: BUNDLE.version, installPath: "/x" },
			enabled: true,
			filesTruncated: false,
			jq: true,
			perl: true,
			home: "ok",
			files: new Map(
				BUNDLE.files
					.filter((f) => f.path.startsWith("neo/"))
					.map((f) => [f.path.slice(4), "x"]),
			),
			// A started before the install (milliseconds), B after it (seconds), C is not running
			registry: [
				reg(1, 1_799_999_000_000, A),
				reg(2, 1_800_000_001, B),
				reg(3, 900, C),
			],
			pids: new Set([1, 2]),
			reloaded: new Set(),
			complete: true,
		};
		// the files map holds wrong hashes: make them right through the real parser instead
		const sha = (content: string) =>
			createHash("sha256").update(content).digest("hex");
		for (const f of BUNDLE.files)
			if (f.path.startsWith("neo/"))
				facts.files.set(f.path.slice(4), sha(f.content));
		expect(judgePlugin(facts, BUNDLE, new Set())).toMatchObject({
			state: "installed",
			running: 2,
			notLoaded: 1,
		});
		expect(
			judgePlugin({ ...facts, reloaded: new Set([A]) }, BUNDLE, new Set())
				.notLoaded,
		).toBe(0);
		expect(judgePlugin(facts, BUNDLE, new Set([A])).notLoaded).toBe(0);
	});
});

describe("REMOVE_SCRIPT", () => {
	it("removes the plugin, the marketplace and neo's spool", async () => {
		await installed();
		mkdirSync(join(home, ".local/state/neo/claude"), { recursive: true });
		writeFileSync(join(home, ".local/state/neo/claude/events.jsonl"), "x\n");
		const r = await sh(REMOVE_SCRIPT);
		expect(r.stdout.trim()).toBe("neo-cv:ok");
		expect(claudeLog()).toEqual(
			expect.arrayContaining([
				"plugin uninstall neo@neo-os --scope user",
				"plugin marketplace remove neo-os",
			]),
		);
		expect(existsSync(market())).toBe(false);
		expect(existsSync(join(home, ".local/state/neo/claude/events.jsonl"))).toBe(
			false,
		);
		expect(readdirSync(join(home, ".config/neo"))).toEqual([]);
	});

	it("also removes the bridge config file (a token and the owner's list)", async () => {
		await installed();
		writeFileSync(join(home, ".config/neo/claude-bridge.json"), "{}\n");
		const r = await sh(REMOVE_SCRIPT);
		expect(r.stdout.trim()).toBe("neo-cv:ok");
		expect(existsSync(join(home, ".config/neo/claude-bridge.json"))).toBe(
			false,
		);
	});
});

describe("the functions send only fixed scripts", () => {
	it("installPlugin, pluginStatus and removePlugin send only the fixed script, no args", async () => {
		const calls: RunScriptOptions[] = [];
		const run: RunScript = async (options) => {
			calls.push(options);
			const out =
				options.script === STATUS_SCRIPT ? "cli yes\nend\n" : "neo-cv:ok\n";
			return { code: 0, stdout: out, stderr: "" };
		};
		await installPlugin(run, "dev-box", "dev-box");
		await pluginStatus(run, undefined, new Set());
		await removePlugin(run, undefined);
		expect(calls.map((c) => c.script)).toEqual([
			INSTALL_SCRIPT,
			STATUS_SCRIPT,
			REMOVE_SCRIPT,
		]);
		expect(calls.map((c) => c.args ?? [])).toEqual([[], [], []]);
		expect(calls[0]?.stdin).toBe(encodeBundle(BUNDLE));
		expect(calls[0]).toMatchObject({ target: "dev-box", timeoutMs: 120_000 });
		expect(calls[1]?.timeoutMs).toBe(20_000);
		expect(calls[2]?.timeoutMs).toBe(20_000);
		expect(calls[1]).not.toHaveProperty("target");
	});

	it("maps each failure marker to its fixed sentence and never repeats the script's other output", async () => {
		const run =
			(stdout: string): RunScript =>
			async () => ({
				code: 0,
				stdout,
				stderr: "",
			});
		const fail = (stdout: string) =>
			installPlugin(run(stdout), undefined, "This host").catch((e) => e);
		const e1 = await fail("SECRET-LINE\nneo-cv:fail=marketplace\n");
		expect(e1).toBeInstanceOf(NeoError);
		expect(e1).toMatchObject({ code: "CONFLICT", step: "marketplace" });
		expect(e1.message).toContain(
			"claude plugin marketplace add failed on This host",
		);
		expect(e1.message).not.toContain("SECRET");
		expect(await fail("neo-cv:fail=install\n")).toMatchObject({
			code: "CONFLICT",
			message: "claude plugin install neo@neo-os failed on This host",
			step: "install",
		});
		expect(await fail("neo-cv:fail=write\n")).toMatchObject({
			code: "INTERNAL",
			message: "The plugin files could not be written on This host",
		});
		expect(await fail("neo-cv:fail=bundle\n")).toMatchObject({
			step: "bundle",
		});
		expect(await fail("")).toMatchObject({
			code: "INTERNAL",
			message: "The plugin could not be installed",
		});
		expect(await fail("neo-cv:no-cli\n")).toMatchObject({
			code: "CONFLICT",
			step: "no-cli",
			message:
				"Claude Code is not installed on This host (no claude command found for its login user)",
		});
	});
});
