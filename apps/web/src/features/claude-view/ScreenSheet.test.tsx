import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ peek: vi.fn(), close: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: {
			claude: {
				peek: { query: api.peek },
				closeOverlay: { mutate: api.close },
			},
		},
	},
}));

import { ScreenSheet } from "./ScreenSheet";

const ID = "abcdefghij";
const props = (over: Partial<Parameters<typeof ScreenSheet>[0]> = {}) => ({
	sessionId: ID,
	onClose: vi.fn(),
	onSwitchToTerminal: vi.fn(),
	...over,
});

beforeEach(() => {
	api.peek.mockReset();
	api.close.mockReset();
	api.peek.mockResolvedValue({
		text: "Status",
		sum: "2 10",
		stable: true,
		panel: true,
	});
});
afterEach(cleanup);

describe("ScreenSheet", () => {
	it("reads the pane when it opens and again on Refresh, as plain text", async () => {
		api.peek.mockResolvedValue({
			text: "<b>Status</b>",
			sum: "2 10",
			stable: true,
			panel: true,
		});
		const { container } = render(<ScreenSheet {...props()} />);
		expect(await screen.findByText("<b>Status</b>")).toBeTruthy();
		expect(container.querySelector("pre b")).toBeNull();
		expect(api.peek).toHaveBeenCalledWith({ id: ID });
		api.peek.mockResolvedValue({
			text: "Status 2",
			sum: "3 12",
			stable: true,
			panel: true,
		});
		await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
		expect(await screen.findByText("Status 2")).toBeTruthy();
		expect(api.peek).toHaveBeenCalledTimes(2);
	});

	it("closes the panel only with the peeked sum, and closes the sheet when it worked", async () => {
		api.close.mockResolvedValue({ ok: true });
		const p = props();
		render(<ScreenSheet {...p} />);
		await screen.findByText("Status");
		await userEvent.click(
			screen.getByRole("button", { name: "Close the panel in the terminal" }),
		);
		expect(api.close).toHaveBeenCalledWith({ id: ID, sum: "2 10" });
		await waitFor(() => expect(p.onClose).toHaveBeenCalled());
	});

	it("says when the screen changed, and stays open", async () => {
		api.close.mockResolvedValue({
			ok: false,
			reason: "screen-changed",
			hint: "x",
		});
		const p = props();
		render(<ScreenSheet {...p} />);
		await screen.findByText("Status");
		await userEvent.click(
			screen.getByRole("button", { name: "Close the panel in the terminal" }),
		);
		expect(
			await screen.findByText(
				"The terminal screen changed. Close it in the terminal.",
			),
		).toBeTruthy();
		expect(p.onClose).not.toHaveBeenCalled();
	});

	it("offers Close whenever a panel is open, however the sheet was opened, but not for a screen that is no panel or is still changing", async () => {
		const { unmount } = render(<ScreenSheet {...props()} />);
		await screen.findByText("Status");
		expect(
			screen.getByRole("button", { name: "Close the panel in the terminal" }),
		).toBeTruthy();
		unmount();
		// a prompt box, not a panel: Escape there would clear a draft or interrupt a turn
		api.peek.mockResolvedValue({
			text: "Idle",
			sum: "1 4",
			stable: true,
			panel: false,
		});
		const second = render(<ScreenSheet {...props()} />);
		await screen.findByText("Idle");
		expect(
			screen.queryByRole("button", { name: "Close the panel in the terminal" }),
		).toBeNull();
		second.unmount();
		api.peek.mockResolvedValue({
			text: "Busy",
			sum: "1 4",
			stable: false,
			panel: true,
		});
		render(<ScreenSheet {...props()} />);
		await screen.findByText("Busy");
		expect(
			screen.queryByRole("button", { name: "Close the panel in the terminal" }),
		).toBeNull();
		expect(screen.getByText(/still changing/)).toBeTruthy();
	});

	it("Done only closes the sheet, and the terminal is one click away", async () => {
		const p = props();
		render(<ScreenSheet {...p} />);
		await screen.findByText("Status");
		await userEvent.click(screen.getByRole("button", { name: "Done" }));
		expect(p.onClose).toHaveBeenCalled();
		expect(api.close).not.toHaveBeenCalled();
		await userEvent.click(
			screen.getByRole("button", { name: "Open the terminal" }),
		);
		expect(p.onSwitchToTerminal).toHaveBeenCalled();
	});

	it("shows why the screen could not be read", async () => {
		api.peek.mockRejectedValue(
			new Error("That terminal session is not running."),
		);
		render(<ScreenSheet {...props()} />);
		expect(
			await screen.findByText("That terminal session is not running."),
		).toBeTruthy();
	});
});
