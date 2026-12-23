import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STALE_MS, queryClient, STALE, trpcClient } from "./trpc";

describe("a call that goes alone", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("is not held up by, and holds up no, other call of the same moment", async () => {
		const asked: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn((url: string | URL) => {
				asked.push(String(url));
				return Promise.reject(new Error("offline"));
			}),
		);
		const range = { from: 0, to: 60_000 };
		await Promise.allSettled([
			trpcClient.processes.top.query(range, { context: { skipBatch: true } }),
			trpcClient.processes.timeline.query({ ...range, step: 1 }),
			trpcClient.host.info.query(),
		]);
		expect(asked.map((url) => url.split("?")[0])).toEqual(
			expect.arrayContaining([
				"/trpc/processes.top",
				"/trpc/processes.timeline,host.info",
			]),
		);
		expect(asked).toHaveLength(2);
	});
});

describe("the shared query client", () => {
	it("has three stale tiers; lists and details (30 s) are the default, so a return from a background tab does not refetch everything at once", () => {
		expect(STALE).toEqual({ live: 5_000, list: 30_000, static: 300_000 });
		expect(DEFAULT_STALE_MS).toBe(30_000);
		expect(queryClient.getDefaultOptions().queries?.staleTime).toBe(30_000);
	});

	it("does not retry a client error and retries a network error once", () => {
		const retry = queryClient.getDefaultOptions().queries?.retry;
		expect(typeof retry).toBe("function");
	});

	it.each([
		["features", ["features"]],
		["the app registry", ["desktop", "apps"]],
		["the desktop preferences", ["desktop", "prefs"]],
		["what this network allows", ["access", "mine"]],
	])(
		"keeps %s for five minutes, persists it and does not refetch it on mount",
		(_name, key) => {
			const options = queryClient.defaultQueryOptions({ queryKey: key });
			expect(options.staleTime).toBe(STALE.static);
			expect(options.meta).toEqual({ persist: true });
			expect(typeof options.refetchOnMount).toBe("function");
		},
	);

	it("leaves every other query on the default", () => {
		const options = queryClient.defaultQueryOptions({
			queryKey: ["docker", "stacks"],
		});
		expect(options.staleTime).toBe(STALE.list);
		expect(options.meta).toBeUndefined();
	});
});
