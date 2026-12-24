import type { FilePlace } from "@neo/shared";
import { describe, expect, it, vi } from "vitest";
import { copyName, runBatch, sideOf, summarize } from "./bulk";

const place = (
	id: FilePlace["id"],
	path: string,
	as: FilePlace["as"],
): FilePlace => ({
	id,
	group: "locations",
	kind: "yours",
	label: id,
	path,
	available: true,
	reason: null,
	as,
	detach: null,
});
const PLACES = [
	place("home", "/home/user", "login"),
	place("host", "/", "login"),
	place("shares", "/mnt/neo", "neo"),
	place("stacks", "/srv/stacks", "neo"),
];

describe("runBatch", () => {
	it("runs every name, keeps going after a failure and reports each", async () => {
		const seen: string[] = [];
		const results = await runBatch(["a", "b", "c"], async (name) => {
			seen.push(name);
			if (name === "b") throw new Error("Permission denied for user");
		});
		expect(seen.sort()).toEqual(["a", "b", "c"]);
		expect(results).toEqual([
			{ name: "a", ok: true },
			{ name: "b", ok: false, error: "Permission denied for user" },
			{ name: "c", ok: true },
		]);
	});

	it("never has more than the allowed number running", async () => {
		let running = 0;
		let peak = 0;
		await runBatch(
			Array.from({ length: 10 }, (_, i) => `n${i}`),
			async () => {
				running += 1;
				peak = Math.max(peak, running);
				await new Promise((r) => setTimeout(r, 5));
				running -= 1;
			},
			{ concurrency: 2 },
		);
		expect(peak).toBe(2);
	});

	it("stops starting names when aborted, and says so for the rest", async () => {
		const controller = new AbortController();
		const results = await runBatch(
			["a", "b", "c", "d"],
			async (name) => {
				if (name === "a") controller.abort();
			},
			{ concurrency: 1, signal: controller.signal },
		);
		expect(results.map((r) => r.ok)).toEqual([true, false, false, false]);
		expect(results[1]?.error).toBe("Stopped");
	});

	it("reports progress", async () => {
		const progress = vi.fn();
		await runBatch(["a", "b"], async () => {}, {
			onProgress: progress,
			concurrency: 1,
		});
		expect(progress.mock.calls).toEqual([
			[1, 2],
			[2, 2],
		]);
	});

	it("handles an empty list", async () => {
		await expect(runBatch([], async () => {})).resolves.toEqual([]);
	});
});

describe("summarize", () => {
	it("says what happened in one line", () => {
		expect(summarize("Moved", [{ name: "a", ok: true }])).toBe("Moved 1 item");
		expect(
			summarize("Moved", [
				{ name: "a", ok: true },
				{ name: "b", ok: true },
			]),
		).toBe("Moved 2 items");
		expect(
			summarize("Copied", [
				{ name: "a", ok: true },
				{ name: "b", ok: false, error: "x" },
				{ name: "c", ok: false, error: "y" },
			]),
		).toBe("Copied 1 of 3 items; 2 failed");
	});
});

describe("copyName", () => {
	it("puts copy before the extension and counts up", () => {
		expect(copyName("a.txt", new Set(["a.txt"]))).toBe("a copy.txt");
		expect(copyName("a.txt", new Set(["a.txt", "a copy.txt"]))).toBe(
			"a copy 2.txt",
		);
		expect(copyName("dir", new Set(["dir"]))).toBe("dir copy");
		expect(copyName(".profile", new Set())).toBe(".profile copy");
		expect(copyName("archive.tar.gz", new Set())).toBe("archive.tar copy.gz");
	});
});

describe("sideOf", () => {
	it("tells the login user's files from the neo user's", () => {
		expect(sideOf("/home/user/docs", PLACES)).toBe("login");
		expect(sideOf("/etc", PLACES)).toBe("login");
		expect(sideOf("/mnt/neo", PLACES)).toBe("neo");
		expect(sideOf("/mnt/neo/nas/isos", PLACES)).toBe("neo");
		expect(sideOf("/srv/stacks/web/compose.yaml", PLACES)).toBe("neo");
		expect(sideOf("/mnt/neo2", PLACES)).toBe("login");
		expect(sideOf("/srv/stacks-old", PLACES)).toBe("login");
	});
	it("counts everything below the shares and the drives as the neo user's side", () => {
		// a folder below /mnt/neo that is no configured share, and a drive that is no place any more
		const places = [
			place("home", "/home/user", "login"),
			place("host", "/", "login"),
			place("share:nas", "/mnt/neo/nas", "neo"),
		];
		expect(sideOf("/mnt/neo/old/x", places)).toBe("neo");
		expect(sideOf("/media/neo/stick", places)).toBe("neo");
		expect(sideOf("/media/other", places)).toBe("login");
	});
	it("treats everything as the login user's when no place is the neo user's (a machine)", () => {
		expect(sideOf("/mnt/neo/x", [place("host", "/", "login")])).toBe("login");
		expect(sideOf("/x", [])).toBe("login");
	});
});
