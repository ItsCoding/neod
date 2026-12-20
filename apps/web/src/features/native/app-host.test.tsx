import { render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import {
	type AppHost,
	AppHostContext,
	useAppHost,
	useImmersive,
	useWideLayout,
} from "./app-host";
import { COMPACT_BELOW, PHONE_QUERY, SIDEBAR_OPEN_ABOVE } from "./layout";

function host(over: Partial<AppHost> = {}): AppHost {
	return {
		kind: "window",
		app: "machines",
		wide: true,
		visible: true,
		setImmersive: vi.fn(),
		setBadge: vi.fn(),
		back: vi.fn(),
		...over,
	};
}

const inHost =
	(value: AppHost | null) =>
	({ children }: { children: ReactNode }) => (
		<AppHostContext.Provider value={value}>{children}</AppHostContext.Provider>
	);

describe("layout constants", () => {
	it("keeps the widths of spec 4.4 and 7.3", () => {
		expect(COMPACT_BELOW).toBe(640);
		expect(SIDEBAR_OPEN_ABOVE).toBe(820);
		expect(PHONE_QUERY).toBe(
			"(max-width: 719.98px), ((hover: none) and (pointer: coarse) and (max-height: 540px))",
		);
	});
});

describe("useAppHost", () => {
	it("is null outside an app host (the classic layout, plain component tests)", () => {
		expect(renderHook(() => useAppHost()).result.current).toBeNull();
	});

	it("hands out the host of the frame", () => {
		const h = host();
		expect(
			renderHook(() => useAppHost(), { wrapper: inHost(h) }).result.current,
		).toBe(h);
	});
});

describe("useWideLayout", () => {
	it("outside a frame follows the viewport query", () => {
		const viewport = mockViewport(true);
		const { result } = renderHook(() => useWideLayout());
		expect(result.current).toBe(true);
		viewport.setDesktop(false);
		expect(result.current).toBe(false);
	});

	it("inside a frame follows the frame and ignores the viewport", () => {
		mockViewport(true);
		const narrow = renderHook(() => useWideLayout(), {
			wrapper: inHost(host({ wide: false })),
		});
		expect(narrow.result.current).toBe(false);

		mockViewport(false);
		const wide = renderHook(() => useWideLayout(), {
			wrapper: inHost(host({ wide: true })),
		});
		expect(wide.result.current).toBe(true);
	});
});

function Page({ on }: { on: boolean }) {
	useImmersive(on);
	return null;
}

describe("useImmersive", () => {
	it("is immersive while mounted and on, and lets go on unmount", () => {
		const h = host();
		const { unmount } = render(<Page on />, { wrapper: inHost(h) });
		expect(h.setImmersive).toHaveBeenLastCalledWith(true);
		unmount();
		expect(h.setImmersive).toHaveBeenLastCalledWith(false);
	});

	it("does nothing while off", () => {
		const h = host();
		render(<Page on={false} />, { wrapper: inHost(h) });
		expect(h.setImmersive).not.toHaveBeenCalled();
	});

	it("follows the flag", () => {
		const h = host();
		const { rerender } = render(<Page on={false} />, { wrapper: inHost(h) });
		rerender(<Page on />);
		expect(h.setImmersive).toHaveBeenLastCalledWith(true);
		rerender(<Page on={false} />);
		expect(h.setImmersive).toHaveBeenLastCalledWith(false);
	});

	it("is a no-op outside a host", () => {
		expect(() => render(<Page on />)).not.toThrow();
	});
});
