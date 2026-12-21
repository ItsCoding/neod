import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manifestName, PROJECT, signatureName, tarballName } from "@neo/shared";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import {
	makeReleaseTestKey,
	type ReleaseTestKey,
} from "../../../../tests/support/release-test-key.js";
import { createReleaseFeed, type ReleaseFeedDeps } from "./feed.js";
import {
	asReleaseKey,
	type SignedBuild,
	type SignedBuildOptions,
	signedBuild,
} from "./signed-fixtures.js";

const T0 = Date.parse("2027-01-15T12:00:00Z");
const DOWNLOADS = `https://github.com/${PROJECT.repo}/releases/download`;
const LIST = `https://api.github.com/repos/${PROJECT.repo}/releases?per_page=30`;
const NIGHTLY = "1.3.0-nightly.202701141000.g1234567";

let key: ReleaseTestKey;
let other: ReleaseTestKey;
let nightlyOnly: ReleaseTestKey;
const cache = new Map<string, SignedBuild>();

beforeAll(() => {
	key = makeReleaseTestKey("node");
	other = makeReleaseTestKey("node");
	nightlyOnly = makeReleaseTestKey("node");
});

function build(
	options: SignedBuildOptions,
	signer: "key" | "other" | "nightlyOnly" = "key",
): SignedBuild {
	const id = JSON.stringify([options, signer]);
	let b = cache.get(id);
	if (!b) {
		const k = signer === "key" ? key : signer === "other" ? other : nightlyOnly;
		b = signedBuild(k, options);
		cache.set(id, b);
	}
	return b;
}

interface Entry {
	tag: string;
	build: SignedBuild;
	draft?: boolean;
	prerelease?: boolean;
	/** Asset names to leave out. */
	omit?: string[];
	/** Asset URL by name, when it should not be the release download URL. */
	url?: Record<string, string>;
	published?: string;
}

const isPre = (version: string) => version.includes("-");

function assetsOf(e: Entry) {
	const version = e.build.version;
	const names = [
		tarballName(version, "amd64"),
		manifestName(version, "amd64"),
		signatureName(version, "amd64"),
	].filter((n) => !(e.omit ?? []).includes(n));
	return names.map((name) => ({
		name,
		browser_download_url: e.url?.[name] ?? `${DOWNLOADS}/${e.tag}/${name}`,
	}));
}

const listBody = (entries: Entry[]) =>
	JSON.stringify(
		entries.map((e) => ({
			tag_name: e.tag,
			draft: e.draft ?? false,
			prerelease: e.prerelease ?? isPre(e.build.version),
			published_at: e.published ?? "2027-01-12T10:04:11Z",
			assets: assetsOf(e),
		})),
	);

const rel = (version: string, over: Partial<Entry> = {}, opts = {}): Entry => ({
	tag: `v${version}`,
	build: build({ version, ...opts }),
	...over,
});

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

let calls: { url: string; headers: Record<string, string> }[];
let files: Map<string, Handler>;
let listHandler: Handler;
let now: number;
let keys: ReturnType<typeof asReleaseKey>[];
let running: { version: string; migrations: number };
let channel: "release" | "beta" | "nightly";
let highest: string | null;
let tmp: string;

const fakeFetch = (async (
	input: string | URL | Request,
	init?: RequestInit,
) => {
	const url = String(input);
	const headers = (init?.headers ?? {}) as Record<string, string>;
	calls.push({ url, headers });
	if (url === LIST) return listHandler(url, init ?? {});
	const handler = files.get(url);
	if (!handler) return new Response("not found", { status: 404 });
	return handler(url, init ?? {});
}) as typeof fetch;

function serve(entries: Entry[], extra: Partial<Record<string, Handler>> = {}) {
	listHandler = () =>
		new Response(listBody(entries), {
			status: 200,
			headers: { etag: 'W/"one"' },
		});
	files = new Map();
	for (const e of entries) {
		const b = e.build;
		const base = `${DOWNLOADS}/${e.tag}`;
		files.set(
			`${base}/${manifestName(b.version, "amd64")}`,
			() => new Response(b.manifest),
		);
		files.set(
			`${base}/${signatureName(b.version, "amd64")}`,
			() => new Response(b.signature),
		);
		files.set(
			`${base}/${tarballName(b.version, "amd64")}`,
			() => new Response(new Uint8Array(b.tarball)),
		);
	}
	for (const [url, handler] of Object.entries(extra))
		if (handler) files.set(url, handler);
}

const feed = (over: Partial<ReleaseFeedDeps> = {}) =>
	createReleaseFeed({
		fetch: fakeFetch,
		keys: async () => keys,
		channel: () => channel,
		running: () => running,
		highest: async () => highest,
		hostArch: "amd64",
		clock: () => now,
		...over,
	});

beforeEach(() => {
	calls = [];
	files = new Map();
	now = T0;
	keys = [asReleaseKey(key)];
	running = { version: "1.0.0", migrations: 28 };
	channel = "release";
	highest = null;
	tmp = mkdtempSync(join(tmpdir(), "neo-feed-"));
});
afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
	vi.useRealTimers();
});

describe("what the check offers", () => {
	test("the newest signed release for this host, with the notes and the key from the verified manifest", async () => {
		serve([
			rel("1.1.0"),
			rel("1.2.0", {}, { notes: "Fixes.", security: true }),
		]);
		const result = await feed().check();
		expect(result).toMatchObject({
			ok: true,
			channel: "release",
			latestSeen: { version: "1.2.0", channel: "release" },
			candidate: {
				version: "1.2.0",
				channel: "release",
				security: true,
				notes: "Fixes.",
				keyId: key.keyId,
			},
		});
		expect(result.candidate?.manifest).toBe(
			build({ version: "1.2.0", notes: "Fixes.", security: true }).manifest,
		);
		expect(result.blocked).toBeUndefined();
	});

	test("nothing newer: no candidate and no complaint; the newest equal to the running one is not 'behind'", async () => {
		running = { version: "1.2.0", migrations: 30 };
		serve([rel("1.2.0")]);
		const result = await feed().check();
		expect(result.ok).toBe(true);
		expect(result.candidate).toBeUndefined();
		expect(result.behind).toBeUndefined();
		expect(result.blocked).toBeUndefined();
	});

	test("an empty list is a calm answer", async () => {
		serve([]);
		expect(await feed().check()).toMatchObject({ ok: true });
	});

	test("what is not a build for this host is skipped: drafts, odd tags, local builds, wrong flags, missing or foreign assets", async () => {
		const good = rel("1.1.0");
		serve([
			rel("1.9.0", { draft: true }),
			{ ...rel("1.8.0"), tag: "v1.8" },
			{ ...rel("1.7.0"), tag: "nightly" },
			rel("1.6.0", { prerelease: true }),
			rel("1.5.1-beta.1", { prerelease: false }),
			rel("1.5.0", { omit: [signatureName("1.5.0", "amd64")] }),
			rel("1.4.0", {
				url: {
					[tarballName("1.4.0", "amd64")]:
						`https://example.com/${tarballName("1.4.0", "amd64")}`,
				},
			}),
			rel("1.3.5-local.20270112100411.gabc1234"),
			good,
		]);
		const result = await feed().check();
		expect(result.latestSeen?.version).toBe("1.1.0");
		expect(result.candidate?.version).toBe("1.1.0");
	});

	test("a pre-release is offered on beta and nightly and not on release", async () => {
		serve([rel("1.1.0"), rel("1.2.0-beta.1")]);
		channel = "release";
		expect((await feed().check()).candidate?.version).toBe("1.1.0");
		channel = "beta";
		expect((await feed().check()).candidate?.version).toBe("1.2.0-beta.1");
	});

	test("nightly takes a nightly build; a nightly-only key may sign it", async () => {
		channel = "nightly";
		keys = [asReleaseKey(nightlyOnly, "nightly")];
		const entry: Entry = {
			tag: `v${NIGHTLY}`,
			build: build({ version: NIGHTLY }, "nightlyOnly"),
		};
		serve([entry]);
		const result = await feed().check();
		expect(result.candidate).toMatchObject({
			version: NIGHTLY,
			channel: "nightly",
			keyId: nightlyOnly.keyId,
		});
	});

	test("a nightly-only key that signed a beta build is refused", async () => {
		channel = "beta";
		keys = [asReleaseKey(nightlyOnly, "nightly")];
		serve([
			{
				tag: "v1.2.0-beta.1",
				build: build({ version: "1.2.0-beta.1" }, "nightlyOnly"),
			},
		]);
		const result = await feed().check();
		expect(result.candidate).toBeUndefined();
		expect(result.blocked).toBe("signature-invalid");
	});

	test("the manifest must be the one of the tag: a signed build of another version under this tag is refused", async () => {
		serve([rel("1.2.0")]);
		const older = build({ version: "1.1.0" });
		files.set(
			`${DOWNLOADS}/v1.2.0/${manifestName("1.2.0", "amd64")}`,
			() => new Response(older.manifest),
		);
		files.set(
			`${DOWNLOADS}/v1.2.0/${signatureName("1.2.0", "amd64")}`,
			() => new Response(older.signature),
		);
		const result = await feed().check();
		expect(result.candidate).toBeUndefined();
		expect(result.blocked).toBe("signature-invalid");
	});

	test("a key this host does not know, and a manifest changed after signing", async () => {
		serve([rel("1.2.0")]);
		keys = [asReleaseKey(other)];
		let result = await feed().check();
		expect(result).toMatchObject({ blocked: "unknown-key" });
		expect(result.candidate).toBeUndefined();

		keys = [asReleaseKey(key)];
		const b = build({ version: "1.2.0" });
		files.set(
			`${DOWNLOADS}/v1.2.0/${manifestName("1.2.0", "amd64")}`,
			() =>
				new Response(
					b.manifest.replace('"security": false', '"security": true'),
				),
		);
		result = await feed().check();
		expect(result.blocked).toBe("signature-invalid");
		expect(result.candidate).toBeUndefined();
	});

	test("a host with no key at all says so and downloads nothing", async () => {
		keys = [];
		serve([rel("1.2.0")]);
		const result = await feed().check();
		expect(result).toMatchObject({ ok: true, blocked: "no-key" });
		expect(calls.map((c) => c.url)).toEqual([LIST]);
	});

	test("minFrom: the older build that passes is offered with 'two-steps'; with none, 'min-from'", async () => {
		serve([rel("1.3.0", {}, { minFrom: "1.2.0" }), rel("1.1.0")]);
		let result = await feed().check();
		expect(result.candidate?.version).toBe("1.1.0");
		expect(result.blocked).toBe("two-steps");

		serve([rel("1.3.0", {}, { minFrom: "1.2.0" })]);
		result = await feed().check();
		expect(result.candidate).toBeUndefined();
		expect(result.blocked).toBe("min-from");
	});

	test("minFrom 0.0.0 means no floor", async () => {
		serve([rel("1.1.0", {}, { minFrom: "0.0.0" })]);
		expect((await feed().check()).candidate?.version).toBe("1.1.0");
	});

	test("fewer migrations than the running release are never offered", async () => {
		serve([rel("1.1.0", {}, { migrations: 12 })]);
		const result = await feed().check();
		expect(result.candidate).toBeUndefined();
		expect(result.blocked).toBe("migrations");
	});

	test("a build below the highest ever installed is not offered", async () => {
		highest = "1.5.0";
		serve([rel("1.2.0")]);
		const result = await feed().check();
		expect(result.candidate).toBeUndefined();
	});

	test("the chosen channel's newest is older than what runs: 'behind', nothing offered", async () => {
		running = { version: "1.5.0-beta.2", migrations: 30 };
		channel = "release";
		serve([rel("1.4.0")]);
		const result = await feed().check();
		expect(result.candidate).toBeUndefined();
		expect(result.behind).toEqual({ channel: "release", newest: "1.4.0" });
	});

	test("at most the newest five are looked at", async () => {
		serve(
			["1.9.0", "1.8.0", "1.7.0", "1.6.0", "1.5.0", "1.4.0"].map((v) =>
				rel(v, {}, { minFrom: "1.8.0" }),
			),
		);
		const result = await feed().check();
		expect(result.candidate).toBeUndefined();
		expect(calls.filter((c) => c.url.endsWith(".manifest.json")).length).toBe(
			5,
		);
	});
});

describe("what goes over the wire", () => {
	test("https to the GitHub hosts only, with the fixed agent and no credentials or host data", async () => {
		serve([rel("1.2.0")]);
		await feed().check();
		for (const call of calls) {
			const url = new URL(call.url);
			expect(url.protocol).toBe("https:");
			expect(["api.github.com", "github.com"]).toContain(url.hostname);
			expect(call.headers["user-agent"]).toBe("neod-update-check");
			expect(Object.keys(call.headers).map((h) => h.toLowerCase())).not.toEqual(
				expect.arrayContaining(["authorization"]),
			);
			expect(Object.keys(call.headers).map((h) => h.toLowerCase())).not.toEqual(
				expect.arrayContaining(["cookie"]),
			);
		}
	});

	test("a redirect to GitHub's download hosts is followed; one to another host, to http, or beyond three hops is not", async () => {
		const b = build({ version: "1.2.0" });
		const manifestUrl = `${DOWNLOADS}/v1.2.0/${manifestName("1.2.0", "amd64")}`;
		serve([rel("1.2.0")]);
		files.set(
			manifestUrl,
			() =>
				new Response(null, {
					status: 302,
					headers: {
						location: "https://release-assets.githubusercontent.com/x/manifest",
					},
				}),
		);
		files.set(
			"https://release-assets.githubusercontent.com/x/manifest",
			() => new Response(b.manifest),
		);
		expect((await feed().check()).candidate?.version).toBe("1.2.0");

		for (const location of [
			"https://evil.example.com/manifest",
			"http://objects.githubusercontent.com/manifest",
			"https://objects.githubusercontent.com:8443/manifest",
			"https://user:pw@objects.githubusercontent.com/manifest",
		]) {
			files.set(
				manifestUrl,
				() => new Response(null, { status: 302, headers: { location } }),
			);
			const result = await feed().check();
			expect(result.ok).toBe(false);
			expect(result.candidate).toBeUndefined();
		}
		expect(calls.some((c) => c.url.includes("evil.example.com"))).toBe(false);
		expect(calls.some((c) => c.url.startsWith("http://"))).toBe(false);

		let hops = 0;
		files.set(manifestUrl, () => {
			hops += 1;
			return new Response(null, {
				status: 302,
				headers: { location: `${manifestUrl}?hop=${hops}` },
			});
		});
		files.set(`${manifestUrl}?hop=1`, files.get(manifestUrl) as Handler);
		files.set(`${manifestUrl}?hop=2`, files.get(manifestUrl) as Handler);
		files.set(`${manifestUrl}?hop=3`, files.get(manifestUrl) as Handler);
		files.set(`${manifestUrl}?hop=4`, files.get(manifestUrl) as Handler);
		const result = await feed().check();
		expect(result.ok).toBe(false);
		expect(hops).toBeLessThanOrEqual(4);
	});

	test("every answer has a size cap: the list, the manifest and the signature", async () => {
		const entries = [rel("1.2.0")];
		const b = entries[0]?.build as SignedBuild;
		const manifestUrl = `${DOWNLOADS}/v1.2.0/${manifestName("1.2.0", "amd64")}`;
		const signatureUrl = `${DOWNLOADS}/v1.2.0/${signatureName("1.2.0", "amd64")}`;

		serve(entries);
		listHandler = () =>
			new Response("[".padEnd(1_048_577, " "), { status: 200 });
		expect((await feed().check()).ok).toBe(false);

		serve(entries);
		files.set(manifestUrl, () => new Response(b.manifest + " ".repeat(65_536)));
		expect((await feed().check()).ok).toBe(false);

		serve(entries);
		files.set(
			signatureUrl,
			() => new Response(b.signature + " ".repeat(16_384)),
		);
		expect((await feed().check()).ok).toBe(false);

		// a declared length beyond the cap is refused without reading
		serve(entries);
		files.set(
			manifestUrl,
			() =>
				new Response(b.manifest, {
					headers: { "content-length": "999999" },
				}),
		);
		expect((await feed().check()).ok).toBe(false);
	});

	test("304: the last answer is kept, with no download of the manifest again", async () => {
		serve([rel("1.2.0")]);
		const f = feed();
		const first = await f.check();
		expect(first.candidate?.version).toBe("1.2.0");
		const before = calls.length;
		listHandler = (_url, init) => {
			expect((init.headers as Record<string, string>)["if-none-match"]).toBe(
				'W/"one"',
			);
			return new Response(null, { status: 304 });
		};
		now += 12 * 3_600_000;
		const second = await f.check();
		expect(second).toMatchObject({ ok: true, checkedAt: now });
		expect(second.candidate?.version).toBe("1.2.0");
		expect(calls.length - before).toBe(1);
	});

	test("a changed channel does not reuse the answer of another one", async () => {
		serve([rel("1.1.0"), rel("1.2.0-beta.1")]);
		const f = feed();
		channel = "release";
		await f.check();
		channel = "beta";
		listHandler = (_url, init) => {
			expect((init.headers as Record<string, string>)["if-none-match"]).toBe(
				undefined,
			);
			return new Response(listBody([rel("1.1.0"), rel("1.2.0-beta.1")]), {
				status: 200,
			});
		};
		expect((await f.check()).candidate?.version).toBe("1.2.0-beta.1");
	});

	test("a rate limit: one failed look, then no request until GitHub's time has passed", async () => {
		serve([rel("1.2.0")]);
		const f = feed();
		const reset = Math.floor((T0 + 30 * 60_000) / 1000);
		listHandler = () =>
			new Response("{}", {
				status: 403,
				headers: {
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset": String(reset),
				},
			});
		expect((await f.check()).ok).toBe(false);
		const before = calls.length;
		now += 10 * 60_000;
		expect((await f.check()).ok).toBe(false);
		expect(calls.length).toBe(before);
		now += 25 * 60_000;
		serve([rel("1.2.0")]);
		expect((await f.check()).candidate?.version).toBe("1.2.0");
	});

	test("an unreachable GitHub is a failed look, not a throw, and the last good answer is kept", async () => {
		serve([rel("1.2.0")]);
		const f = feed();
		await f.check();
		listHandler = () => {
			throw new TypeError("fetch failed");
		};
		now += 3_600_000;
		const result = await f.check();
		expect(result.ok).toBe(false);
		expect(result.error).toBeTruthy();
		expect(result.candidate?.version).toBe("1.2.0");
	});

	test("a failed look after a switch of channel does not carry the candidate of the old channel", async () => {
		const entry: Entry = {
			tag: `v${NIGHTLY}`,
			build: build({ version: NIGHTLY }, "nightlyOnly"),
		};
		keys = [asReleaseKey(nightlyOnly, "nightly")];
		channel = "nightly";
		serve([entry]);
		const f = feed();
		expect((await f.check()).candidate?.version).toBe(NIGHTLY);
		channel = "release";
		listHandler = () => {
			throw new TypeError("fetch failed");
		};
		now += 3_600_000;
		const failed = await f.check();
		expect(failed).toMatchObject({ ok: false, channel: "release" });
		expect(failed.candidate).toBeUndefined();
		expect(failed.latestSeen).toBeUndefined();
		expect(failed.blocked).toBeUndefined();
		expect(failed.behind).toBeUndefined();
	});

	test("a rate-limit backoff after a switch of channel does not carry the candidate either", async () => {
		const entry: Entry = {
			tag: `v${NIGHTLY}`,
			build: build({ version: NIGHTLY }, "nightlyOnly"),
		};
		keys = [asReleaseKey(nightlyOnly, "nightly")];
		channel = "nightly";
		serve([entry]);
		const f = feed();
		expect((await f.check()).candidate?.version).toBe(NIGHTLY);
		const reset = Math.floor((T0 + 30 * 60_000) / 1000);
		listHandler = () =>
			new Response("{}", {
				status: 403,
				headers: {
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset": String(reset),
				},
			});
		// The limit is hit on the next look, still on nightly: the candidate stays with the failed look of the same channel...
		now += 3_600_000;
		const limited = await f.check();
		expect(limited).toMatchObject({ ok: false, channel: "nightly" });
		expect(limited.candidate?.version).toBe(NIGHTLY);
		// ...and after a switch, the backoff still holds but the old channel's candidate is gone.
		channel = "release";
		const held = await f.check();
		expect(held).toMatchObject({ ok: false, channel: "release" });
		expect(held.candidate).toBeUndefined();
		expect(held.latestSeen).toBeUndefined();
	});

	test("a failed look in the same channel keeps the last good candidate", async () => {
		serve([rel("1.2.0")]);
		const f = feed();
		await f.check();
		listHandler = () => {
			throw new TypeError("fetch failed");
		};
		now += 3_600_000;
		const failed = await f.check();
		expect(failed).toMatchObject({ ok: false, channel: "release" });
		expect(failed.candidate?.version).toBe("1.2.0");
	});
});

describe("download", () => {
	test("writes the file, counts the bytes and returns the SHA-256", async () => {
		const entry = rel("1.2.0");
		serve([entry]);
		const f = feed();
		await f.check();
		const into = join(tmp, "pending.tar.gz");
		const seen: number[] = [];
		const got = await f.download(
			{ version: "1.2.0", size: entry.build.tarball.length },
			into,
			(n) => seen.push(n),
		);
		expect(got).toEqual({
			bytes: entry.build.tarball.length,
			sha256: entry.build.sha256,
		});
		expect(readFileSync(into).equals(entry.build.tarball)).toBe(true);
		expect(seen.at(-1)).toBe(entry.build.tarball.length);
	});

	test("an I/O error on the file fails the download instead of crashing the process", async () => {
		const entry = rel("1.2.0");
		serve([entry]);
		const f = feed();
		await f.check();
		const uncaught: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onUncaught);
		// only the pause between the attempts is faked: the stream needs the real event loop
		vi.useFakeTimers({ toFake: ["setTimeout"] });
		try {
			// the folder is not there: the stream's open fails (a full disk fails the same way, on a write)
			const attempt = f.download(
				{ version: "1.2.0", size: entry.build.tarball.length },
				join(tmp, "no-such-folder", "pending.tar.gz"),
				() => undefined,
			);
			let finished = false;
			const settled = expect(attempt)
				.rejects.toThrow(/could not be written/)
				.finally(() => {
					finished = true;
				});
			// the file work takes real turns of the loop, so the pause between the attempts is moved on until the download is over
			while (!finished) {
				await vi.advanceTimersByTimeAsync(2000);
				await new Promise<void>((r) => setImmediate(r));
			}
			await settled;
		} finally {
			process.off("uncaughtException", onUncaught);
		}
		expect(uncaught).toEqual([]);
	});

	test("more bytes than the manifest says end the download", async () => {
		const entry = rel("1.2.0");
		serve([entry]);
		const f = feed();
		await f.check();
		await expect(
			f.download(
				{ version: "1.2.0", size: entry.build.tarball.length - 10 },
				join(tmp, "a"),
				() => undefined,
			),
		).rejects.toThrow(/larger/);
	});

	test("a tarball that redirects to another host is refused", async () => {
		const entry = rel("1.2.0");
		serve([entry]);
		const f = feed();
		await f.check();
		files.set(
			`${DOWNLOADS}/v1.2.0/${tarballName("1.2.0", "amd64")}`,
			() =>
				new Response(null, {
					status: 302,
					headers: { location: "https://evil.example.com/x.tar.gz" },
				}),
		);
		vi.useFakeTimers();
		const attempt = f.download(
			{ version: "1.2.0", size: entry.build.tarball.length },
			join(tmp, "b"),
			() => undefined,
		);
		const settled = expect(attempt).rejects.toThrow();
		await vi.runAllTimersAsync();
		await settled;
		expect(calls.some((c) => c.url.includes("evil.example.com"))).toBe(false);
	});
});
