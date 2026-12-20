import { act, render, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useAnySheetOpen, useSheetPresence } from "./sheet-presence";

function Sheet({ open }: { open: boolean }) {
	useSheetPresence(open);
	return null;
}

describe("sheet presence", () => {
	it("is false when nothing is open", () => {
		const { result } = renderHook(() => useAnySheetOpen());
		expect(result.current).toBe(false);
	});

	it("is true while a sheet is open and false after it closes", () => {
		const { result } = renderHook(() => useAnySheetOpen());
		const view = render(<Sheet open />);
		expect(result.current).toBe(true);
		view.rerender(<Sheet open={false} />);
		expect(result.current).toBe(false);
	});

	it("counts nested sheets: it stays true until the last one closes", () => {
		const { result } = renderHook(() => useAnySheetOpen());
		const outer = render(<Sheet open />);
		const inner = render(<Sheet open />);
		expect(result.current).toBe(true);
		inner.rerender(<Sheet open={false} />);
		expect(result.current).toBe(true);
		outer.rerender(<Sheet open={false} />);
		expect(result.current).toBe(false);
	});

	it("a sheet that unmounts while open is let go", () => {
		const { result } = renderHook(() => useAnySheetOpen());
		const view = render(<Sheet open />);
		expect(result.current).toBe(true);
		act(() => view.unmount());
		expect(result.current).toBe(false);
	});

	it("a sheet that is not open counts for nothing", () => {
		const { result } = renderHook(() => useAnySheetOpen());
		render(<Sheet open={false} />);
		expect(result.current).toBe(false);
	});
});
