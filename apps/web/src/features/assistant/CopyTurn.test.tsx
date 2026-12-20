import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CopyTurn } from "./CopyTurn";

const clipboard = vi.hoisted(() => ({ copyText: vi.fn() }));
vi.mock("@/features/terminal/clipboard", () => ({
	copyText: clipboard.copyText,
}));

beforeEach(() => {
	clipboard.copyText.mockReset();
	clipboard.copyText.mockResolvedValue(undefined);
});

describe("CopyTurn: the copy button of an answer", () => {
	it("copies the answer's Markdown and says Copied", async () => {
		render(<CopyTurn getText={() => "All **three** disks are fine."} />);
		fireEvent.click(screen.getByRole("button", { name: "Copy" }));
		await waitFor(() =>
			expect(clipboard.copyText).toHaveBeenCalledWith(
				"All **three** disks are fine.",
			),
		);
		expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
	});

	it("builds the Markdown when the owner copies, not while the answer is drawn", async () => {
		const getText = vi.fn(() => "the answer");
		render(<CopyTurn getText={getText} />);
		expect(getText).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Copy" }));
		await waitFor(() =>
			expect(clipboard.copyText).toHaveBeenCalledWith("the answer"),
		);
		expect(getText).toHaveBeenCalledTimes(1);
	});

	it("goes back to Copy after a moment", async () => {
		render(<CopyTurn getText={() => "x"} />);
		fireEvent.click(screen.getByRole("button", { name: "Copy" }));
		await screen.findByRole("button", { name: "Copied" });
		await waitFor(
			() => expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy(),
			{ timeout: 3000 },
		);
	});

	it("announces Copied in a live region, so a screen reader hears the result", async () => {
		const { container } = render(<CopyTurn getText={() => "x"} />);
		const live = container.querySelector('[aria-live="polite"]');
		expect(live).not.toBeNull();
		expect(live?.textContent).toBe("");
		fireEvent.click(screen.getByRole("button", { name: "Copy" }));
		await screen.findByRole("button", { name: "Copied" });
		expect(live?.textContent).toBe("Copied");
	});

	it("announces Copy failed in the same live region", async () => {
		clipboard.copyText.mockRejectedValue(new Error("refused"));
		const { container } = render(<CopyTurn getText={() => "x"} />);
		fireEvent.click(screen.getByRole("button", { name: "Copy" }));
		await screen.findByRole("button", { name: "Copy failed" });
		expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe(
			"Copy failed",
		);
	});

	it("says the copy failed when the browser refuses, and never says Copied", async () => {
		clipboard.copyText.mockRejectedValue(new Error("refused"));
		render(<CopyTurn getText={() => "x"} />);
		fireEvent.click(screen.getByRole("button", { name: "Copy" }));
		expect(
			await screen.findByRole("button", { name: "Copy failed" }),
		).toBeTruthy();
		expect(screen.queryByText("Copied")).toBeNull();
	});
});
