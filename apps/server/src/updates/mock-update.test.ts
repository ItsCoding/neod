import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HelperClient } from "@neo/host";
import { releaseArchOf, type UpdateChannel } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import {
	createMockUpdate,
	type MockUpdate,
	type MockUpdateFail,
} from "./mock-update.js";
import { createNeoUpdateService } from "./neo-wiring.js";
import { verifyRelease } from "./release-check.js";
import type { NeoUpdateService } from "./service.js";

const WHO = { actor: "owner-1", ip: "10.0.0.5" };
const cleanup: Array<() => void> = [];
let dir: string;
let now: number;

const baseHelper: HelperClient = {
	async available() {
		return true;
	},
	async call() {
		throw new Error("the mock must not pass an update operation on");
	},
};

function boot(fail?: MockUpdateFail) {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const running = {
		version: "0.0.0",
		migrations: 80,
		arch: releaseArchOf(process.arch) ?? "amd64",
	};
	const mock: MockUpdate = createMockUpdate({
		clock: () => now,
		running,
		dir: join(dir, "updates"),
		rootDir: join(dir, "root"),
		fail,
		installMs: 0,
	});
	const service: NeoUpdateService = createNeoUpdateService({
		db,
		clock: () => now,
		helper: mock.helper(baseHelper),
		fallbackVersion: "0.0.0",
		onError: () => undefined,
		options: {
			enabled: true,
			dir: join(dir, "updates"),
			backupsDir: join(dir, "backups"),
			rootDir: join(dir, "root"),
			folders: {
				releasesDir: join(dir, "releases"),
				currentLink: join(dir, "current"),
			},
			running,
			freeBytes: async () => 2 ** 40,
			keys: mock.keys,
			keyInfo: mock.keyInfo,
			highest: mock.highest,
			feed: mock.feed,
		},
	});
	return { service, mock, running };
}

const until = async (fn: () => Promise<boolean>) => {
	for (let i = 0; i < 400; i += 1) {
		if (await fn()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("timed out");
};

/** Checks, updates to what the channel offers and waits for the end of the run. */
async function updateThrough(service: NeoUpdateService) {
	now += 61_000;
	const found = await service.check();
	const version = found?.candidate?.version;
	if (!version) throw new Error("nothing offered");
	await service.update(version, WHO);
	await service.settled();
	await until(async () => {
		await service.reconcile();
		return (await service.state()).active === null;
	});
	return version;
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-mock-update-"));
	now = 1_800_000_000_000;
});
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	rmSync(dir, { recursive: true, force: true });
});

describe("the mock update path", () => {
	test("each channel offers its own build, and the pretend install moves the running version", async () => {
		const { service, mock, running } = boot();
		for (const [channel, version] of [
			["release", mock.versions.release],
			["beta", mock.versions.beta],
			["nightly", mock.versions.nightly],
		] as [UpdateChannel, string][]) {
			await service.setChannel(channel, WHO);
			expect((await service.state()).feed.check).toMatchObject({
				ok: true,
				channel,
				candidate: {
					version,
					channel: channel === "release" ? "release" : channel,
				},
			});
			now += 61_000;
			expect(await updateThrough(service)).toBe(version);
			const state = await service.state();
			expect(state.last).toMatchObject({
				state: "succeeded",
				toVersion: version,
				source: "feed",
			});
			expect(state.runningVersion).toBe(version);
			expect(running.version).toBe(version);
		}
		// the nightly build is installed: the release channel's newest is now older than what runs
		await service.setChannel("release", WHO);
		const check = (await service.state()).feed.check;
		expect(check?.candidate).toBeUndefined();
		expect(check?.behind).toEqual({
			channel: "release",
			newest: mock.versions.release,
		});
		expect(readdirSync(join(dir, "updates"))).toEqual([]);
	});

	test("the release offer skips two older releases, each with its notes", async () => {
		const { service } = boot();
		await service.check();
		// the notes follow the offer
		await service.settled();
		const candidate = (await service.state()).feed.check?.candidate;
		expect(
			candidate?.skipped?.releases.map((r) => [r.version, r.state]),
		).toEqual([
			["0.9.0", "checked"],
			["0.8.0", "checked"],
		]);
		expect(candidate?.skipped?.releases[0]?.notes).toContain("0.9.0");
	});

	test("the pretend GitHub is signed with a key made in memory, and the host trusts nothing else", async () => {
		const { service, mock } = boot();
		await service.check();
		const keys = (await service.state()).feed.keys;
		expect(keys).toEqual([
			{ id: mock.signer.keyId, name: "mock", scope: "any", where: "host" },
		]);
		const other = createMockUpdate({
			clock: () => now,
			running: { version: "0.0.0", migrations: 80, arch: "amd64" },
			dir: join(dir, "updates"),
			rootDir: join(dir, "root"),
		});
		expect(other.signer.keyId).not.toBe(mock.signer.keyId);
	});

	test("a fixtures folder gets a local build signed with the mock key, which the host trusts", async () => {
		const fixturesDir = join(dir, "fixtures");
		const mock = createMockUpdate({
			clock: () => now,
			running: { version: "0.0.0", migrations: 80, arch: "amd64" },
			dir: join(dir, "updates"),
			rootDir: join(dir, "root"),
			fixturesDir,
		});
		const names = readdirSync(fixturesDir).sort();
		expect(names).toHaveLength(3);
		const manifest = names.find((n) => n.endsWith(".manifest.json"));
		const signature = names.find((n) => n.endsWith(".minisig2"));
		const tarball = names.find((n) => n.endsWith(".tar.gz"));
		expect(manifest && signature && tarball).toBeTruthy();
		const verified = verifyRelease(
			readFileSync(join(fixturesDir, manifest ?? "")),
			readFileSync(join(fixturesDir, signature ?? ""), "utf8"),
			await mock.keys(),
		);
		expect(verified.manifest.channel).toBe("local");
		expect(verified.manifest.version).toBe(mock.versions.local);
	});

	test("NEO_MOCK_UPDATE_FAIL=install: the run fails with a message and the version stays", async () => {
		const { service, running } = boot("install");
		await updateThrough(service);
		expect((await service.state()).last).toMatchObject({
			state: "failed",
			message: expect.stringContaining("installer"),
		});
		expect(running.version).toBe("0.0.0");
		expect(service.attention().map((i) => i.level)).toContain("error");
	});

	test("NEO_MOCK_UPDATE_FAIL=health: the run is rolled back with its reason", async () => {
		const { service, running } = boot("health");
		await updateThrough(service);
		expect((await service.state()).last).toMatchObject({
			state: "rolled-back",
			reason: expect.stringContaining("health check"),
		});
		expect(running.version).toBe("0.0.0");
	});

	test("NEO_MOCK_UPDATE_FAIL=signature: every build fails its signature and nothing is offered", async () => {
		const { service } = boot("signature");
		now += 61_000;
		const found = await service.check();
		expect(found?.candidate).toBeUndefined();
		expect(found?.blocked).toBe("signature-invalid");
		expect(service.attention().map((i) => i.id)).toEqual([
			`neo-update-blocked:${found?.latestSeen?.version}`,
		]);
	});
});

describe("the real host cannot reach the mock", () => {
	test("only main.ts loads the mock update path, and only through a dynamic import behind the mock-host check", () => {
		const root = join(__dirname, "..");
		const walk = (d: string): string[] =>
			readdirSync(d, { withFileTypes: true }).flatMap((e) =>
				e.isDirectory()
					? e.name === "node_modules"
						? []
						: walk(join(d, e.name))
					: e.name.endsWith(".ts")
						? [join(d, e.name)]
						: [],
			);
		const users = walk(root).filter((file) => {
			if (file.endsWith("mock-update.ts") || file.endsWith(".test.ts"))
				return false;
			return /mock-(update|signing)\.js/.test(readFileSync(file, "utf8"));
		});
		expect(users.map((f) => f.slice(root.length + 1))).toEqual(["main.ts"]);
		const main = readFileSync(join(root, "main.ts"), "utf8");
		expect(main).not.toMatch(/^import .*mock-update/m);
		expect(main).toMatch(
			/env\.NEO_HOST === "mock" && env\.NEO_MOCK_RELEASE_FEED === "1"\s*\? await \(async \(\) => \{\s*const \{ createMockUpdate \} = await import\("\.\/updates\/mock-update\.js"\)/,
		);
	});
});
