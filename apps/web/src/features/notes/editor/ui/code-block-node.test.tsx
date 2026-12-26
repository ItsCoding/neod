import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { CopyButton } from "./code-block-node";

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

test("the tick of a copied block goes back after a while, and leaves no timer once the block is gone", async () => {
	vi.useFakeTimers();
	Object.assign(navigator, {
		clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
	});
	const view = render(<CopyButton value="echo hi" />);
	const tick = () => view.container.querySelector(".lucide-check");
	fireEvent.click(view.getByRole("button", { name: "Copy" }));
	expect(tick()).toBeTruthy();
	await act(() => vi.advanceTimersByTimeAsync(2000));
	expect(tick()).toBeNull();
	fireEvent.click(view.getByRole("button", { name: "Copy" }));
	view.unmount();
	expect(vi.getTimerCount()).toBe(0);
});
