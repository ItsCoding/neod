import { DEFAULT_DESKTOP_PREFS, type DesktopPrefs } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatDate, setRegional } from "@/lib/format";
import { loadPrefs, PREFS_KEY } from "./prefs";
import { desktopPrefsKey, useDesktopPrefs } from "./prefs-api";

const api = vi.hoisted(() => ({
	desktop: {
		prefs: {
			get: { query: vi.fn() },
			set: { mutate: vi.fn() },
			reset: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const prefs = (over: Partial<DesktopPrefs> = {}): DesktopPrefs => ({
	...structuredClone(DEFAULT_DESKTOP_PREFS),
	...over,
});

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
	<QueryClientProvider client={client}>{children}</QueryClientProvider>
);

beforeEach(() => {
	api.desktop.prefs.get.query.mockReset();
	api.desktop.prefs.set.mutate.mockReset();
	api.desktop.prefs.set.mutate.mockImplementation(async (next) => next);
	api.desktop.prefs.reset.mutate.mockReset();
	client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
});

describe("useDesktopPrefs", () => {
	it("the server's value wins: the shell's mirror (and the start app it reads before the server answers) follows it", async () => {
		// this browser last had the Overview as its start, the server says the last app
		localStorage.setItem(
			PREFS_KEY,
			JSON.stringify({ ...prefs({ startApp: "home" }) }),
		);
		api.desktop.prefs.get.query.mockResolvedValue(
			prefs({ startApp: "last", accent: "pink" }),
		);
		const { result } = renderHook(() => useDesktopPrefs(), { wrapper });
		await waitFor(() => expect(result.current.prefs?.accent).toBe("pink"));
		expect(loadPrefs(localStorage).accent).toBe("pink");
		expect(loadPrefs(localStorage).startApp).toBe("last");
	});

	it("dates are written as the server's preferences say, and a change counts at once", async () => {
		const day = Date.UTC(2026, 11, 18, 12);
		api.desktop.prefs.get.query.mockResolvedValue(
			prefs({ regional: { date: "iso", time: "auto" } }),
		);
		const { result, unmount } = renderHook(() => useDesktopPrefs(), {
			wrapper,
		});
		await waitFor(() => expect(result.current.prefs).toBeDefined());
		expect(formatDate(day, "UTC")).toBe("2026-12-18");
		result.current.save(prefs({ regional: { date: "mdy", time: "auto" } }));
		expect(formatDate(day, "UTC")).toBe("Dec 18, 2026");
		unmount();
		setRegional(undefined);
	});

	it("a save reaches this browser's mirror at once", async () => {
		api.desktop.prefs.get.query.mockResolvedValue(prefs());
		const { result } = renderHook(() => useDesktopPrefs(), { wrapper });
		await waitFor(() => expect(result.current.prefs).toBeDefined());
		result.current.save({ ...prefs(), startApp: "last" });
		await waitFor(() => expect(loadPrefs(localStorage).startApp).toBe("last"));
	});

	// The whole object goes to the server, and two devices now write it (the phone's Dock pins, the desktop's arrangement): a save
	// must not put back what the other device changed in a section this save did not touch.
	describe("save with another device writing too", () => {
		const phone = (pins: string[]) => ({ slots: "auto" as const, pins });

		async function saveFrom(
			local: DesktopPrefs,
			change: (p: DesktopPrefs) => DesktopPrefs,
			server: DesktopPrefs | Error,
		) {
			client.setQueryData(desktopPrefsKey, local);
			if (server instanceof Error)
				api.desktop.prefs.get.query.mockRejectedValue(server);
			else api.desktop.prefs.get.query.mockResolvedValue(server);
			const { result } = renderHook(() => useDesktopPrefs(false), {
				wrapper,
			});
			result.current.save(change(local));
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
			);
			return api.desktop.prefs.set.mutate.mock.calls[0]?.[0] as DesktopPrefs;
		}

		it("keeps the other device's phone pins when only the accent changed", async () => {
			const local = prefs();
			const server = prefs({ phoneDock: phone(["builtin:docker"]) });
			const sent = await saveFrom(
				local,
				(p) => ({ ...p, accent: "pink" }),
				server,
			);
			expect(sent.accent).toBe("pink");
			expect(sent.phoneDock.pins).toEqual(["builtin:docker"]);
		});

		it("sends the phone's pins when it is the pins that changed, and leaves the desktop's sections as the server has them", async () => {
			const local = prefs();
			const server = prefs({ accent: "teal" });
			const sent = await saveFrom(
				local,
				(p) => ({ ...p, phoneDock: phone(["builtin:terminal"]) }),
				server,
			);
			expect(sent.phoneDock.pins).toEqual(["builtin:terminal"]);
			expect(sent.accent).toBe("teal");
		});

		it("shows what the server kept once the save has landed (the other device's sections come along)", async () => {
			const local = prefs();
			await saveFrom(
				local,
				(p) => ({ ...p, accent: "pink" }),
				prefs({ phoneDock: phone(["builtin:docker"]) }),
			);
			await waitFor(() =>
				expect(
					(client.getQueryData(desktopPrefsKey) as DesktopPrefs).phoneDock.pins,
				).toEqual(["builtin:docker"]),
			);
			expect(
				(client.getQueryData(desktopPrefsKey) as DesktopPrefs).accent,
			).toBe("pink");
		});

		it("a save before the server's value arrived does not put local sections over the other device's", async () => {
			// nothing in the cache yet: the shell started from this browser's mirror and changed one thing
			api.desktop.prefs.get.query.mockResolvedValue(
				prefs({ phoneDock: phone(["builtin:docker"]) }),
			);
			const { result } = renderHook(() => useDesktopPrefs(), { wrapper });
			result.current.save({ ...prefs(), accent: "pink" });
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
			);
			const sent = api.desktop.prefs.set.mutate.mock
				.calls[0]?.[0] as DesktopPrefs;
			expect(sent.accent).toBe("pink");
			expect(sent.phoneDock.pins).toEqual(["builtin:docker"]);
		});

		it("the answer of an earlier save does not undo a later change", async () => {
			api.desktop.prefs.get.query.mockResolvedValue(prefs());
			// the first save's answer is held back until the next change has been made
			let answerFirst: (value: DesktopPrefs) => void = () => {};
			api.desktop.prefs.set.mutate.mockImplementationOnce(
				() => new Promise<DesktopPrefs>((resolve) => (answerFirst = resolve)),
			);
			client.setQueryData(desktopPrefsKey, prefs());
			const { result } = renderHook(() => useDesktopPrefs(false), { wrapper });
			result.current.save({ ...prefs(), accent: "pink" });
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
			);
			result.current.save({ ...prefs(), accent: "teal" });
			answerFirst({ ...prefs(), accent: "pink" });
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(
				(client.getQueryData(desktopPrefsKey) as DesktopPrefs).accent,
			).toBe("teal");
			// the second one is sent in its turn, and its answer is what the cache shows then
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(2),
			);
			expect(api.desktop.prefs.set.mutate.mock.calls[1]?.[0]).toMatchObject({
				accent: "teal",
			});
		});

		it("the answer of an earlier save does not undo a later change that is already on its way", async () => {
			api.desktop.prefs.get.query.mockResolvedValue(prefs());
			let answerFirst: (value: DesktopPrefs) => void = () => {};
			api.desktop.prefs.set.mutate.mockImplementationOnce(
				() => new Promise<DesktopPrefs>((resolve) => (answerFirst = resolve)),
			);
			client.setQueryData(desktopPrefsKey, prefs());
			const { result } = renderHook(() => useDesktopPrefs(false), { wrapper });
			result.current.save({ ...prefs(), accent: "pink" });
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
			);
			// the second one has left the debounce, and waits for the first (same queue)
			result.current.save({ ...prefs(), accent: "teal" });
			await new Promise((resolve) => setTimeout(resolve, 400));
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1);
			// what the shell would see from here on (it follows the cache)
			const shown: string[] = [];
			const stop = client.getQueryCache().subscribe(() => {
				const now = client.getQueryData<DesktopPrefs>(desktopPrefsKey);
				if (now) shown.push(now.accent);
			});
			answerFirst({ ...prefs(), accent: "pink" });
			await waitFor(() =>
				expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(2),
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
			stop();
			expect(shown).not.toContain("pink");
			expect(
				(client.getQueryData(desktopPrefsKey) as DesktopPrefs).accent,
			).toBe("teal");
		});

		it("sends the whole value as it is when the server cannot be read first", async () => {
			const local = prefs();
			const sent = await saveFrom(
				local,
				(p) => ({ ...p, accent: "pink" }),
				new Error("offline"),
			);
			expect(sent).toEqual({ ...local, accent: "pink" });
		});
	});

	it("does not ask the server when it is switched off", () => {
		renderHook(() => useDesktopPrefs(false), { wrapper });
		expect(api.desktop.prefs.get.query).not.toHaveBeenCalled();
	});
});

// A server that answers after a moment and keeps what it was last given, as the real one does.
function slowServer(initial: DesktopPrefs) {
	const state = { value: structuredClone(initial) };
	const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
	api.desktop.prefs.get.query.mockImplementation(async () => {
		const snapshot = structuredClone(state.value);
		await tick();
		return snapshot;
	});
	api.desktop.prefs.set.mutate.mockImplementation(
		async (body: DesktopPrefs) => {
			await tick();
			state.value = structuredClone(body);
			return structuredClone(state.value);
		},
	);
	return state;
}

describe("a second writer next to a save that is still waiting", () => {
	// The Settings window and the shell each have their own `useDesktopPrefs`: the shell's last change (within the 300 ms the
	// save waits) is flushed when it unmounts, so both writes can be on their way at once.
	it("keeps both: the change made just before the other window's save and that save", async () => {
		const server = slowServer(prefs());
		client.setQueryData(desktopPrefsKey, prefs());
		const shell = renderHook(() => useDesktopPrefs(false), { wrapper });
		const settings = renderHook(() => useDesktopPrefs(false), { wrapper });
		shell.result.current.save({ ...prefs(), accent: "pink" });
		// the Settings window builds its change from what the cache shows now, as the real one does
		settings.result.current.save({
			...(client.getQueryData(desktopPrefsKey) as DesktopPrefs),
			startApp: "last",
		});
		shell.unmount();
		settings.unmount();
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(2),
		);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(server.value.accent).toBe("pink");
		expect(server.value.startApp).toBe("last");
	});
});

// The server's first `set` waits until `release()`; then it lands like the others.
function holdFirstSet(server: { value: DesktopPrefs }) {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => (release = resolve));
	api.desktop.prefs.set.mutate.mockImplementationOnce(
		async (body: DesktopPrefs) => {
			await gate;
			server.value = structuredClone(body);
			return structuredClone(server.value);
		},
	);
	return () => release();
}

// The cache is shared by every writer in the page: the shell and the Settings window (its own `useDesktopPrefs`). The answer of
// one writer's save must not be shown over a change another writer made after it was sent.
describe("the answer of a save next to another writer's later change", () => {
	it("an Open at start change from Settings while a shell save is on its way: the server and the cache keep both", async () => {
		const server = slowServer(prefs());
		const release = holdFirstSet(server);
		client.setQueryData(desktopPrefsKey, prefs());
		const shell = renderHook(() => useDesktopPrefs(), { wrapper });
		shell.result.current.save({ ...prefs(), accent: "pink" });
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
		);
		// the owner changes Open at start in the Settings window while the shell's save has not been answered
		const settings = renderHook(() => useDesktopPrefs(), { wrapper });
		settings.result.current.save({
			...(client.getQueryData(desktopPrefsKey) as DesktopPrefs),
			startApp: "last",
		});
		release();
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(2),
		);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(server.value.startApp).toBe("last");
		expect(server.value.accent).toBe("pink");
		expect(
			(client.getQueryData(desktopPrefsKey) as DesktopPrefs).startApp,
		).toBe("last");
	});

	it("a Settings-window save and a shell Dock change made close together both reach the server", async () => {
		const server = slowServer(prefs());
		const release = holdFirstSet(server);
		client.setQueryData(desktopPrefsKey, prefs());
		const settings = renderHook(() => useDesktopPrefs(), { wrapper });
		const shell = renderHook(() => useDesktopPrefs(), { wrapper });
		const now = () => client.getQueryData(desktopPrefsKey) as DesktopPrefs;
		settings.result.current.save({ ...now(), accent: "pink" });
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
		);
		shell.result.current.save({
			...now(),
			phoneDock: { slots: "auto", pins: ["builtin:docker"] },
		});
		release();
		await new Promise((resolve) => setTimeout(resolve, 30));
		// the shell follows the cache: its next change in the same burst is built from what the cache shows now
		shell.result.current.save({ ...now(), animations: "off" });
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(2),
		);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(server.value.phoneDock.pins).toEqual(["builtin:docker"]);
		expect(server.value.accent).toBe("pink");
		expect(server.value.animations).toBe("off");
	});
});

describe("Reset desktop next to other writes", () => {
	function resettingServer(initial: DesktopPrefs) {
		const server = slowServer(initial);
		api.desktop.prefs.reset.mutate.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
			server.value = prefs();
			return prefs();
		});
		return server;
	}

	it("a save flushed just before the reset (its window was closed) does not put the old sections back after it", async () => {
		const server = resettingServer(prefs({ accent: "pink" }));
		client.setQueryData(desktopPrefsKey, prefs({ accent: "pink" }));
		const closing = renderHook(() => useDesktopPrefs(), { wrapper });
		const resetting = renderHook(() => useDesktopPrefs(), { wrapper });
		closing.result.current.save({
			...prefs({ accent: "pink" }),
			startApp: "last",
		});
		closing.unmount();
		resetting.result.current.resetAll();
		await waitFor(() =>
			expect(api.desktop.prefs.reset.mutate).toHaveBeenCalledTimes(1),
		);
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
		);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(server.value).toEqual(prefs());
		expect(client.getQueryData(desktopPrefsKey)).toEqual(prefs());
	});

	it("the reset's answer does not undo a change made after the reset was asked for", async () => {
		resettingServer(prefs({ accent: "pink" }));
		let answerReset: () => void = () => {};
		api.desktop.prefs.reset.mutate.mockImplementationOnce(
			() =>
				new Promise<DesktopPrefs>(
					(resolve) => (answerReset = () => resolve(prefs())),
				),
		);
		client.setQueryData(desktopPrefsKey, prefs({ accent: "pink" }));
		const { result } = renderHook(() => useDesktopPrefs(), { wrapper });
		result.current.resetAll();
		await waitFor(() =>
			expect(api.desktop.prefs.reset.mutate).toHaveBeenCalledTimes(1),
		);
		result.current.save({ ...prefs(), accent: "teal" });
		answerReset();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect((client.getQueryData(desktopPrefsKey) as DesktopPrefs).accent).toBe(
			"teal",
		);
		// and the change goes to the server after the reset
		await waitFor(() =>
			expect(api.desktop.prefs.set.mutate).toHaveBeenCalledTimes(1),
		);
		expect(api.desktop.prefs.set.mutate.mock.calls[0]?.[0]).toMatchObject({
			accent: "teal",
		});
	});
});
