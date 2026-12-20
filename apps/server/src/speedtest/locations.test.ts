import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { coloOf, LOCATIONS_TTL_MS } from "./locations.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const LIST = [
	{
		iata: "FRA",
		city: "Frankfurt-am-Main",
		lat: 50.026402,
		lon: 8.54313,
		cca2: "DE",
		region: "Europe",
	},
	{ iata: "ZRH", city: "Zurich", lat: 47.464699, lon: 8.54917, cca2: "CH" },
	{ iata: "BAD", city: "No coordinates" },
];

function setup(answer: () => Response | Promise<Response>) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	let now = 1_800_000_000_000;
	const fetchMock = vi.fn(
		async (_url: string | URL | Request, _init?: RequestInit) => answer(),
	);
	const deps = {
		db,
		clock: () => now,
		fetch: fetchMock as unknown as typeof fetch,
		baseUrl: "https://speed.example",
	};
	return {
		db,
		deps,
		fetchMock,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

describe("coloOf", () => {
	test("first call fetches with the Referer and returns the colo; only the four fields are kept", async () => {
		const { deps, fetchMock, db } = setup(() => json(LIST));
		expect(await coloOf("FRA", deps)).toEqual({
			iata: "FRA",
			city: "Frankfurt-am-Main",
			lat: 50.026402,
			lon: 8.54313,
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] ?? [];
		expect(String(url)).toBe("https://speed.example/locations");
		expect(new Headers(init?.headers).get("referer")).toBe(
			"https://speed.cloudflare.com/",
		);
		const stored = JSON.parse(
			db.$client
				.prepare("select value from setting where key = 'speedtest.locations'")
				.pluck()
				.get() as string,
		);
		expect(Object.keys(stored).sort()).toEqual(["fetchedAt", "list"]);
		expect(stored.list).toHaveLength(2);
		expect(Object.keys(stored.list[0]).sort()).toEqual([
			"city",
			"iata",
			"lat",
			"lon",
		]);
	});

	test("a cache under 7 days old is used without a fetch; the code is matched in any case", async () => {
		const { deps, fetchMock, advance } = setup(() => json(LIST));
		await coloOf("FRA", deps);
		advance(LOCATIONS_TTL_MS - 1000);
		expect((await coloOf("fra", deps))?.city).toBe("Frankfurt-am-Main");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test("after 7 days it fetches again", async () => {
		const { deps, fetchMock, advance } = setup(() => json(LIST));
		await coloOf("FRA", deps);
		advance(LOCATIONS_TTL_MS + 1);
		await coloOf("ZRH", deps);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(
			new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("referer"),
		).toBe("https://speed.cloudflare.com/");
	});

	test("a refused answer keeps the old list", async () => {
		let refuse = false;
		const { deps, advance } = setup(() =>
			refuse ? json({ error: "no" }, 403) : json(LIST),
		);
		await coloOf("FRA", deps);
		advance(LOCATIONS_TTL_MS + 1);
		refuse = true;
		expect((await coloOf("ZRH", deps))?.city).toBe("Zurich");
	});

	test("a refused answer with no cache gives null", async () => {
		const { deps } = setup(() => json({}, 403));
		expect(await coloOf("FRA", deps)).toBeNull();
	});

	test("malformed JSON or a wrong shape keeps the old list, or gives null", async () => {
		let body: () => Response = () => json(LIST);
		const { deps, advance } = setup(() => body());
		await coloOf("FRA", deps);
		advance(LOCATIONS_TTL_MS + 1);
		body = () => new Response("<html>nope", { status: 200 });
		expect((await coloOf("FRA", deps))?.iata).toBe("FRA");
		advance(LOCATIONS_TTL_MS + 1);
		body = () => json({ not: "a list" });
		expect((await coloOf("FRA", deps))?.iata).toBe("FRA");

		const fresh = setup(() => new Response("{{{", { status: 200 }));
		expect(await coloOf("FRA", fresh.deps)).toBeNull();
	});

	test("a failed refetch is not retried on every call within the same hour", async () => {
		const { deps, fetchMock } = setup(() => json({}, 403));
		await coloOf("FRA", deps);
		await coloOf("FRA", deps);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test("a network error counts as a refusal", async () => {
		const { deps } = setup(() => {
			throw new TypeError("fetch failed");
		});
		expect(await coloOf("FRA", deps)).toBeNull();
	});

	test("the list is fetched without following redirects", async () => {
		const { deps, fetchMock } = setup(() => json(LIST));
		await coloOf("FRA", deps);
		expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe("error");
	});

	test("a body over 1 MB is refused: by its declared length without reading it, or while it is read", async () => {
		const declared = setup(
			() =>
				new Response(JSON.stringify(LIST), {
					headers: { "content-length": "5000000" },
				}),
		);
		expect(await coloOf("FRA", declared.deps)).toBeNull();

		let pulled = 0;
		let cancelled = false;
		const streamed = setup(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							pulled += 1;
							controller.enqueue(new Uint8Array(400_000));
						},
						cancel() {
							cancelled = true;
						},
					}),
				),
		);
		expect(await coloOf("FRA", streamed.deps)).toBeNull();
		// 1 MB is three chunks of 400 kB: the stream was cut there, not read to its end
		expect(pulled).toBeLessThan(6);
		expect(cancelled).toBe(true);
	});

	test("an unknown code gives null", async () => {
		const { deps } = setup(() => json(LIST));
		expect(await coloOf("XXX", deps)).toBeNull();
		expect(await coloOf("", deps)).toBeNull();
	});
});
