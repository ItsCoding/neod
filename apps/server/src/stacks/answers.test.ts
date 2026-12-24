import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { firstSilent, mustAnswer, shareMounts, waiting } from "./answers.js";

// The looks themselves: which paths share one, when a path is asked again and how many may wait at once.

/** Looks that wait until the test lets them end. */
const hung: (() => void)[] = [];
const asked: string[] = [];
/** A file system where every path below a folder named `gone` never answers. */
const stat = (path: string): Promise<unknown> => {
	asked.push(path);
	return path.includes("/gone")
		? new Promise<void>((done) => hung.push(done))
		: Promise.resolve();
};
const look = { stat, answerMs: 20 };

afterEach(async () => {
	vi.useRealTimers();
	for (const done of hung.splice(0)) done();
	asked.length = 0;
	// (the ends of those looks are a few promises away)
	await new Promise((done) => setTimeout(done, 0));
});

/** As `/proc/self/mountinfo` says it on a server: neod's unit binds the stacks folder, the shares are NFS below `/mnt/neo`. */
const table = (nas: number) =>
	[
		"25 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw",
		"410 25 259:2 /srv/stacks /srv/stacks rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw",
		"88 25 0:40 / /mnt/neo/nas rw,relatime shared:30 - autofs systemd-1 rw",
		`${nas} 88 0:52 / /mnt/neo/nas rw,relatime shared:41 - nfs 192.168.1.20:/export rw,hard`,
		"91 25 0:53 / /mnt/neo/my\\040files rw - cifs //192.168.1.20/files rw",
		"",
	].join("\n");

describe("the mounts whose server can go away", () => {
	test("shares and automounts, not neod's own bind of the stacks folder", () => {
		expect(shareMounts(table(90))).toEqual([
			{ at: "/mnt/neo/nas", place: "88:/mnt/neo/nas" },
			{ at: "/mnt/neo/nas", place: "90:/mnt/neo/nas", server: "192.168.1.20" },
			{
				at: "/mnt/neo/my files",
				place: "91:/mnt/neo/my files",
				server: "192.168.1.20",
			},
		]);
	});

	test("a share that is mounted again is another place", () => {
		expect(shareMounts(table(90))[1]?.place).not.toBe(
			shareMounts(table(120))[1]?.place,
		);
	});
});

describe("one silent path", () => {
	test("does not make another path of the same share silent", async () => {
		const o = { ...look, mounts: ["/mnt/neo/nas"] };
		const slow = firstSilent(["/mnt/neo/nas/one/gone"], o);
		expect(await firstSilent(["/mnt/neo/nas/two"], o)).toBeNull();
		expect(await slow).toBe("/mnt/neo/nas/one/gone");
	});

	test("has one look, however often it is asked", async () => {
		await Promise.all([
			firstSilent(["/srv/stacks/a/gone"], look),
			firstSilent(["/srv/stacks/a/gone"], look),
		]);
		await firstSilent(["/srv/stacks/a/gone"], look);
		expect(asked).toHaveLength(1);
	});

	test("keeps nothing of the questions whose time is up", async () => {
		for (let n = 0; n < 5; n++) await firstSilent(["/srv/stacks/w/gone"], look);
		expect(asked).toHaveLength(1);
		expect(waiting()).toBe(0);
	});

	test("is not asked twice while the first look is out, unless its share was mounted again", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const ask = (nas: number) =>
			firstSilent(["/mnt/neo/nas/again/gone"], {
				...look,
				mounts: shareMounts(table(nas)),
			});
		await ask(90);
		vi.setSystemTime(Date.now() + 6 * 60_000);
		await ask(90);
		expect(asked).toHaveLength(1);
		await ask(120);
		expect(asked).toHaveLength(2);
	});

	test("a run that remembers silent shares leaves the whole share alone", async () => {
		const o = { ...look, mounts: ["/mnt/neo/nas"], silent: new Set<string>() };
		await firstSilent(["/mnt/neo/nas/gone"], o);
		expect(await firstSilent(["/mnt/neo/nas/other"], o)).toBe(
			"/mnt/neo/nas/other",
		);
		expect(asked).toEqual(["/mnt/neo/nas/gone"]);
	});
});

describe("how many looks wait at once", () => {
	const ask = (path: string) =>
		firstSilent([path], { ...look, mounts: ["/mnt/neo/a", "/mnt/neo/b"] });

	test("four on one share; other places are still asked", async () => {
		await Promise.all(
			[1, 2, 3, 4, 5, 6].map((n) => ask(`/mnt/neo/a/gone${n}`)),
		);
		expect(asked).toHaveLength(4);
		expect(await ask("/mnt/neo/b/there")).toBeNull();
		expect(await ask("/srv/stacks/there")).toBeNull();
	});

	test("twelve in all, so that neod keeps threads for everything else", async () => {
		await Promise.all(
			Array.from({ length: 15 }, (_, n) => ask(`/srv/stacks/gone${n}`)),
		);
		expect(asked).toHaveLength(12);
	});

	test("many questions at once to a share that answers are all answered", async () => {
		const found = await Promise.all(
			Array.from({ length: 30 }, (_, n) => ask(`/mnt/neo/b/${n}`)),
		);
		expect(found.every((f) => f === null)).toBe(true);
		expect(asked).toHaveLength(30);
	});
});

describe("a dead NAS and the rest of the server", () => {
	/** Asks `dead` every half minute for 15 minutes, as the watch and the pages do, then what must still answer. */
	const forAQuarterHour = async (
		dead: string[],
		mounts: string[],
		healthy: string[],
	) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		for (let round = 0; round < 30; round++) {
			await Promise.all(
				dead.map((path) => firstSilent([path], { ...look, mounts })),
			);
			vi.setSystemTime(Date.now() + 30_000);
		}
		for (const path of healthy)
			expect(await firstSilent([path], { ...look, mounts })).toBeNull();
	};

	test("three dead shares with four paths each leave the local disk and other shares answered", async () => {
		const dead = ["a", "b", "c"].flatMap((share) =>
			[1, 2, 3, 4].map((n) => `/mnt/neo/${share}/gone${n}`),
		);
		await forAQuarterHour(
			dead,
			["a", "b", "c", "d"].map((share) => `/mnt/neo/${share}`),
			["/srv/stacks/app", "/mnt/neo/d/there"],
		);
		expect(asked.filter((p) => p.includes("/gone")).length).toBeLessThanOrEqual(
			8,
		);
	});

	test("five dead shares of one server leave room for the shares of another", async () => {
		const nas = (name: string, server: string) => ({
			at: `/mnt/neo/${name}`,
			place: name,
			server,
		});
		const dead = ["a", "b", "c", "d", "e"];
		const mounts = [
			...dead.map((name) => nas(name, "192.168.1.20")),
			nas("other", "192.168.1.21"),
		];
		for (const name of dead)
			for (const n of [1, 2, 3, 4])
				await firstSilent([`/mnt/neo/${name}/gone${n}`], { ...look, mounts });
		expect(
			await firstSilent(["/mnt/neo/other/there"], { ...look, mounts }),
		).toBeNull();
	});

	test("stack folders that are links into one share are on that share", async () => {
		const stacks = mkdtempSync(join(tmpdir(), "neo-answers-"));
		try {
			const dead = [1, 2, 3].flatMap((n) => {
				const folder = join(stacks, `gone${n}`);
				symlinkSync(`/mnt/neo/a/app${n}`, folder);
				return ["compose.yaml", ".env", "data", "config"].map(
					(name) => `${folder}/${name}`,
				);
			});
			await forAQuarterHour(
				dead,
				["/mnt/neo/a"],
				[join(stacks, "healthy", "compose.yaml")],
			);
			// one place: its four looks, not four for each stack
			expect(asked.filter((p) => p.includes("/gone"))).toHaveLength(4);
		} finally {
			rmSync(stacks, { recursive: true, force: true });
		}
	});
});

test("a folder that does not answer is said as that, not as missing", async () => {
	await expect(mustAnswer(["/srv/stacks/c/gone"], look)).rejects.toMatchObject({
		code: "UNAVAILABLE",
		message:
			"/srv/stacks/c/gone did not answer within 5 seconds (is the server of that share reachable?). Try again.",
	});
});
