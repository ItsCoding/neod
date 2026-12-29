import { describe, expect, test } from "vitest";
import { type CliDeps, EXIT_FAILED, EXIT_OK, runCli } from "./cli.js";
import {
	type ConversionCheckDeps,
	conversionProblems,
	realConversionCheckDeps,
} from "./conversion-check.js";

// `neo-unlock conversion-check`: phase 1 of the conversion (install/tools/state-lock/prepare-usb.sh) refuses unless the Docker backup
// repository is ready, because a host with the state lock never writes a plain backup folder (review 5, I1; MUST-PROVE P4).

const ready: ConversionCheckDeps = {
	settings: async () => ({
		target: { mount: "/mnt/neo/share", folder: "neo-backups" },
		initialised: true,
	}),
	mounted: async () => true,
	passwordPresent: async () => true,
	dockerStoreMoved: async () => false,
};

describe("realConversionCheckDeps", () => {
	test("the share named in the settings is looked at as a folder below the mount root (E3b, bug 1)", async () => {
		const asked: string[] = [];
		const deps = realConversionCheckDeps({
			dbPath: "/nonexistent/neo.db",
			keyPath: "/nonexistent/secret.key",
			mountRoot: "/mnt/neo",
			mountedAt: async (p) => {
				asked.push(p);
				return true;
			},
		});
		expect(await deps.mounted("secretshare")).toBe(true);
		expect(asked).toEqual(["/mnt/neo/secretshare"]);
	});
});

describe("conversionProblems", () => {
	test("a set up repository on a mounted share with its password is ready", async () => {
		expect(await conversionProblems(ready)).toEqual([]);
	});

	test("Docker's images on a data disk, or their old copy on the root, come back first", async () => {
		const p = await conversionProblems({
			...ready,
			dockerStoreMoved: async () => true,
		});
		expect(p).toHaveLength(1);
		expect(p[0]).toContain("delete the old copy first");
		for (const path of [
			"/etc/systemd/system/containerd.service.d/60-neo-docker-store.conf",
			"/var/lib/containerd.neo-old",
			"/var/lib/containerd.neo-older",
		]) {
			const deps = realConversionCheckDeps({
				dbPath: "/nonexistent/neo.db",
				keyPath: "/nonexistent/secret.key",
				exists: (asked) => asked === path,
			});
			expect(await deps.dockerStoreMoved()).toBe(true);
		}
	});

	test("no Docker backup target: there is no repository to rely on", async () => {
		const p = await conversionProblems({
			...ready,
			settings: async () => ({ target: null, initialised: false }),
		});
		expect(p).toHaveLength(1);
		expect(p[0]).toContain("no backup target");
	});

	test("a target whose repository was never initialised", async () => {
		const p = await conversionProblems({
			...ready,
			settings: async () => ({
				target: { mount: "/mnt/neo/share", folder: "neo-backups" },
				initialised: false,
			}),
		});
		expect(p.join(" ")).toContain("not set up");
	});

	test("a share that is not mounted right now", async () => {
		const p = await conversionProblems({
			...ready,
			mounted: async () => false,
		});
		expect(p.join(" ")).toContain("/mnt/neo/share");
		expect(p.join(" ")).toContain("not mounted");
	});

	test("a missing repository password", async () => {
		const p = await conversionProblems({
			...ready,
			passwordPresent: async () => false,
		});
		expect(p.join(" ")).toContain("password");
	});

	test("an unreadable database counts as a problem, never as ready", async () => {
		const p = await conversionProblems({
			...ready,
			settings: async () => null,
		});
		expect(p.join(" ")).toContain("could not be read");
	});
});

function cliDeps(
	check: ConversionCheckDeps | undefined,
	root = true,
): { deps: CliDeps; out: string[]; err: string[] } {
	const out: string[] = [];
	const err: string[] = [];
	const deps = {
		isRoot: () => root,
		stdinIsTty: false,
		readSecretTty: async () => "",
		readStdin: async () => "",
		send: async () => ({ result: "error" }) as never,
		env: {},
		ttyName: null,
		out: (l: string) => out.push(l),
		err: (l: string) => err.push(l),
		deviceOpen: async () => false,
		unitState: async () => "inactive",
		sleep: async () => {},
		now: () => 0,
		...(check ? { conversionCheck: check } : {}),
	} as CliDeps;
	return { deps, out, err };
}

describe("neo-unlock conversion-check", () => {
	test("prints ok and exits 0 when the repository is ready", async () => {
		const { deps, out } = cliDeps(ready);
		expect(await runCli(["conversion-check"], deps)).toBe(EXIT_OK);
		expect(out.join("\n")).toContain("ready");
	});

	test("prints each problem and exits non-zero", async () => {
		const { deps, err } = cliDeps({ ...ready, mounted: async () => false });
		expect(await runCli(["conversion-check"], deps)).toBe(EXIT_FAILED);
		expect(err.join("\n")).toContain("not mounted");
	});

	test("without the parts it needs it says so and fails", async () => {
		const { deps, err } = cliDeps(undefined);
		expect(await runCli(["conversion-check"], deps)).toBe(EXIT_FAILED);
		expect(err.join("\n")).toContain("cannot check");
	});
});
