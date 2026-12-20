import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	PERSIST_MAX_ENTRY_CHARS,
	PERSIST_THROTTLE_MS,
	persistQueries,
	sessionFingerprint,
} from "./persist";
import { meQueryKey } from "./session";

const STORAGE_PREFIX = "neo-query-cache:v1:";
const IDENTITY = "neo-query-cache:identity";

const newClient = () => new QueryClient();
const stop: (() => void)[] = [];
const start = (client: QueryClient) => {
	const handle = persistQueries(client);
	stop.push(handle.stop);
	return handle;
};
/** A persisted query, as a page would have fetched it. */
const fetched = (client: QueryClient, key: string[], data: unknown) =>
	client.fetchQuery({
		queryKey: key,
		queryFn: () => data,
		meta: { persist: true },
	});
const signIn = (client: QueryClient, token: string) =>
	client.setQueryData(meQueryKey, { csrfToken: token });

beforeEach(() => {
	sessionStorage.clear();
	vi.useFakeTimers();
});
afterEach(() => {
	for (const fn of stop.splice(0)) fn();
	vi.useRealTimers();
});

describe("query persistence", () => {
	it("puts the persisted queries back once auth.me has confirmed the same session", async () => {
		const first = newClient();
		start(first);
		signIn(first, "token-a");
		await fetched(first, ["features"], ["home", "docker"]);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);

		// A reload: a new client, the same tab.
		const second = newClient();
		start(second);
		// Nothing is shown to a page that has not yet said who it is.
		expect(second.getQueryData(["features"])).toBeUndefined();
		signIn(second, "token-a");
		expect(second.getQueryData(["features"])).toEqual(["home", "docker"]);
		expect(second.getQueryState(["features"])?.status).toBe("success");
	});

	it("keeps only queries that opt in with meta.persist, and only successful ones", async () => {
		const client = newClient();
		start(client);
		signIn(client, "token-a");
		await fetched(client, ["kept"], 1);
		await client.fetchQuery({ queryKey: ["not-kept"], queryFn: () => 2 });
		await client
			.fetchQuery({
				queryKey: ["failed"],
				queryFn: () => Promise.reject(new Error("no")),
				meta: { persist: true },
				retry: false,
			})
			.catch(() => {});
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);

		const again = newClient();
		start(again);
		signIn(again, "token-a");
		expect(again.getQueryData(["kept"])).toBe(1);
		expect(again.getQueryData(["not-kept"])).toBeUndefined();
		expect(again.getQueryData(["failed"])).toBeUndefined();
	});

	it("stores nothing under the session's token itself", async () => {
		const client = newClient();
		start(client);
		signIn(client, "secret-csrf-token");
		await fetched(client, ["features"], []);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
		const everything = JSON.stringify({ ...sessionStorage });
		expect(everything).not.toContain("secret-csrf-token");
		expect(sessionStorage.getItem(IDENTITY)).toBe(
			sessionFingerprint("secret-csrf-token"),
		);
	});

	it("throws the cache away when a different user signs in", async () => {
		const first = newClient();
		start(first);
		signIn(first, "token-a");
		await fetched(first, ["features"], ["home"]);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
		const before = sessionStorage.getItem(
			STORAGE_PREFIX + sessionFingerprint("token-a"),
		);
		expect(before).toContain("home");

		const second = newClient();
		start(second);
		expect(second.getQueryData(["features"])).toBeUndefined();
		// `auth.me` answers with another identity: the stored data belongs to someone else and is never shown.
		signIn(second, "token-b");
		expect(second.getQueryData(["features"])).toBeUndefined();
		expect(
			sessionStorage.getItem(STORAGE_PREFIX + sessionFingerprint("token-a")),
		).toBeNull();
		expect(sessionStorage.getItem(IDENTITY)).toBe(
			sessionFingerprint("token-b"),
		);
	});

	it("keeps the cache when the same user is still signed in", async () => {
		const first = newClient();
		start(first);
		signIn(first, "token-a");
		await fetched(first, ["features"], ["home"]);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);

		const second = newClient();
		start(second);
		signIn(second, "token-a");
		expect(second.getQueryData(["features"])).toEqual(["home"]);
	});

	it("drops the stored cache on logout", async () => {
		const client = newClient();
		start(client);
		signIn(client, "token-a");
		await fetched(client, ["features"], ["home"]);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
		expect(sessionStorage.length).toBeGreaterThan(0);

		client.setQueryData(meQueryKey, null);
		expect(sessionStorage.getItem(IDENTITY)).toBeNull();
		expect(
			sessionStorage.getItem(STORAGE_PREFIX + sessionFingerprint("token-a")),
		).toBeNull();
		// ... and later changes are not stored for nobody.
		await fetched(client, ["features"], ["home", "docker"]);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
		expect(sessionStorage.length).toBe(0);
	});

	it("a sign-in after a sign-out in the same page does not inherit the shell queries of the earlier session", async () => {
		const client = newClient();
		start(client);
		signIn(client, "token-a");
		await fetched(client, ["features"], ["home", "old"]);
		await fetched(client, ["access", "mine"], { network: "lan" });
		// One of them is on screen (it has an observer).
		const queryFn = vi.fn(() => ({ network: "tailscale" }));
		const observer = new QueryObserver(client, {
			queryKey: ["access", "mine"],
			queryFn,
			meta: { persist: true },
			staleTime: 300_000,
		});
		const unsubscribe = observer.subscribe(() => {});
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
		queryFn.mockClear();

		client.setQueryData(meQueryKey, null);
		signIn(client, "token-b");

		// The idle query is gone: the next mount fetches it, nothing of the old session shows or is stored.
		expect(client.getQueryData(["features"])).toBeUndefined();
		// The one on screen is fetched again at once.
		await vi.advanceTimersByTimeAsync(0);
		expect(queryFn).toHaveBeenCalledTimes(1);
		expect(client.getQueryData(["access", "mine"])).toEqual({
			network: "tailscale",
		});
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
		const stored = sessionStorage.getItem(
			STORAGE_PREFIX + sessionFingerprint("token-b"),
		);
		expect(stored).not.toContain("old");
		expect(stored).toContain("tailscale");
		unsubscribe();
	});

	it("an invalidated query is not stored until its read has landed", async () => {
		const first = newClient();
		start(first);
		signIn(first, "token-a");
		await fetched(first, ["features"], ["home"]);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
		// Nothing observes it, so it is marked stale and not read again.
		await first.invalidateQueries({ queryKey: ["features"] });
		expect(first.getQueryState(["features"])?.isInvalidated).toBe(true);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);

		const second = newClient();
		start(second);
		signIn(second, "token-a");
		expect(second.getQueryData(["features"])).toBeUndefined();

		// Its read lands: it is stored again.
		await fetched(first, ["features"], ["home", "docker"]);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
		const third = newClient();
		start(third);
		signIn(third, "token-a");
		expect(third.getQueryData(["features"])).toEqual(["home", "docker"]);
	});

	it("a reload in the same session keeps the restored cache and fetches it on its first mount", async () => {
		const first = newClient();
		start(first);
		signIn(first, "token-a");
		await fetched(first, ["features"], ["home"]);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);

		const second = newClient();
		const handle = start(second);
		signIn(second, "token-a");
		expect(second.getQueryData(["features"])).toEqual(["home"]);
		expect(
			handle.isUnrevalidated(
				second.getQueryCache().find({ queryKey: ["features"] }) as never,
			),
		).toBe(true);
	});

	it("skips an entry over the size cap and keeps the others", async () => {
		const client = newClient();
		start(client);
		signIn(client, "token-a");
		await fetched(client, ["small"], "ok");
		await fetched(client, ["big"], "x".repeat(PERSIST_MAX_ENTRY_CHARS + 1));
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);

		const again = newClient();
		start(again);
		signIn(again, "token-a");
		expect(again.getQueryData(["small"])).toBe("ok");
		expect(again.getQueryData(["big"])).toBeUndefined();
	});

	it("writes at most once a second", async () => {
		const set = vi.spyOn(Storage.prototype, "setItem");
		const client = newClient();
		start(client);
		signIn(client, "token-a");
		for (let i = 0; i < 20; i++) await fetched(client, ["count"], i);
		const during = set.mock.calls.filter(([key]) =>
			key.startsWith(STORAGE_PREFIX),
		).length;
		expect(during).toBe(0);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
		const after = set.mock.calls.filter(([key]) =>
			key.startsWith(STORAGE_PREFIX),
		).length;
		expect(after).toBe(1);
		set.mockRestore();
	});

	it("revalidates restored data once, where refetchOnMount is off", async () => {
		const first = newClient();
		start(first);
		signIn(first, "token-a");
		await fetched(first, ["features"], ["home"]);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);

		const second = newClient();
		const handle = start(second);
		signIn(second, "token-a");
		const query = second.getQueryCache().find({ queryKey: ["features"] });
		if (!query) throw new Error("not restored");
		expect(handle.isUnrevalidated(query)).toBe(true);
		vi.advanceTimersByTime(1000);
		await second.fetchQuery({
			queryKey: ["features"],
			queryFn: () => ["home", "docker"],
			staleTime: 0,
			meta: { persist: true },
		});
		expect(handle.isUnrevalidated(query)).toBe(false);
	});

	it("does not throw when the storage is full or blocked", async () => {
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("QuotaExceededError");
		});
		const client = newClient();
		start(client);
		signIn(client, "token-a");
		await fetched(client, ["features"], ["home"]);
		expect(() => vi.advanceTimersByTime(PERSIST_THROTTLE_MS)).not.toThrow();
		vi.restoreAllMocks();
	});
});

describe("a reload whose session is gone", () => {
	it("shows nothing from the cache and drops it when auth.me answers null", async () => {
		const first = newClient();
		start(first);
		signIn(first, "token-a");
		await fetched(first, ["features"], ["home"]);
		vi.advanceTimersByTime(PERSIST_THROTTLE_MS);

		const second = newClient();
		start(second);
		second.setQueryData(meQueryKey, null);
		expect(second.getQueryData(["features"])).toBeUndefined();
		expect(sessionStorage.getItem(IDENTITY)).toBeNull();
		expect(
			sessionStorage.getItem(STORAGE_PREFIX + sessionFingerprint("token-a")),
		).toBeNull();
	});
});
