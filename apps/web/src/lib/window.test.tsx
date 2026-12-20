import { render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	useWindow,
	useWindowCloseGuard,
	useWindowVisible,
	type WindowApi,
	WindowContext,
} from "./window";

function fakeWindow(over: Partial<WindowApi> = {}): WindowApi {
	return {
		id: "w1",
		key: "machine:web01",
		focused: true,
		close: vi.fn(),
		setTitle: vi.fn(),
		setBadge: vi.fn(),
		setChromeless: vi.fn(),
		setKeyboardCapture: vi.fn(),
		setCloseGuard: vi.fn(),
		toggleFullscreen: vi.fn(),
		...over,
	};
}

const inWindow =
	(window: WindowApi, visible = true) =>
	({ children }: { children: ReactNode }) => (
		<WindowContext.Provider value={{ window, visible }}>
			{children}
		</WindowContext.Provider>
	);

const appHost = (visible: boolean): AppHost => ({
	kind: "phone",
	app: "docker",
	wide: false,
	visible,
	setImmersive: vi.fn(),
	setBadge: vi.fn(),
	back: vi.fn(),
});

describe("inside an app host without a window (the phone shell)", () => {
	it("useWindowVisible follows the host: false while the app is not in front", () => {
		const wrapper =
			(visible: boolean) =>
			({ children }: { children: ReactNode }) => (
				<AppHostContext.Provider value={appHost(visible)}>
					{children}
				</AppHostContext.Provider>
			);
		expect(
			renderHook(() => useWindowVisible(), { wrapper: wrapper(false) }).result
				.current,
		).toBe(false);
		expect(
			renderHook(() => useWindowVisible(), { wrapper: wrapper(true) }).result
				.current,
		).toBe(true);
	});

	it("there is still no window", () => {
		const { result } = renderHook(() => useWindow(), {
			wrapper: ({ children }: { children: ReactNode }) => (
				<AppHostContext.Provider value={appHost(true)}>
					{children}
				</AppHostContext.Provider>
			),
		});
		expect(result.current).toBeNull();
	});
});

describe("classic view (no window)", () => {
	it("useWindow is null and the window is always visible", () => {
		expect(renderHook(() => useWindow()).result.current).toBeNull();
		expect(renderHook(() => useWindowVisible()).result.current).toBe(true);
	});

	it("useWindowCloseGuard does nothing", () => {
		expect(() =>
			renderHook(() => useWindowCloseGuard("An upload is running")),
		).not.toThrow();
	});
});

describe("inside a window", () => {
	it("hands the page its window and the visibility", () => {
		const win = fakeWindow();
		const { result } = renderHook(() => useWindow(), {
			wrapper: inWindow(win),
		});
		expect(result.current).toBe(win);
		result.current?.setTitle("web01");
		expect(win.setTitle).toHaveBeenCalledWith("web01");

		const hidden = renderHook(() => useWindowVisible(), {
			wrapper: inWindow(win, false),
		});
		expect(hidden.result.current).toBe(false);
	});

	it("the close guard follows the message and clears when the page goes away", () => {
		const win = fakeWindow();
		const Wrapper = inWindow(win);
		const { rerender, unmount } = renderHook(
			({ message }: { message: string | null }) => useWindowCloseGuard(message),
			{ wrapper: Wrapper, initialProps: { message: null as string | null } },
		);
		expect(win.setCloseGuard).toHaveBeenLastCalledWith(null);
		rerender({ message: "Upload running" });
		expect(win.setCloseGuard).toHaveBeenLastCalledWith("Upload running");
		rerender({ message: null });
		expect(win.setCloseGuard).toHaveBeenLastCalledWith(null);
		rerender({ message: "Again" });
		unmount();
		expect(win.setCloseGuard).toHaveBeenLastCalledWith(null);
	});

	it("two guards in one window: a page with nothing to lose does not clear the question of the other", () => {
		const win = fakeWindow();
		const Wrapper = inWindow(win);
		const busy = renderHook(() => useWindowCloseGuard("Upload running"), {
			wrapper: Wrapper,
		});
		// A second page of the same window mounts, re-renders and goes away with no message of its own.
		const idle = renderHook(() => useWindowCloseGuard(null), {
			wrapper: Wrapper,
		});
		idle.rerender();
		expect(win.setCloseGuard).toHaveBeenLastCalledWith("Upload running");
		idle.unmount();
		expect(win.setCloseGuard).toHaveBeenLastCalledWith("Upload running");
		busy.unmount();
		expect(win.setCloseGuard).toHaveBeenLastCalledWith(null);
	});

	it("the window's visibility wins over the app host's", () => {
		const win = fakeWindow();
		const { result } = renderHook(() => useWindowVisible(), {
			wrapper: ({ children }: { children: ReactNode }) => (
				<AppHostContext.Provider value={appHost(true)}>
					<WindowContext.Provider value={{ window: win, visible: false }}>
						{children}
					</WindowContext.Provider>
				</AppHostContext.Provider>
			),
		});
		expect(result.current).toBe(false);
	});

	it("renders pages the same with and without the provider", () => {
		const page = <p>page</p>;
		const plain = render(page);
		const framed = render(page, { wrapper: inWindow(fakeWindow()) });
		expect(plain.container.innerHTML).toBe(framed.container.innerHTML);
	});
});
