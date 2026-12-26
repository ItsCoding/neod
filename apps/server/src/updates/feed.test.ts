import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	manifestName,
	NEO_RELEASE,
	NeoUpdateCheck,
	PROJECT,
	signatureName,
	tarballName,
} from "@neo/shared";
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

	test("at most the newest five are looked at for an offer", async () => {
		serve([
			...["1.9.0", "1.8.0", "1.7.0", "1.6.0", "1.5.0"].map((v) =>
				rel(v, {}, { minFrom: "1.8.0" }),
			),
			// could be offered, but is the sixth
			rel("1.4.0"),
		]);
		const result = await feed().check();
		expect(result.candidate).toBeUndefined();
		expect(result.blocked).toBe("min-from");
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

describe("the releases an update skips", () => {
	/** A release with its own note; `signer` as in `build`. */
	const noted = (
		version: string,
		notes = `notes of ${version}`,
		signer: "key" | "other" | "nightlyOnly" = "key",
	): Entry => ({
		tag: `v${version}`,
		build: build({ version, notes }, signer),
	});
	/** A release of the list whose files are never asked for (nothing has to be signed for it). */
	const unsigned = (version: string): Entry => ({
		tag: `v${version}`,
		build: {
			version,
			manifest: "",
			signature: "",
			tarball: Buffer.alloc(0),
		} as SignedBuild,
	});
	const skippedOf = async (f = feed()) => (await f.check()).candidate?.skipped;
	// a tag listed twice counts once
	test("count a tag that is listed twice once", async () => {
		serve([noted("1.3.0"), noted("1.2.0"), noted("1.2.0")]);
		expect((await skippedOf())?.releases).toHaveLength(1);
	});
	const manifestUrl = (version: string) =>
		`${DOWNLOADS}/v${version}/${manifestName(version, "amd64")}`;

	test("are those between the running version and the offered one, newest first, with day and notes", async () => {
		serve([
			noted("1.1.0"),
			noted("1.3.0"),
			rel("1.2.0", {}, { notes: "second", published: "2027-01-05T08:00:00Z" }),
			noted("1.0.0"),
			noted("0.9.0"),
		]);
		const result = await feed().check();
		expect(result.candidate?.version).toBe("1.3.0");
		expect(result.candidate?.notes).toBe("notes of 1.3.0");
		expect(result.candidate?.skipped).toEqual({
			releases: [
				{
					version: "1.2.0",
					channel: "release",
					published: "2027-01-05T08:00:00Z",
					security: false,
					state: "checked",
					notes: "second",
				},
				{
					version: "1.1.0",
					channel: "release",
					published: "2027-01-12T10:04:11Z",
					security: false,
					state: "checked",
					notes: "notes of 1.1.0",
				},
			],
			more: 0,
			moreNightly: 0,
			older: false,
		});
		expect(NeoUpdateCheck.parse(result)).toEqual(result);
	});

	test("are absent when nothing was skipped", async () => {
		serve([noted("1.1.0"), noted("1.0.0")]);
		const result = await feed().check();
		expect(result.candidate?.version).toBe("1.1.0");
		expect(result.candidate).not.toHaveProperty("skipped");
	});

	test("go by the version rules, not the order or the day of the list", async () => {
		serve([noted("1.9.0"), noted("1.10.0"), noted("1.2.0")]);
		const skipped = await skippedOf();
		expect(skipped?.releases.map((r) => r.version)).toEqual(["1.9.0", "1.2.0"]);
	});

	test("are only those of the channel the host follows", async () => {
		const entries = [noted("1.2.0"), noted("1.2.0-beta.1"), noted("1.1.0")];
		serve(entries);
		expect((await skippedOf())?.releases.map((r) => r.version)).toEqual([
			"1.1.0",
		]);
		channel = "beta";
		expect((await skippedOf())?.releases.map((r) => r.version)).toEqual([
			"1.2.0-beta.1",
			"1.1.0",
		]);
	});

	test("show no notes that cannot be proven, and never hide the update", async () => {
		const otherVersion = build({ version: "1.6.1", notes: "another" });
		serve(
			[
				noted("2.0.0"),
				noted("1.9.0", "signed with a key the host does not know", "other"),
				noted("1.8.0", "a nightly key on a release", "nightlyOnly"),
				noted("1.7.0"),
				noted("1.6.0"),
				noted("1.5.0"),
				noted("1.4.0"),
				{ ...noted("1.3.0"), omit: [signatureName("1.3.0", "amd64")] },
				noted("1.2.0"),
				noted("1.1.0"),
			],
			{
				// not there
				[manifestUrl("1.7.0")]: () => new Response("gone", { status: 404 }),
				// the manifest of another version, with its signature
				[manifestUrl("1.6.0")]: () => new Response(otherVersion.manifest),
				[`${DOWNLOADS}/v1.6.0/${signatureName("1.6.0", "amd64")}`]: () =>
					new Response(otherVersion.signature),
				// larger than a manifest may be
				[manifestUrl("1.5.0")]: () => new Response("x".repeat(70_000)),
				// the network fails
				[manifestUrl("1.4.0")]: () => {
					throw new Error("boom");
				},
				// changed after it was signed
				[manifestUrl("1.2.0")]: () =>
					new Response(
						noted("1.2.0").build.manifest.replace("notes of", "NOTES OF"),
					),
			},
		);
		keys = [asReleaseKey(key), asReleaseKey(nightlyOnly, "nightly")];
		const result = await feed().check();
		expect(result).toMatchObject({ ok: true });
		expect(result.candidate?.version).toBe("2.0.0");
		expect(
			result.candidate?.skipped?.releases.map((r) => [
				r.version,
				r.state,
				r.notes,
			]),
		).toEqual([
			["1.9.0", "unchecked", ""],
			["1.8.0", "unchecked", ""],
			["1.7.0", "unchecked", ""],
			["1.6.0", "unchecked", ""],
			["1.5.0", "unchecked", ""],
			["1.4.0", "unchecked", ""],
			["1.3.0", "unchecked", ""],
			["1.2.0", "unchecked", ""],
			["1.1.0", "checked", "notes of 1.1.0"],
		]);
		// one that was not checked has no day: only a signed one is shown
		expect(result.candidate?.skipped?.releases[0]).not.toHaveProperty(
			"published",
		);
	});

	test("do not hold the check up when GitHub does not answer for one", async () => {
		vi.useFakeTimers();
		serve([noted("1.3.0"), noted("1.2.0"), noted("1.1.0")], {
			[manifestUrl("1.2.0")]: () => new Promise<Response>(() => undefined),
		});
		const attempt = feed().check();
		await vi.advanceTimersByTimeAsync(25_000);
		const result = await attempt;
		expect(result.candidate?.version).toBe("1.3.0");
		expect(result.candidate?.skipped?.releases.map((r) => r.state)).toEqual([
			"unchecked",
			"checked",
		]);
	});

	test("are looked at again in full when one could not be loaded", async () => {
		serve([noted("1.3.0"), noted("1.2.0")], {
			[manifestUrl("1.2.0")]: () => new Response("busy", { status: 503 }),
		});
		const f = feed();
		await f.check();
		await f.check();
		const lists = calls.filter((c) => c.url === LIST);
		expect(lists[1]?.headers["if-none-match"]).toBeUndefined();
	});

	test("list every release and beta, but only the newest few nightly builds", async () => {
		channel = "nightly";
		const nightly = (n: number) =>
			`1.3.0-nightly.20270114100${n}.g1234567` as const;
		serve([
			...[6, 5, 4, 3, 2, 1].map((n) => noted(nightly(n))),
			noted("1.2.0"),
			noted("1.2.0-beta.1"),
		]);
		const skipped = await skippedOf();
		expect(skipped?.releases.map((r) => r.version)).toEqual([
			nightly(5),
			nightly(4),
			nightly(3),
			"1.2.0",
			"1.2.0-beta.1",
		]);
		expect(skipped?.moreNightly).toBe(2);
		expect(skipped?.more).toBe(0);
		expect(calls.some((c) => c.url === manifestUrl(nightly(1)))).toBe(false);
	});

	test("are at most 20; the rest is counted", async () => {
		serve([
			noted("1.30.0"),
			...Array.from({ length: 24 }, (_, i) => unsigned(`1.${24 - i}.0`)),
		]);
		const skipped = await skippedOf();
		expect(skipped?.releases).toHaveLength(20);
		expect(skipped?.releases[0]?.version).toBe("1.24.0");
		expect(skipped?.more).toBe(4);
		expect(calls.some((c) => c.url === manifestUrl("1.4.0"))).toBe(false);
	});

	test("cut a long note at a line and leave out what is over the size for all", async () => {
		const line = `- ${"ä".repeat(99)}\n`;
		const long = line.repeat(70);
		serve([
			noted("1.9.0"),
			...[8, 7, 6, 5, 4, 3, 2].map((n) => noted(`1.${n}.0`, long)),
			noted("1.1.0", "short"),
		]);
		const releases = (await skippedOf())?.releases ?? [];
		const size = (text: string) => Buffer.byteLength(text, "utf8");
		expect(releases[0]?.state).toBe("cut");
		expect(size(releases[0]?.notes ?? "")).toBeLessThanOrEqual(
			NEO_RELEASE.SKIPPED_NOTE_MAX_BYTES,
		);
		expect(releases[0]?.notes.endsWith("ä")).toBe(true);
		expect(long.startsWith(`${releases[0]?.notes}\n`)).toBe(true);
		expect(
			releases.reduce((sum, r) => sum + size(r.notes), 0),
		).toBeLessThanOrEqual(NEO_RELEASE.SKIPPED_NOTES_MAX_BYTES);
		expect(releases.at(-2)).toMatchObject({ state: "left-out", notes: "" });
		// a small one still fits
		expect(releases.at(-1)).toMatchObject({ state: "checked", notes: "short" });
	});

	test("say when GitHub's list does not reach back to the running version", async () => {
		running = { version: "0.1.0", migrations: 28 };
		serve([
			noted("1.30.0"),
			...Array.from({ length: 29 }, (_, i) => unsigned(`1.${29 - i}.0`)),
		]);
		expect((await skippedOf())?.older).toBe(true);
		serve([noted("1.30.0"), noted("1.29.0"), noted("0.1.0")]);
		expect((await skippedOf())?.older).toBe(false);
	});

	/** An answer that waits until `open()`. */
	function held(answer: () => Response) {
		let open: () => void = () => undefined;
		const gate = new Promise<void>((r) => {
			open = r;
		});
		return {
			open: () => open(),
			handler: async () => {
				await gate;
				return answer();
			},
		};
	}
	/** A body that begins and never ends. */
	const trickle = (cancelled: () => void = () => undefined) =>
		new Response(
			new ReadableStream({
				start: (c) => c.enqueue(new Uint8Array([123])),
				cancel: cancelled,
			}),
		);
	const manifestOf = (version: string) => () =>
		new Response(noted(version).build.manifest);
	/** A check, with what it hands out before it loads the notes. */
	function offerThenNotes(f = feed()) {
		let done: Promise<NeoUpdateCheck> | undefined;
		const offer = new Promise<NeoUpdateCheck>((resolve) => {
			done = f.check(resolve);
		});
		return { offer, done: done as Promise<NeoUpdateCheck> };
	}

	test("come after the offer, which is handed out first", async () => {
		const slow = held(manifestOf("1.2.0"));
		serve([noted("1.3.0"), noted("1.2.0")], {
			[manifestUrl("1.2.0")]: slow.handler,
		});
		const { offer, done } = offerThenNotes();
		const first = await offer;
		expect(first.candidate?.version).toBe("1.3.0");
		expect(first.candidate?.skipped?.releases).toEqual([
			{
				version: "1.2.0",
				channel: "release",
				security: false,
				state: "loading",
				notes: "",
			},
		]);
		expect(NeoUpdateCheck.parse(first)).toEqual(first);
		slow.open();
		expect((await done).candidate?.skipped?.releases[0]?.state).toBe("checked");
		// what was handed out is not changed afterwards
		expect(first.candidate?.skipped?.releases[0]?.state).toBe("loading");
	});

	test("say which of them fixes security problems", async () => {
		serve([
			noted("1.3.0"),
			rel("1.2.0", {}, { security: true }),
			noted("1.1.0"),
		]);
		expect((await skippedOf())?.releases.map((r) => r.security)).toEqual([
			true,
			false,
		]);
	});

	test("are asked for with the same files whatever version runs", async () => {
		const entries = [
			noted("1.3.0"),
			noted("1.2.0"),
			noted("1.1.0"),
			noted("1.0.0"),
			noted("0.9.0"),
		];
		const asked: string[][] = [];
		for (const version of ["0.5.0", "1.0.0", "1.2.0", "1.3.0", "2.0.0"]) {
			serve(entries);
			calls = [];
			running = { version, migrations: 28 };
			await feed().check();
			const files = calls.map((c) => c.url).filter((url) => url !== LIST);
			expect(new Set(files).size).toBe(files.length);
			asked.push(files.sort());
		}
		expect(asked[0]).toContain(manifestUrl("0.9.0"));
		for (const other of asked) expect(other).toEqual(asked[0]);
	});

	test("are asked for at the same pace whether or not the newest build runs", async () => {
		vi.useFakeTimers();
		for (const version of ["1.0.0", "1.4.0"]) {
			// one that does not answer holds up none of the others
			serve([noted("1.4.0"), noted("1.3.0"), noted("1.2.0"), noted("1.1.0")], {
				[manifestUrl("1.3.0")]: () => new Promise<Response>(() => undefined),
			});
			calls = [];
			running = { version, migrations: 28 };
			const done = feed().check();
			await vi.advanceTimersByTimeAsync(100);
			expect(calls.map((c) => c.url)).toContain(manifestUrl("1.1.0"));
			await vi.advanceTimersByTimeAsync(25_000);
			await done;
		}
	});

	test("leave no half tag at the end of a cut line", async () => {
		const long = `${"a".repeat(NEO_RELEASE.SKIPPED_NOTE_MAX_BYTES - 6)} <span title="x">b</span>`;
		serve([noted("1.3.0"), noted("1.2.0", long)]);
		const row = (await skippedOf())?.releases[0];
		expect(row?.state).toBe("cut");
		expect(row?.notes.endsWith("a")).toBe(true);
	});

	test("end the loads that are too late", async () => {
		vi.useFakeTimers();
		let signal: AbortSignal | null | undefined;
		serve([noted("1.3.0"), noted("1.2.0")], {
			[manifestUrl("1.2.0")]: (_url, init) => {
				signal = init.signal;
				return new Promise<Response>(() => undefined);
			},
		});
		const attempt = feed().check();
		await vi.advanceTimersByTimeAsync(25_000);
		await attempt;
		expect(signal?.aborted).toBe(true);
	});

	test("give a body that stops coming a time limit", async () => {
		vi.useFakeTimers();
		let cancelled = 0;
		const stuck = () =>
			trickle(() => {
				cancelled += 1;
			});
		serve([noted("1.3.0"), noted("1.2.0")], {
			[manifestUrl("1.2.0")]: stuck,
		});
		const notes = feed().check();
		await vi.advanceTimersByTimeAsync(25_000);
		expect((await notes).candidate?.skipped?.releases[0]?.state).toBe(
			"unchecked",
		);
		serve([noted("1.3.0")], { [manifestUrl("1.3.0")]: stuck });
		const offer = feed().check();
		await vi.advanceTimersByTimeAsync(25_000);
		expect(await offer).toMatchObject({ ok: false });
		listHandler = stuck;
		const list = feed().check();
		await vi.advanceTimersByTimeAsync(25_000);
		expect(await list).toMatchObject({ ok: false });
		expect(cancelled).toBe(3);
	});

	test("leave no answer open when one of the two files is not there", async () => {
		let cancelled = 0;
		serve([noted("1.3.0"), noted("1.2.0")], {
			[manifestUrl("1.2.0")]: () =>
				trickle(() => {
					cancelled += 1;
				}),
			[`${DOWNLOADS}/v1.2.0/${signatureName("1.2.0", "amd64")}`]: () =>
				new Response("gone", { status: 404 }),
		});
		await feed().check();
		expect(cancelled).toBe(1);
	});

	test("stay when GitHub says the list did not change", async () => {
		serve([noted("1.3.0"), noted("1.2.0")]);
		const f = feed();
		const first = await f.check();
		listHandler = () => new Response(null, { status: 304 });
		const again = await f.check();
		expect(calls.filter((c) => c.url === LIST)[1]?.headers).toMatchObject({
			"if-none-match": 'W/"one"',
		});
		expect(again.candidate?.skipped).toEqual(first.candidate?.skipped);
		expect(again.candidate?.skipped?.releases[0]?.state).toBe("checked");
	});

	test("of an earlier check are given up when the next one is asked for", async () => {
		serve([noted("1.3.0"), noted("1.2.0")], {
			[manifestUrl("1.2.0")]: () => new Promise<Response>(() => undefined),
		});
		const f = feed();
		const earlier = offerThenNotes(f);
		await earlier.offer;
		files.set(manifestUrl("1.2.0"), manifestOf("1.2.0"));
		// no timer has to run out for the earlier one to end
		const next = f.check();
		expect((await earlier.done).candidate?.skipped?.releases[0]?.state).toBe(
			"unchecked",
		);
		expect((await next).candidate?.skipped?.releases[0]?.state).toBe("checked");
	});
});

describe("one look at a time, and what is kept of it", () => {
	/** The list as GitHub serves it: 304 for the tag it has now. */
	function serveTagged(entries: Entry[], tag: string, extra = {}) {
		serve(entries, extra);
		listHandler = (_url, init) =>
			(init.headers as Record<string, string>)["if-none-match"] === tag
				? new Response(null, { status: 304 })
				: new Response(listBody(entries), {
						status: 200,
						headers: { etag: tag },
					});
	}
	const manifestUrl = (version: string) =>
		`${DOWNLOADS}/v${version}/${manifestName(version, "amd64")}`;
	const lists = () => calls.filter((c) => c.url === LIST);

	test("a check that could not even say what was known does not stop the next one", async () => {
		serve([rel("1.2.0")]);
		let broken = true;
		const f = feed({
			channel: () => {
				if (broken) throw new Error("the database is busy");
				return "release";
			},
		});
		await f.check().catch(() => undefined);
		broken = false;
		expect(await f.check()).toMatchObject({ ok: true });
	});

	test("a second check waits for the first before it reads the list", async () => {
		let open: () => void = () => undefined;
		const gate = new Promise<void>((r) => {
			open = r;
		});
		const entry = rel("1.2.0");
		serve([entry], {
			[manifestUrl("1.2.0")]: async () => {
				await gate;
				return new Response(entry.build.manifest);
			},
		});
		const f = feed();
		const first = f.check();
		const second = f.check();
		await vi.waitFor(() => expect(calls.length).toBeGreaterThan(1));
		expect(lists()).toHaveLength(1);
		open();
		await first;
		await second;
		expect(lists()).toHaveLength(2);
	});

	test("a check of a channel that was left keeps nothing", async () => {
		let open: () => void = () => undefined;
		const gate = new Promise<void>((r) => {
			open = r;
		});
		const entry = rel("1.2.0");
		serveTagged([entry], 'W/"one"', {
			[manifestUrl("1.2.0")]: async () => {
				await gate;
				return new Response(entry.build.manifest);
			},
		});
		const f = feed();
		const first = f.check();
		await vi.waitFor(() => expect(calls.length).toBeGreaterThan(1));
		channel = "beta";
		open();
		await first;
		channel = "release";
		await f.check();
		expect(lists()[1]?.headers["if-none-match"]).toBeUndefined();
	});

	test("a list whose newest build could not be loaded is read again in full", async () => {
		serveTagged([rel("1.1.0")], 'W/"one"');
		const f = feed();
		expect((await f.check()).candidate?.version).toBe("1.1.0");
		serveTagged([rel("1.2.0"), rel("1.1.0")], 'W/"two"', {
			[manifestUrl("1.2.0")]: () => {
				throw new Error("boom");
			},
		});
		expect(await f.check()).toMatchObject({
			ok: false,
			candidate: { version: "1.1.0" },
		});
		serveTagged([rel("1.2.0"), rel("1.1.0")], 'W/"two"');
		expect(await f.check()).toMatchObject({
			ok: true,
			candidate: { version: "1.2.0" },
		});
	});

	test("an older build offered because the newest one did not answer is not kept", async () => {
		serveTagged([rel("1.2.0"), rel("1.1.0")], 'W/"two"', {
			[manifestUrl("1.2.0")]: () => new Response("busy", { status: 503 }),
		});
		const f = feed();
		expect((await f.check()).candidate?.version).toBe("1.1.0");
		serveTagged([rel("1.2.0"), rel("1.1.0")], 'W/"two"');
		expect((await f.check()).candidate?.version).toBe("1.2.0");
	});
});
