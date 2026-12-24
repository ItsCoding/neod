import { afterEach, describe, expect, test, vi } from "vitest";
import { firstSilent, mustAnswer, shareMounts } from "./answers.js";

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
			{ at: "/mnt/neo/nas", place: "90:/mnt/neo/nas" },
			{ at: "/mnt/neo/my files", place: "91:/mnt/neo/my files" },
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

	test("is asked again after a while: the old look may never end", async () => {
		vi.useFakeTimers();
		const ask = async () => {
			const found = firstSilent(["/srv/stacks/b/gone"], look);
			await vi.advanceTimersByTimeAsync(20);
			return found;
		};
		await ask();
		await vi.advanceTimersByTimeAsync(4 * 60_000);
		await ask();
		expect(asked).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		await ask();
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

test("a folder that does not answer is said as that, not as missing", async () => {
	await expect(mustAnswer(["/srv/stacks/c/gone"], look)).rejects.toMatchObject({
		code: "UNAVAILABLE",
		message:
			"/srv/stacks/c/gone did not answer within 5 seconds (is the server of that share reachable?). Try again.",
	});
});
