import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppActionSheet } from "@/features/native/AppActionSheet";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { Dialog } from "./dialog";
import { Menu } from "./menu";
import { ToastProvider, useToast } from "./toast";

let toast: ReturnType<typeof useToast>;
function Grab() {
	toast = useToast();
	return null;
}
const setup = () =>
	render(
		<ToastProvider>
			<Grab />
		</ToastProvider>,
	);
const show = (fn: () => void) => act(fn);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("toasts (design rule 3)", () => {
	it("a success toast goes after 4 seconds", () => {
		setup();
		show(() => toast("Saved", { kind: "success" }));
		expect(screen.getByText("Saved")).toBeTruthy();
		act(() => vi.advanceTimersByTime(3_900));
		expect(screen.queryByText("Saved")).toBeTruthy();
		act(() => vi.advanceTimersByTime(400));
		expect(screen.queryByText("Saved")).toBeNull();
	});

	it("an error stays until it is dismissed, however long that takes", () => {
		setup();
		show(() => toast("Could not stop jellyfin", { kind: "error" }));
		act(() => vi.advanceTimersByTime(10 * 60_000));
		expect(screen.getByText("Could not stop jellyfin")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		act(() => vi.advanceTimersByTime(300));
		expect(screen.queryByText("Could not stop jellyfin")).toBeNull();
	});

	it("a duration given to an error or warning is raised to 10 seconds", () => {
		setup();
		show(() => toast("Heads up", { kind: "warn", duration: 1_000 }));
		act(() => vi.advanceTimersByTime(9_000));
		expect(screen.queryByText("Heads up")).toBeTruthy();
		act(() => vi.advanceTimersByTime(1_500));
		expect(screen.queryByText("Heads up")).toBeNull();
	});

	it("leaves no clock behind when the page goes while a toast fades out", () => {
		const { unmount } = setup();
		show(() => toast("Saved", { kind: "success" }));
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		unmount();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("hovering or focusing a timed warning stops its clock", () => {
		setup();
		show(() => toast("Heads up", { kind: "warn", duration: 10_000 }));
		const item = screen.getByText("Heads up").closest(".toast") as HTMLElement;
		fireEvent.mouseEnter(item);
		act(() => vi.advanceTimersByTime(60_000));
		expect(screen.queryByText("Heads up")).toBeTruthy();
		fireEvent.mouseLeave(item);
		act(() => vi.advanceTimersByTime(10_500));
		expect(screen.queryByText("Heads up")).toBeNull();

		show(() => toast("Again", { kind: "error", duration: 10_000 }));
		const again = screen.getByText("Again").closest(".toast") as HTMLElement;
		fireEvent.focus(again);
		act(() => vi.advanceTimersByTime(60_000));
		expect(screen.queryByText("Again")).toBeTruthy();
	});

	it("a success toast does not wait for a pointer that rests where it appeared", () => {
		setup();
		show(() => toast("Saved", { kind: "success" }));
		fireEvent.mouseEnter(
			screen.getByText("Saved").closest(".toast") as HTMLElement,
		);
		act(() => vi.advanceTimersByTime(4_500));
		expect(screen.queryByText("Saved")).toBeNull();
	});

	it("errors are alerts in an assertive region, everything else a status in a polite one", () => {
		setup();
		show(() => {
			toast("It failed", { kind: "error" });
			toast("It worked", { kind: "success" });
		});
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toContain("It failed");
		expect(alert.closest("[aria-live]")?.getAttribute("aria-live")).toBe(
			"assertive",
		);
		const status = screen.getByText("It worked").closest(".toast");
		expect(status?.getAttribute("role")).toBe("status");
		expect(status?.closest("[aria-live]")?.getAttribute("aria-live")).toBe(
			"polite",
		);
	});

	it("warnings are alerts too (rule 3)", () => {
		setup();
		show(() => {
			toast("Disk is nearly full", { kind: "warn" });
		});
		expect(screen.getByRole("alert").textContent).toContain(
			"Disk is nearly full",
		);
	});

	it("toast.error names what failed and carries the server's reason", () => {
		setup();
		show(() => {
			toast.error("Could not stop jellyfin", new Error("It is not running."));
		});
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toContain("Could not stop jellyfin");
		expect(alert.textContent).toContain("It is not running.");
		show(() =>
			toast.error(
				"Could not save",
				trpcError("Disk full.", "X", "BAD_REQUEST"),
			),
		);
		expect(screen.getAllByRole("alert")).toHaveLength(2);
	});

	it("a cancelled password confirmation is no error", () => {
		setup();
		show(() => {
			toast.error(
				"Could not remove",
				Object.assign(new Error("cancelled"), {
					name: "ConfirmCancelledError",
				}),
			);
		});
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("a busy toast turns into an error that stays", () => {
		setup();
		let handle!: ReturnType<typeof toast>;
		show(() => {
			handle = toast("Stopping jellyfin…", { kind: "busy" });
		});
		act(() => vi.advanceTimersByTime(60_000));
		expect(screen.queryByText("Stopping jellyfin…")).toBeTruthy();
		show(() => handle.update("Could not stop jellyfin", { kind: "error" }));
		act(() => vi.advanceTimersByTime(60_000));
		expect(screen.getByRole("alert").textContent).toContain(
			"Could not stop jellyfin",
		);
	});

	it("never drops an error to make room for a success", () => {
		setup();
		show(() => {
			toast("First error", { kind: "error" });
			for (let i = 0; i < 8; i++) toast(`ok ${i}`, { kind: "success" });
		});
		expect(screen.getByText("First error")).toBeTruthy();
		expect(screen.getByText("ok 7")).toBeTruthy();
		expect(screen.queryByText("ok 0")).toBeNull();
	});
});

function Harness({ onClose }: { onClose: () => void }) {
	const toast = useToast();
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()} title="Edit">
			<input aria-label="name" />
			<button type="button" onClick={() => toast.error("Not saved", "no")}>
				fail inside
			</button>
		</Dialog>
	);
}

// The same for the other layers that close on a tap outside: the phone menu and the sheet of a long press on the dock.
describe("a toast over an open sheet", () => {
	beforeEach(() => {
		vi.useRealTimers();
		mockViewport(false);
	});

	async function tapTheToast() {
		const user = userEvent.setup({ pointerEventsCheck: 0 });
		show(() => toast("Not saved", { kind: "error" }));
		await user.click(await screen.findByText("Not saved"));
		await user.click(
			screen.getByRole("button", { name: "Dismiss", hidden: true }),
		);
	}

	it("leaves the phone menu open", async () => {
		render(
			<ToastProvider>
				<Grab />
				<Menu
					trigger={<button type="button">More</button>}
					items={[{ label: "Restart" }]}
				/>
			</ToastProvider>,
		);
		await userEvent.setup().click(screen.getByRole("button", { name: "More" }));
		await screen.findByRole("button", { name: "Restart" });
		await tapTheToast();
		expect(screen.getByRole("button", { name: "Restart" })).toBeTruthy();
	});

	it("leaves the sheet of an app on the dock open", async () => {
		const onClose = vi.fn();
		render(
			<ToastProvider>
				<Grab />
				<AppActionSheet
					target={{ title: "Docker", pinned: false }}
					onClose={onClose}
					onOpen={() => {}}
					onTogglePin={() => {}}
					onEditDock={() => {}}
				/>
			</ToastProvider>,
		);
		await screen.findByText("Docker");
		await tapTheToast();
		expect(onClose).not.toHaveBeenCalled();
	});
});

describe("a toast over an open dialog", () => {
	beforeEach(() => vi.useRealTimers());

	it("tapping the toast or its close button keeps the dialog and what was typed", async () => {
		// jsdom has no stylesheet: `.toast { pointer-events: auto }` is what lets a tap reach it under a modal dialog
		const user = userEvent.setup({ pointerEventsCheck: 0 });
		const onClose = vi.fn();
		render(
			<ToastProvider>
				<Harness onClose={onClose} />
			</ToastProvider>,
		);
		await user.type(screen.getByLabelText("name"), "half typed");
		await user.click(screen.getByRole("button", { name: "fail inside" }));
		await user.click(await screen.findByText("Not saved"));
		await user.click(
			screen.getByRole("button", { name: "Dismiss", hidden: true }),
		);
		expect(onClose).not.toHaveBeenCalled();
		expect((screen.getByLabelText("name") as HTMLInputElement).value).toBe(
			"half typed",
		);
	});
});
