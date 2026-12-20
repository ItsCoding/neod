import { describe, expect, test } from "vitest";
import {
	collectReleases,
	compareReleaseVersions,
	normalizeVersion,
	parseGithubSource,
	RATE_LIMIT_NOTE,
} from "./github.js";

describe("parseGithubSource", () => {
	test("reads owner and repo from the usual label shapes", () => {
		for (const source of [
			"https://github.com/immich-app/immich",
			"https://github.com/immich-app/immich.git",
			"http://github.com/immich-app/immich/tree/main/server",
			"https://www.github.com/immich-app/immich#readme",
			"git@github.com:immich-app/immich.git",
			"git+https://github.com/immich-app/immich.git",
		])
			expect(parseGithubSource(source), source).toEqual({
				owner: "immich-app",
				repo: "immich",
			});
	});

	test("anything that is not a plain GitHub repository gives null", () => {
		for (const source of [
			null,
			"",
			"https://gitlab.com/o/r",
			"https://github.com.evil.example/o/r",
			"https://evil.example/github.com/o/r",
			"https://github.com/o",
			"https://github.com/../etc",
			"https://github.com/o/r$(id)",
			"ftp://github.com/o/r",
		])
			expect(parseGithubSource(source), String(source)).toBeNull();
	});
});

describe("versions", () => {
	test("a leading v is dropped, numbers compare numerically, a pre-release is older", () => {
		expect(normalizeVersion("v1.2.3")).toBe("1.2.3");
		expect(normalizeVersion("version")).toBe("version");
		expect(compareReleaseVersions("v1.9.0", "1.10.0")).toBe(-1);
		expect(compareReleaseVersions("1.2", "1.2.0")).toBe(0);
		expect(compareReleaseVersions("1.2.0-rc1", "1.2.0")).toBe(-1);
		expect(compareReleaseVersions("1.2.0-rc2", "1.2.0-rc1")).toBe(1);
		expect(compareReleaseVersions("2024.11.1", "2024.9.3")).toBe(1);
		expect(compareReleaseVersions("latest", "1.0")).toBeNull();
	});
});

const release = (
	tag: string,
	body = `notes of ${tag}`,
	over: Record<string, unknown> = {},
) => ({
	tag_name: tag,
	body,
	published_at: "2025-11-01T10:00:00Z",
	draft: false,
	...over,
});

function api(pages: unknown[][], status = 200) {
	const urls: string[] = [];
	const fetchFn = (async (url: string) => {
		urls.push(url);
		const page = Number(new URL(url).searchParams.get("page"));
		if (status !== 200) return new Response("{}", { status });
		return new Response(JSON.stringify(pages[page - 1] ?? []), { status: 200 });
	}) as typeof fetch;
	return { fetchFn, urls };
}

describe("collectReleases", () => {
	const repo = { owner: "immich-app", repo: "immich" };

	test("the releases after `from` up to `to`, newest first, with or without a v prefix", async () => {
		const { fetchFn, urls } = api([
			[
				release("v1.125.0"),
				release("v1.124.0"),
				release("v1.123.0", "mid", { draft: false }),
				release("v1.122.0-rc1"),
				release("v1.121.0"),
				release("1.120.2"),
				release("v1.119.0"),
			],
		]);
		const out = await collectReleases(
			{ fetch: fetchFn },
			repo,
			"v1.120.2",
			"v1.124.0",
		);
		expect(urls).toHaveLength(1);
		expect(urls[0]).toBe(
			"https://api.github.com/repos/immich-app/immich/releases?per_page=100&page=1",
		);
		const tags = [...out.text.matchAll(/^## (\S+)/gm)].map((m) => m[1]);
		expect(tags).toEqual(["v1.124.0", "v1.123.0", "v1.122.0-rc1", "v1.121.0"]);
		expect(out.releases).toBe(4);
		expect(out.text).not.toContain("v1.125.0");
		expect(out.text).not.toContain("1.119");
		expect(out.notes).toEqual([]);
	});

	test("drafts are skipped; tags that are not versions only count when they are the target", async () => {
		const { fetchFn } = api([
			[
				release("nightly"),
				release("v2.0", "n", { draft: true }),
				release("2.0.1"),
				release("1.0"),
			],
		]);
		const out = await collectReleases({ fetch: fetchFn }, repo, "1.0", "2.0.1");
		expect(out.releases).toBe(1);
		expect(out.text).toContain("## 2.0.1");
	});

	test("pages: at most three, and it stops early at the installed version", async () => {
		const fill = (start: number) =>
			Array.from({ length: 100 }, (_, i) => release(`v1.${start - i}.0`, "x"));
		const three = api([fill(500), fill(400), fill(300), fill(200)]);
		await collectReleases({ fetch: three.fetchFn }, repo, "v1.1.0", "v1.500.0");
		expect(three.urls).toHaveLength(3);
		const early = api([fill(500), fill(400), fill(300)]);
		await collectReleases(
			{ fetch: early.fetchFn },
			repo,
			"v1.450.0",
			"v1.500.0",
		);
		expect(early.urls).toHaveLength(1);
	});

	test("a rate limit (403 or 429) skips the source with the note", async () => {
		for (const status of [403, 429]) {
			const { fetchFn } = api([], status);
			const out = await collectReleases({ fetch: fetchFn }, repo, "1.0", "2.0");
			expect(out).toMatchObject({ text: "", releases: 0, bytes: 0 });
			expect(out.notes).toEqual([RATE_LIMIT_NOTE]);
		}
		expect(RATE_LIMIT_NOTE).toBe("GitHub rate limit; skipped");
	});

	test("what was read before a rate limit on a later page is kept, with the note", async () => {
		let n = 0;
		const fetchFn = (async () => {
			n += 1;
			return n === 1
				? new Response(
						JSON.stringify(
							Array.from({ length: 100 }, (_, i) => release(`v9.${200 - i}.0`)),
						),
						{ status: 200 },
					)
				: new Response("{}", { status: 429 });
		}) as typeof fetch;
		const out = await collectReleases(
			{ fetch: fetchFn },
			repo,
			"v1.0.0",
			"v9.200.0",
		);
		expect(out.releases).toBeGreaterThan(0);
		expect(out.notes).toEqual([RATE_LIMIT_NOTE]);
	});

	test("404, other statuses, a network error and junk give a note, never a throw", async () => {
		expect(
			(await collectReleases({ fetch: api([], 404).fetchFn }, repo, "1", "2"))
				.notes[0],
		).toMatch(/no releases/);
		expect(
			(await collectReleases({ fetch: api([], 500).fetchFn }, repo, "1", "2"))
				.notes[0],
		).toMatch(/answered 500/);
		const down = (async () => {
			throw new Error("ECONNRESET");
		}) as typeof fetch;
		expect(
			(await collectReleases({ fetch: down }, repo, "1", "2")).notes[0],
		).toMatch(/did not answer/);
		const junk = (async () =>
			new Response("<html>", { status: 200 })) as typeof fetch;
		expect(
			(await collectReleases({ fetch: junk }, repo, "1", "2")).notes[0],
		).toMatch(/unexpected/);
	});

	test("no release in the range says so", async () => {
		const { fetchFn } = api([[release("v1.0.0")]]);
		const out = await collectReleases(
			{ fetch: fetchFn },
			repo,
			"v1.0.0",
			"v1.1.0",
		);
		expect(out.releases).toBe(0);
		expect(out.notes).toEqual(["No GitHub release between v1.0.0 and v1.1.0"]);
	});

	test("the text is capped at 128 KB, control characters are removed, and redirects are refused", async () => {
		const big = "line of release notes\n".repeat(3000);
		const { fetchFn } = api([
			[
				release("v3.0.0", `\u001b[1mbold\u0000${big}`),
				release("v2.0.0", big),
				release("v1.5.0", big),
				release("v1.0.0"),
			],
		]);
		const out = await collectReleases(
			{ fetch: fetchFn },
			repo,
			"v1.0.0",
			"v3.0.0",
		);
		expect(out.bytes).toBeLessThanOrEqual(128 * 1024);
		expect(out.text).toContain("bold");
		expect(out.text).not.toContain("\u0000");
		expect(out.text).not.toContain("\u001b");
		expect(out.notes).toContain("The release notes were cut to 128 KB");
		let init: RequestInit | undefined;
		const spy = (async (_u: string, i?: RequestInit) => {
			init = i;
			return new Response("[]", { status: 200 });
		}) as typeof fetch;
		await collectReleases({ fetch: spy }, repo, "1", "2");
		expect(init?.redirect).toBe("error");
	});
});
