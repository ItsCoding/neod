import { type AppRef, defaultDesktopPrefs } from "@neo/shared";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { buildRegistry } from "@/features/desktop/app-registry";
import { appsFor } from "@/features/desktop/builtin-apps";
import { mockViewport } from "@/test/media";
import { PhoneDock, type PhoneDockProps } from "./PhoneDock";
import { phoneDockSlots } from "./phone-dock-model";

const FEATURES = [
	"home",
	"machines",
	"docker",
	"terminal",
	"settings",
	"assistant",
	"notes",
] as const;

const entries = buildRegistry({
	apps: appsFor([...FEATURES]),
	prefs: defaultDesktopPrefs(),
	url: { zone: null, panelOrigins: [], routes: [] },
});
const available = entries.map((e) => e.ref);

function setup(over: Partial<PhoneDockProps> = {}) {
	const slotCount = over.slotCount ?? 4;
	const pins = over.pins ?? (["builtin:assistant"] as AppRef[]);
	const props: PhoneDockProps = {
		slots: phoneDockSlots({ slots: slotCount, pins, recents: [], available }),
		slotCount,
		entries,
		front: null,
		libraryOpen: false,
		editing: false,
		onEditingChange: vi.fn(),
		onOpen: vi.fn(),
		onLibrary: vi.fn(),
		pins,
		onPinsChange: vi.fn(),
		...over,
	};
	const view = render(
		<ToastProvider>
			<PhoneDock {...props} />
		</ToastProvider>,
	);
	return { props, ...view };
}

beforeEach(() => mockViewport(false));
afterEach(() => vi.useRealTimers());

const dock = () => screen.getByRole("navigation", { name: "Dock" });
const labels = () =>
	within(dock())
		.getAllByRole("button")
		.map((b) => b.textContent);

describe("PhoneDock", () => {
	it("shows the slots and All apps last", () => {
		setup();
		expect(labels()).toEqual([
			"Assistant",
			"Machines",
			"Docker",
			"Terminal",
			"All apps",
		]);
	});

	it("marks a pinned app and the app in front", () => {
		setup({ front: "docker" });
		expect(
			within(dock()).getByRole("button", { name: "Assistant" }).dataset.pinned,
		).toBe("true");
		expect(
			within(dock())
				.getByRole("button", { name: "Docker" })
				.getAttribute("aria-current"),
		).toBe("page");
	});

	it("draws no pin on a pinned app's icon (P-97); only Edit Dock shows pins", () => {
		const { container } = setup();
		expect(container.querySelector(".nx-dock-pinned")).toBeNull();
		expect(container.querySelector(".nx-dock-pin")).toBeNull();
	});

	it("shows how many items need attention on an app's icon; the button keeps its name and says the count as its description", () => {
		setup({ badges: { "builtin:machines": 2, "builtin:docker": 120 } });
		const machines = within(dock()).getByRole("button", { name: "Machines" });
		expect(
			machines.querySelector(".nx-dock-badge")?.getAttribute("data-count"),
		).toBe("2");
		expect(machines.textContent).toBe("Machines");
		const note = document.getElementById(
			machines.getAttribute("aria-describedby") ?? "",
		);
		expect(note?.textContent).toBe("2 items need attention");
		expect(
			within(dock())
				.getByRole("button", { name: "Docker" })
				.querySelector(".nx-dock-badge")
				?.getAttribute("data-count"),
		).toBe("99+");
		expect(
			within(dock())
				.getByRole("button", { name: "Terminal" })
				.querySelector(".nx-dock-badge"),
		).toBeNull();
	});

	it("shows no badge while editing the Dock", () => {
		setup({ editing: true, badges: { "builtin:machines": 2 } });
		expect(dock().querySelector(".nx-dock-badge")).toBeNull();
	});

	it("marks All apps while the library is open and no app", () => {
		setup({ front: null, libraryOpen: true });
		expect(
			within(dock())
				.getByRole("button", { name: "All apps" })
				.getAttribute("aria-current"),
		).toBe("page");
	});

	it("a tap opens the app, All apps opens the library", async () => {
		const { props } = setup();
		await userEvent.click(
			within(dock()).getByRole("button", { name: "Docker" }),
		);
		expect(props.onOpen).toHaveBeenCalledWith("builtin:docker");
		await userEvent.click(
			within(dock()).getByRole("button", { name: "All apps" }),
		);
		expect(props.onLibrary).toHaveBeenCalledOnce();
	});

	it("a long press (500 ms) opens the action sheet instead of the app", async () => {
		vi.useFakeTimers();
		const { props } = setup();
		const docker = within(dock()).getByRole("button", { name: "Docker" });
		fireEvent.pointerDown(docker);
		act(() => {
			vi.advanceTimersByTime(499);
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		act(() => {
			vi.advanceTimersByTime(2);
		});
		const sheet = screen.getByRole("dialog");
		expect(within(sheet).getByText("Open")).toBeTruthy();
		expect(within(sheet).getByText("Pin to Dock")).toBeTruthy();
		expect(within(sheet).getByText("Edit Dock")).toBeTruthy();
		// the click that ends the press is not a tap on the app
		fireEvent.pointerUp(docker);
		fireEvent.click(docker);
		expect(props.onOpen).not.toHaveBeenCalled();
	});

	// On iOS no click follows a long press, so nothing resets "this press was a long one": the next right click must still count.
	it("a right click after a long press that had no click after it opens the sheet", () => {
		vi.useFakeTimers();
		setup();
		const docker = within(dock()).getByRole("button", { name: "Docker" });
		const machines = within(dock()).getByRole("button", { name: "Machines" });
		fireEvent.pointerDown(docker, { pointerType: "touch" });
		act(() => {
			vi.advanceTimersByTime(600);
		});
		fireEvent.pointerUp(docker, { pointerType: "touch" });
		expect(screen.getByRole("dialog", { name: "Docker" })).toBeTruthy();

		fireEvent.pointerDown(machines, { pointerType: "mouse", button: 2 });
		fireEvent.contextMenu(machines);
		expect(screen.getByRole("dialog", { name: "Machines" })).toBeTruthy();
	});

	it("a press that ends early is a tap", () => {
		vi.useFakeTimers();
		const { props } = setup();
		const docker = within(dock()).getByRole("button", { name: "Docker" });
		fireEvent.pointerDown(docker);
		act(() => {
			vi.advanceTimersByTime(200);
		});
		fireEvent.pointerUp(docker);
		fireEvent.click(docker);
		act(() => {
			vi.advanceTimersByTime(1000);
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(props.onOpen).toHaveBeenCalledWith("builtin:docker");
	});

	it("a right click opens the same sheet", () => {
		setup();
		fireEvent.contextMenu(
			within(dock()).getByRole("button", { name: "Machines" }),
		);
		expect(within(screen.getByRole("dialog")).getByText("Open")).toBeTruthy();
	});

	it("the sheet of a pinned app offers Unpin from Dock and unpins it", async () => {
		const { props } = setup();
		fireEvent.contextMenu(
			within(dock()).getByRole("button", { name: "Assistant" }),
		);
		await userEvent.click(
			within(screen.getByRole("dialog")).getByText("Unpin from Dock"),
		);
		expect(props.onPinsChange).toHaveBeenCalledWith([]);
	});

	it("the sheet's Pin to Dock pins, Open opens, Edit Dock edits", async () => {
		const { props } = setup();
		fireEvent.contextMenu(
			within(dock()).getByRole("button", { name: "Docker" }),
		);
		await userEvent.click(
			within(screen.getByRole("dialog")).getByText("Pin to Dock"),
		);
		expect(props.onPinsChange).toHaveBeenCalledWith([
			"builtin:assistant",
			"builtin:docker",
		]);
		fireEvent.contextMenu(
			within(dock()).getByRole("button", { name: "Docker" }),
		);
		await userEvent.click(within(screen.getByRole("dialog")).getByText("Open"));
		expect(props.onOpen).toHaveBeenCalledWith("builtin:docker");
		fireEvent.contextMenu(
			within(dock()).getByRole("button", { name: "Docker" }),
		);
		await userEvent.click(
			within(screen.getByRole("dialog")).getByText("Edit Dock"),
		);
		expect(props.onEditingChange).toHaveBeenCalledWith(true);
	});

	it("with 4 slots the 4th pin is refused with a toast", async () => {
		const pins = [
			"builtin:assistant",
			"builtin:machines",
			"builtin:docker",
		] as AppRef[];
		const { props } = setup({ pins });
		fireEvent.contextMenu(
			within(dock()).getByRole("button", { name: "Terminal" }),
		);
		await userEvent.click(
			within(screen.getByRole("dialog")).getByText("Pin to Dock"),
		);
		expect(props.onPinsChange).not.toHaveBeenCalled();
		expect(
			await screen.findByText(/At most 3 apps can be pinned/),
		).toBeTruthy();
	});

	it("with 6 slots a 5th pin is accepted", async () => {
		const pins = ["assistant", "machines", "docker", "terminal"].map(
			(id) => `builtin:${id}` as AppRef,
		);
		const { props } = setup({ pins, slotCount: 6 });
		fireEvent.contextMenu(
			within(dock()).getByRole("button", { name: "Overview" }),
		);
		await userEvent.click(
			within(screen.getByRole("dialog")).getByText("Pin to Dock"),
		);
		expect(props.onPinsChange).toHaveBeenCalledWith([...pins, "builtin:home"]);
	});
});

describe("PhoneDock: Edit Dock", () => {
	it("shows pin controls and a hint; a tap pins or unpins instead of opening; Done leaves", async () => {
		const { props } = setup({ editing: true });
		expect(screen.getByText(/Tap an app to pin or unpin it/)).toBeTruthy();
		expect(labels()).toEqual([
			"Assistant",
			"Machines",
			"Docker",
			"Terminal",
			"Done",
		]);
		await userEvent.click(
			within(dock()).getByRole("button", { name: "Docker" }),
		);
		expect(props.onPinsChange).toHaveBeenCalledWith([
			"builtin:assistant",
			"builtin:docker",
		]);
		expect(props.onOpen).not.toHaveBeenCalled();
		await userEvent.click(
			within(dock()).getByRole("button", { name: "Assistant" }),
		);
		expect(props.onPinsChange).toHaveBeenLastCalledWith([]);
		await userEvent.click(within(dock()).getByRole("button", { name: "Done" }));
		expect(props.onEditingChange).toHaveBeenCalledWith(false);
	});

	it("a screen reader hears whether an app is pinned (aria-pressed), only while editing", () => {
		setup({ editing: true });
		const pressed = (name: string) =>
			within(dock()).getByRole("button", { name }).getAttribute("aria-pressed");
		expect(pressed("Assistant")).toBe("true");
		expect(pressed("Docker")).toBe("false");
	});

	it("outside Edit Dock the dock buttons open apps and are not toggles", () => {
		setup({ editing: false });
		expect(
			within(dock())
				.getByRole("button", { name: "Assistant" })
				.hasAttribute("aria-pressed"),
		).toBe(false);
	});

	it("the limit toast shows when a tap would exceed it", async () => {
		const pins = [
			"builtin:assistant",
			"builtin:machines",
			"builtin:docker",
		] as AppRef[];
		const { props } = setup({ editing: true, pins });
		await userEvent.click(
			within(dock()).getByRole("button", { name: "Terminal" }),
		);
		expect(props.onPinsChange).not.toHaveBeenCalled();
		expect(
			await screen.findByText(/At most 3 apps can be pinned/),
		).toBeTruthy();
	});
});
