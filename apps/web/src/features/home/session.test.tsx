import { act, screen, waitFor } from "@testing-library/react";
import { TRPCClientError } from "@trpc/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { renderApp } from "@/test/render-app";

const mocks = vi.hoisted(() => ({
	me: vi.fn(),
	features: vi.fn(),
	health: vi.fn(),
	subscribe: vi.fn(),
	history: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { me: { query: mocks.me } },
		features: { list: { query: mocks.features } },
		health: { get: { query: mocks.health } },
		metrics: {
			live: { subscribe: mocks.subscribe },
			history: { query: mocks.history },
		},
		drop: {
			me: { mutate: () => Promise.resolve({ id: "d1", name: "Mac" }) },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));

type Handlers = { onError: (error: unknown) => void };
let live: Handlers;

/** The error a call gets once the server has ended the session (`data.neoCode` is set by the server). */
function unauthenticated() {
	return TRPCClientError.from({
		error: {
			message: "Sign in again",
			code: -32001,
			data: { code: "UNAUTHORIZED", neoCode: "UNAUTHENTICATED" },
		},
	});
}

/** The error of a call the access policy refuses. */
function refused() {
	return TRPCClientError.from({
		error: {
			message: "Activity is not available from Tailscale.",
			code: -32003,
			data: { code: "FORBIDDEN", neoCode: "FORBIDDEN" },
		},
	});
}

beforeEach(() => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.health.mockResolvedValue({ ok: true, version: "0.0.1" });
	mocks.features.mockResolvedValue(["home"]);
	// Signed in when the page loads; after the session ended, auth.me answers null.
	mocks.me.mockResolvedValueOnce({ csrfToken: "csrf" }).mockResolvedValue(null);
	mocks.history.mockResolvedValue([]);
	mocks.subscribe.mockImplementation((_input: unknown, handlers: Handlers) => {
		live = handlers;
		return { unsubscribe: vi.fn() };
	});
	mockViewport(true);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("session ended while Home is open", () => {
	it("an UNAUTHENTICATED stream error re-checks the session, locks the desktop (the Overview stays) and does not retry", async () => {
		const router = renderApp("/home");
		await screen.findByRole("region", { name: "Overview" });
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());

		act(() => live.onError(unauthenticated()));

		expect(
			await screen.findByRole("dialog", { name: "Signed out" }),
		).toBeTruthy();
		expect(router.state.location.pathname).toBe("/home");
		// still there; the cover takes it out of the accessibility tree, as the inert desktop is in a browser
		expect(
			screen.getByRole("region", { name: "Overview", hidden: true }),
		).toBeTruthy();
		act(() => vi.advanceTimersByTime(60_000));
		expect(mocks.subscribe).toHaveBeenCalledOnce();
	});

	it("an UNAUTHENTICATED history error re-checks the session and locks the desktop", async () => {
		mocks.history.mockRejectedValue(unauthenticated());

		const router = renderApp("/home");

		expect(
			await screen.findByRole("dialog", { name: "Signed out" }),
		).toBeTruthy();
		expect(router.state.location.pathname).toBe("/home");
	});

	it("a stream the access policy refuses says so on the Overview and is not asked for again", async () => {
		renderApp("/home");
		await screen.findByRole("region", { name: "Overview" });
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());
		act(() => live.onError(refused()));
		expect(
			await screen.findByRole("heading", {
				name: "Activity is not available from Tailscale.",
			}),
		).toBeTruthy();
		expect(screen.queryByText("Reconnecting")).toBeNull();
		act(() => vi.advanceTimersByTime(60_000));
		expect(mocks.subscribe).toHaveBeenCalledOnce();
	});

	it("any other stream error still resubscribes after 5 s and stays on Home", async () => {
		const router = renderApp("/home");
		await screen.findByRole("region", { name: "Overview" });
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalledOnce());

		act(() => live.onError(new TRPCClientError("Internal error")));
		expect(router.state.location.pathname).toBe("/home");
		act(() => vi.advanceTimersByTime(5_000));

		expect(mocks.subscribe).toHaveBeenCalledTimes(2);
	});
});
