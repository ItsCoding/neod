import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { FeatureId } from "../../packages/shared/src/features.js";

// install/stages/20-user-dirs.sh writes the default NEO_FEATURES of a fresh install. neo stops at start when the list
// holds a name it does not know, so the list and FeatureId have to move together.

const stage = readFileSync(
	fileURLToPath(
		new URL("../../install/stages/20-user-dirs.sh", import.meta.url),
	),
	"utf8",
);
const listOf = (name: string): string[] => {
	const match = new RegExp(`^${name}=([a-z.,-]+)$`, "m").exec(stage);
	if (!match?.[1]) throw new Error(`${name} is not in the stage`);
	return match[1].split(",");
};

const DOCKER = [
	"docker",
	"docker.git",
	"docker.tunnel",
	"docker.nas",
	"docker.backups",
];

const DESKTOP = ["desktop", "desktop.services"];
const NOTES = ["notes"];
const UPDATES = ["updates"];
const ACTIVITY = ["activity"];
const ASSISTANT = ["assistant"];
const SERVERS = ["terminal.servers"];

// Features the owner switches on by hand (NEO_FEATURES in /etc/neo/neo.env): in no default list of the installer, new or old.
const OPT_IN = ["vscode", "app-login", "app-login.provider", "memory"];

describe("the default feature list of the installer", () => {
	const all = listOf("NEO_ALL_FEATURES");
	test("holds only names neod knows", () => {
		for (const id of all)
			expect(FeatureId.safeParse(id).success, id).toBe(true);
	});
	test("holds every feature neod knows (3.N: Docker is part of the default; M7: so is the Desktop view)", () => {
		// The Desktop view is on for new installs and upgrades (owner decision recorded in M7.md and in
		// docs/superpowers/specs/2026-11-06-desktop-view-architecture.md); the landing view stays Classic.
		const missing = FeatureId.options.filter(
			(id) => !all.includes(id) && !OPT_IN.includes(id),
		);
		expect(missing).toEqual([]);
	});
	test("an opt-in feature is in no default list, so an install never turns it on and a hand-edited list keeps it", () => {
		for (const name of [
			"NEO_ALL_FEATURES",
			"NEO_3_FEATURES",
			"NEO_2C_FEATURES",
			"NEO_PHASE2_FEATURES",
		])
			for (const id of OPT_IN)
				expect(listOf(name), `${name} ${id}`).not.toContain(id);
	});
	test("phase 3's default is the current one without the Desktop view, and the case that migrates it is in the stage", () => {
		expect(listOf("NEO_3_FEATURES")).toEqual(
			all.filter(
				(id) =>
					!DESKTOP.includes(id) &&
					!NOTES.includes(id) &&
					!UPDATES.includes(id) &&
					!ACTIVITY.includes(id) &&
					!ASSISTANT.includes(id) &&
					!SERVERS.includes(id),
			),
		);
		const line = stage
			.split("\n")
			.find((l) => l.startsWith("home | home,terminal,settings"));
		expect(line).toContain('"$NEO_3_FEATURES"');
		expect(line).toContain('"$NEO_3_DEFAULT_FEATURES"');
	});
	test("the default of the Desktop view era is the current one without the Notes app, and the case that migrates it is in the stage", () => {
		expect(listOf("NEO_DESKTOP_FEATURES")).toEqual(
			all.filter(
				(id) =>
					!NOTES.includes(id) &&
					!UPDATES.includes(id) &&
					!ACTIVITY.includes(id) &&
					!ASSISTANT.includes(id) &&
					!SERVERS.includes(id),
			),
		);
		const line = stage
			.split("\n")
			.find((l) => l.startsWith("home | home,terminal,settings"));
		expect(line).toContain('"$NEO_DESKTOP_FEATURES"');
		expect(line).toContain('"$NEO_DESKTOP_DEFAULT_FEATURES"');
	});
	test("the default of the Notes era is the current one without Settings > Updates and the Activity app, and the case that migrates it is in the stage", () => {
		expect(listOf("NEO_NOTES_FEATURES")).toEqual(
			all.filter(
				(id) =>
					!UPDATES.includes(id) &&
					!ACTIVITY.includes(id) &&
					!ASSISTANT.includes(id) &&
					!SERVERS.includes(id),
			),
		);
		const line = stage
			.split("\n")
			.find((l) => l.startsWith("home | home,terminal,settings"));
		expect(line).toContain('"$NEO_NOTES_FEATURES"');
		expect(line).toContain('"$NEO_NOTES_DEFAULT_FEATURES"');
	});
	test("the default of the Activity era is the current one without the Assistant app, and the case that migrates it is in the stage", () => {
		expect(listOf("NEO_ACTIVITY_FEATURES")).toEqual(
			all.filter((id) => !ASSISTANT.includes(id) && !SERVERS.includes(id)),
		);
		const line = stage
			.split("\n")
			.find((l) => l.startsWith("home | home,terminal,settings"));
		expect(line).toContain('"$NEO_ACTIVITY_FEATURES"');
		expect(line).toContain('"$NEO_ACTIVITY_DEFAULT_FEATURES"');
	});
	test("the default of the Assistant era is the current one without saved servers, and the case that migrates it is in the stage", () => {
		expect(listOf("NEO_ASSISTANT_FEATURES")).toEqual(
			all.filter((id) => !SERVERS.includes(id)),
		);
		const line = stage
			.split("\n")
			.find((l) => l.startsWith("home | home,terminal,settings"));
		expect(line).toContain('"$NEO_ASSISTANT_FEATURES"');
		expect(line).toContain('"$NEO_ASSISTANT_DEFAULT_FEATURES"');
	});
	test("has no name twice", () => {
		expect(new Set(all).size).toBe(all.length);
	});
	test("the older defaults it upgrades are known names too", () => {
		for (const id of listOf("NEO_PHASE2_FEATURES"))
			expect(FeatureId.safeParse(id).success, id).toBe(true);
		for (const id of listOf("NEO_2C_FEATURES"))
			expect(FeatureId.safeParse(id).success, id).toBe(true);
	});
	test("2c's default is exactly today's default without the Docker features", () => {
		expect(listOf("NEO_2C_FEATURES")).toEqual(
			all.filter(
				(id) =>
					!DOCKER.includes(id) &&
					!DESKTOP.includes(id) &&
					!NOTES.includes(id) &&
					!UPDATES.includes(id) &&
					!ACTIVITY.includes(id) &&
					!ASSISTANT.includes(id) &&
					!SERVERS.includes(id),
			),
		);
	});
	test("an install migrates 2c's exact default, and only that, to the new one", () => {
		// Anything else the owner edited stays: the migration case lists exactly these values.
		const line = stage
			.split("\n")
			.find((l) => l.startsWith("home | home,terminal,settings"));
		expect(line).toContain('"$NEO_2C_FEATURES"');
		expect(line).toContain('"$NEO_2C_DEFAULT_FEATURES"');
		expect(line).toContain('"$NEO_PHASE2_FEATURES"');
		expect(line).not.toContain("NEO_ALL_FEATURES");
	});
	test("the flags that take away what Docker needs take its features away", () => {
		const fn = /default_features\(\) \{[\s\S]*?\n\}/.exec(stage)?.[0] ?? "";
		expect(fn).toMatch(/SKIP_GATEWAY[\s\S]*docker\.tunnel/);
		expect(fn).toMatch(/NO_NAS[\s\S]*docker\.nas docker\.backups/);
		expect(fn).toMatch(/NO_CLOUDFLARED[\s\S]*docker\.tunnel/);
		expect(fn).toMatch(
			/NO_DOCKER[\s\S]*docker docker\.git docker\.tunnel docker\.nas docker\.backups/,
		);
	});
	test("--skip-gateway leaves desktop.services out (it needs the gateway) and keeps desktop", () => {
		const fn = /default_features\(\) \{[\s\S]*?\n\}/.exec(stage)?.[0] ?? "";
		expect(fn).toMatch(/SKIP_GATEWAY[\s\S]*desktop\.services/);
	});
});

// The feature block of the stage, run for real with a temporary env file: what an install does with each value.
describe("the stage's feature migration, executed", () => {
	const block = (() => {
		const from = stage.indexOf("NEO_PHASE2_FEATURES=");
		// up to the line after the `desktop` step: the migration case and the one name every host gets
		const end = stage.indexOf("# The release keeps the built web app");
		return stage.slice(from, end);
	})();
	const lib = fileURLToPath(new URL("../../install/lib.sh", import.meta.url));

	/** Runs the block over an env file that holds `content`, `runs` times over the same file. */
	function runStage(
		content: string,
		flags: Record<string, string> = {},
		runs = 1,
	) {
		const dir = mkdtempSync(join(tmpdir(), "neo-features-"));
		try {
			const env = join(dir, "neo.env");
			writeFileSync(env, content);
			const script = [
				"set -euo pipefail",
				// lib.sh's env_set uses GNU `sed -i`; a Mac's sed wants an argument after it
				'if [ "$(uname)" = Darwin ]; then sed() { if [ "$1" = -i ]; then shift; command sed -i "" "$@"; else command sed "$@"; fi; }; fi',
				`source ${lib}`,
				// the stage's progress lines, kept apart from the file
				`log() { printf '%s\\n' "$*"; }`,
				`NEO_ENV_FILE=${env}`,
				...Object.entries(flags).map(([k, v]) => `${k}=${v}`),
				block,
			].join("\n");
			let log = "";
			for (let i = 0; i < runs; i++)
				log += execFileSync("bash", ["-c", script], { encoding: "utf8" });
			const after = readFileSync(env, "utf8");
			const value = (key: string) =>
				new RegExp(`^${key}=(.*)$`, "m").exec(after)?.[1];
			return {
				after,
				log,
				features: value("NEO_FEATURES"),
				offered: value("NEO_FEATURES_OFFERED"),
			};
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	/** The NEO_FEATURES an install leaves in an env file that held `before` (null: no line), with the flags set. */
	const featuresAfter = (
		before: string | null,
		flags: Record<string, string> = {},
	) =>
		runStage(before === null ? "" : `NEO_FEATURES=${before}\n`, flags).features;
	/** The env file of a host that was offered `offered` before and holds `features`. */
	const envOf = (features: string, offered: string) =>
		`NEO_FEATURES=${features}\nNEO_FEATURES_OFFERED=${offered}\n`;
	// what a host from before NEO_FEATURES_OFFERED gets at the end of a list of its own
	const upgraded = (list: string) =>
		list.split(",").includes("terminal.servers")
			? list
			: `${list},terminal.servers`;
	const all = listOf("NEO_ALL_FEATURES").join(",");
	const three = listOf("NEO_3_FEATURES").join(",");
	const without = (list: string, names: string[]) =>
		list
			.split(",")
			.filter((n) => !names.includes(n))
			.join(",");

	test("of two NEO_FEATURES lines the last one counts, as for systemd", () => {
		const { after } = runStage(
			`NEO_FEATURES=home,files,desktop\nNEO_FEATURES=home,settings\nNEO_FEATURES_OFFERED=${all}\n`,
		);
		expect(after.match(/^NEO_FEATURES=.*$/gm)).toEqual([
			"NEO_FEATURES=home,settings,desktop",
		]);
	});
	test("a fresh install gets the Desktop view", () => {
		expect(featuresAfter(null)).toBe(all);
		expect(all.split(",")).toEqual(expect.arrayContaining(DESKTOP));
	});
	test("an upgrade from phase 3's exact default gets desktop and desktop.services", () => {
		expect(featuresAfter(three)).toBe(all);
	});
	test("an upgrade from the Desktop view era's exact default gets notes, also as a flag run left it", () => {
		const desktopEra = listOf("NEO_DESKTOP_FEATURES").join(",");
		expect(featuresAfter(desktopEra)).toBe(all);
		const noDocker = [
			"docker",
			"docker.git",
			"docker.tunnel",
			"docker.nas",
			"docker.backups",
		];
		expect(
			featuresAfter(without(desktopEra, noDocker), { NO_DOCKER: "1" }),
		).toBe(without(all, noDocker));
		// the owner's own variants of that list stay, and get the new name
		for (const mine of [
			`${desktopEra},docker.extra`,
			without(desktopEra, ["docker.tunnel"]),
		])
			expect(featuresAfter(mine), mine).toBe(upgraded(mine));
	});
	test("an upgrade from the Notes era's exact default gets updates and activity, also as a flag run left it; an edited list only gets the new name", () => {
		const notesEra = listOf("NEO_NOTES_FEATURES").join(",");
		expect(featuresAfter(notesEra)).toBe(all);
		const noDocker = [
			"docker",
			"docker.git",
			"docker.tunnel",
			"docker.nas",
			"docker.backups",
		];
		expect(featuresAfter(without(notesEra, noDocker), { NO_DOCKER: "1" })).toBe(
			without(all, noDocker),
		);
		const noNas = [
			"settings.storage",
			"machines.backups",
			"settings.backups",
			"docker.nas",
			"docker.backups",
		];
		expect(featuresAfter(without(notesEra, noNas), { NO_NAS: "1" })).toBe(
			without(all, noNas),
		);
		for (const mine of [
			`${notesEra},docker.extra`,
			`${notesEra},vscode`,
			without(notesEra, ["docker.tunnel"]),
		])
			expect(featuresAfter(mine), mine).toBe(upgraded(mine));
	});
	test("an upgrade from the Activity era's exact default gets the Assistant app, also as a flag run left it; an edited list only gets the new name", () => {
		const activityEra = listOf("NEO_ACTIVITY_FEATURES").join(",");
		expect(featuresAfter(activityEra)).toBe(all);
		const noDocker = [
			"docker",
			"docker.git",
			"docker.tunnel",
			"docker.nas",
			"docker.backups",
		];
		expect(
			featuresAfter(without(activityEra, noDocker), { NO_DOCKER: "1" }),
		).toBe(without(all, noDocker));
		for (const mine of [
			`${activityEra},docker.extra`,
			`${activityEra},vscode`,
			without(activityEra, ["docker.tunnel"]),
		])
			expect(featuresAfter(mine), mine).toBe(upgraded(mine));
	});
	test("an upgrade from the Assistant era's exact default gets saved servers, also as a flag run left it; so does an edited list", () => {
		const assistantEra = listOf("NEO_ASSISTANT_FEATURES").join(",");
		expect(featuresAfter(assistantEra)).toBe(all);
		const noDocker = [
			"docker",
			"docker.git",
			"docker.tunnel",
			"docker.nas",
			"docker.backups",
		];
		expect(
			featuresAfter(without(assistantEra, noDocker), { NO_DOCKER: "1" }),
		).toBe(without(all, noDocker));
		for (const mine of [
			`${assistantEra},vscode`,
			without(assistantEra, ["docker.tunnel"]),
		])
			expect(featuresAfter(mine), mine).toBe(upgraded(mine));
	});
	test("an older default is brought all the way", () => {
		expect(featuresAfter("home")).toBe(all);
		expect(featuresAfter("home,terminal,settings")).toBe(all);
		expect(featuresAfter(listOf("NEO_2C_FEATURES").join(","))).toBe(all);
	});
	test("an owner's own list keeps its names and order and gets desktop and the new name, even one that is phase 3's default plus or minus a name", () => {
		for (const mine of [
			`${three},docker.extra`,
			without(three, ["docker.tunnel"]),
			three.split(",").reverse().join(","),
			"home,docker",
		])
			expect(featuresAfter(mine), mine).toBe(upgraded(`${mine},desktop`));
		// with desktop in it only the new name is added
		expect(featuresAfter(`${three},desktop`)).toBe(
			upgraded(`${three},desktop`),
		);
		// desktop.services alone is not desktop: only the one name is added, and the other stays where the owner put it
		const mine = all.replace(",desktop,desktop.services", ",desktop.services");
		expect(featuresAfter(mine)).toBe(`${mine},desktop`);
	});
	test("every host has desktop: a hand-edited list without it gets it, and a second run changes nothing", () => {
		for (const mine of [
			"home,machines,settings",
			`${without(all, ["desktop", "desktop.services"])},docker.extra`,
			"home,terminal,settings,vscode",
		]) {
			const once = featuresAfter(mine);
			expect(once, mine).toBe(upgraded(`${mine},desktop`));
			expect(featuresAfter(once), mine).toBe(once);
		}
		// a list that has desktop gets no second one, wherever it stands in the list
		expect(featuresAfter("desktop,home")).toBe("desktop,home,terminal.servers");
		expect(featuresAfter("home,desktop,notes")).toBe(
			"home,desktop,notes,terminal.servers",
		);
	});
	test("with --skip-gateway an edited list still gets desktop, and not desktop.services", () => {
		expect(featuresAfter("home,docker", { SKIP_GATEWAY: "1" })).toBe(
			"home,docker,desktop,terminal.servers",
		);
	});
	test("verify.sh passes when the desktop feature is on and warns when it is off", () => {
		const verify = readFileSync(
			fileURLToPath(new URL("../../install/verify.sh", import.meta.url)),
			"utf8",
		);
		const at = verify.indexOf("*,desktop,*)");
		expect(at).toBeGreaterThan(0);
		const step = verify.slice(at, verify.indexOf("esac", at));
		expect(step).toContain(
			'pass "neo.env: the desktop feature is on (the shell\'s server-side settings)"',
		);
		expect(step).toContain('warn_check "neo.env: the desktop feature is off');
		// a missing feature is a warning, never a failure: the shell still runs, it only cannot keep its settings
		expect(step).not.toContain("fail ");
	});
	// R1 G7 M-2: systemd and neo read NEO_FEATURES="home, desktop" as home,desktop, so the installer must not append a second one.
	test("a quoted or spaced list that has desktop is left as it is", () => {
		// nothing is new for this host, so the value stays byte for byte
		for (const mine of [
			'"home,desktop"',
			"'home,desktop'",
			"home, desktop",
			'"home, desktop, notes"',
			'"desktop"',
		])
			expect(runStage(envOf(mine, all)).features, mine).toBe(mine);
	});
	test("a quoted or spaced list that lacks desktop gets it, written plain", () => {
		const want = "home,docker,desktop,terminal.servers";
		expect(featuresAfter('"home,docker"')).toBe(want);
		expect(featuresAfter("home, docker")).toBe(want);
		expect(runStage('NEO_FEATURES="home, docker"\n', {}, 2).features).toBe(
			want,
		);
	});
	test("verify.sh reads the list without quotes and blanks", () => {
		const verify = readFileSync(
			fileURLToPath(new URL("../../install/verify.sh", import.meta.url)),
			"utf8",
		);
		const at = verify.indexOf("desktop_features=");
		expect(at).toBeGreaterThan(0);
		expect(verify.slice(at, verify.indexOf("esac", at))).toMatch(
			/desktop_features="\$\{desktop_features\/\/\[.*\]\/\}"[\s\S]*case ",\$desktop_features," in[\s\S]*\*,desktop,\*\)/,
		);
	});
	test("an empty list gets just desktop and the new name", () => {
		expect(featuresAfter("")).toBe("desktop,terminal.servers");
	});
	test("desktop.services is not enough to count as desktop, and desktop never brings desktop.services with it", () => {
		expect(featuresAfter("home,desktop.services")).toBe(
			"home,desktop.services,desktop,terminal.servers",
		);
		expect(featuresAfter("home,settings")).not.toContain("desktop.services");
	});
	test("an owner who added vscode to the default keeps it through every later install; the installer never adds it", () => {
		expect(featuresAfter(`${all},vscode`)).toBe(`${all},vscode`);
		expect(featuresAfter(`${three},vscode`)).toBe(
			`${three},vscode,desktop,terminal.servers`,
		);
		expect(featuresAfter(null)).not.toContain("vscode");
		expect(featuresAfter("home,settings")).not.toContain("vscode");
	});
	test("the flags: --skip-gateway keeps desktop but not desktop.services; the list phase 3 left for them is migrated too", () => {
		const skipped = without(all, [
			"gateway",
			"gateway.lan-dns",
			"settings.network",
			"machines.web-address",
			"docker.tunnel",
			"desktop.services",
		]);
		expect(featuresAfter(null, { SKIP_GATEWAY: "1" })).toBe(skipped);
		// phase 3's default as that same --skip-gateway run left it
		const threeSkipped = without(three, [
			"gateway",
			"gateway.lan-dns",
			"settings.network",
			"machines.web-address",
			"docker.tunnel",
		]);
		expect(featuresAfter(threeSkipped, { SKIP_GATEWAY: "1" })).toBe(skipped);
		expect(featuresAfter(all, { NO_DOCKER: "1" })).toBe(all);
	});

	// NEO_FEATURES_OFFERED: a name that is new in the default is switched on once, also in a list the owner edited.
	const assistantEra = listOf("NEO_ASSISTANT_FEATURES").join(",");
	const DOCKER_NAS = ["docker.nas", "docker.backups"];

	test("an edited list gets the new name once, at its end, with one log line that names it", () => {
		const mine = `vscode,${assistantEra}`;
		const first = runStage(`NEO_FEATURES=${mine}\n`);
		expect(first.features).toBe(`${mine},terminal.servers`);
		expect(first.offered).toBe(all);
		expect(first.log.trim().split("\n")).toEqual([
			expect.stringMatching(/new features.*: terminal\.servers$/),
		]);
		const again = runStage(first.after);
		expect(again.after).toBe(first.after);
		expect(again.log).toBe("");
	});
	test("a later new name is added to a list that was offered everything else; names the owner took out stay out", () => {
		const mine = "vscode,home,desktop,app-login";
		const got = runStage(envOf(mine, assistantEra));
		expect(got.features).toBe(`${mine},terminal.servers`);
		expect(got.offered).toBe(all);
	});
	test("a name the owner takes out afterwards stays out, also when what is left is exactly an older default", () => {
		// an untouched default list minus the new name is the Assistant era's default, character for character
		const first = runStage(`NEO_FEATURES=${assistantEra}\n`);
		expect(first.features).toBe(all);
		expect(first.offered).toBe(all);
		for (const left of [
			assistantEra,
			`${assistantEra},vscode`,
			"home,terminal,settings,desktop",
		]) {
			const got = runStage(envOf(left, all), {}, 2);
			expect(got.features, left).toBe(left);
			expect(got.log, left).toBe("");
		}
	});
	test("a name a flag leaves out counts as offered, so a later run without the flag does not add it", () => {
		const offered = without(all, ["docker.tunnel", "terminal.servers"]);
		const flagged = runStage(envOf("home,desktop", offered), {
			SKIP_GATEWAY: "1",
		});
		expect(flagged.features).toBe("home,desktop,terminal.servers");
		expect(flagged.offered).toBe(`${offered},docker.tunnel,terminal.servers`);
		const plain = runStage(flagged.after);
		expect(plain.features).toBe("home,desktop,terminal.servers");
	});
	test("a new install records the whole default, also with a flag, and a later plain run adds nothing", () => {
		const fresh = runStage("");
		expect(fresh.features).toBe(all);
		expect(fresh.offered).toBe(all);
		const noNas = runStage("", { NO_NAS: "1" });
		expect(noNas.features).toBe(
			without(all, [
				"settings.storage",
				"machines.backups",
				"settings.backups",
				...DOCKER_NAS,
			]),
		);
		expect(noNas.offered).toBe(all);
		const plain = runStage(noNas.after);
		expect(plain.after).toBe(noNas.after);
	});
	test("names that are off by default are never added", () => {
		const got = runStage(envOf("home", ""));
		expect(got.features?.split(",").sort()).toEqual(all.split(",").sort());
		// whole names: `machines.memory-snapshots` is on, `memory` is not
		const names = got.features?.split(",");
		for (const id of OPT_IN) expect(names).not.toContain(id);
	});
	test("quoted or blank-padded values are read as neo reads them", () => {
		const got = runStage(
			'NEO_FEATURES="home, desktop"\nNEO_FEATURES_OFFERED="home, desktop"\n',
		);
		expect(got.features?.startsWith("home,desktop,machines,")).toBe(true);
		expect(got.features?.match(/\bhome\b/g)).toHaveLength(1);
		expect(got.offered?.startsWith("home,desktop,machines,")).toBe(true);
		expect(got.offered?.split(",").sort()).toEqual(all.split(",").sort());
	});
});
