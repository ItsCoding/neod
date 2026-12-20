import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { resetConsoleSlots } from "@/features/machines/console/console-slots";
import {
	FakeRfb,
	FakeVncSocket,
	stubSocket,
} from "@/features/machines/console/test-vnc";
import type { ConsoleSlotContext } from "./AssistantPage";
import { ConsolePane } from "./ConsolePane";
import type { ControlMode } from "./console-control";
import { EMPTY_RUN_VIEW, type RunView } from "./run-view";

// The pane around the real console component with a fake noVNC: what the owner's keyboard may reach, the ticket per connection,
// and the overlay of the Assistant's last action on the live screen.

const mocks = vi.hoisted(() => ({ ticket: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: { console: { ticket: { mutate: mocks.ticket } } },
		auth: { confirm: { mutate: vi.fn() } },
		totp: { status: { query: vi.fn() } },
	},
}));
vi.mock("@novnc/novnc", async () => {
	const { rfbModule } = await import("@/features/machines/console/test-vnc");
	return rfbModule();
});

let issued = 0;
beforeEach(() => {
	issued = 0;
	FakeVncSocket.reset();
	FakeRfb.reset();
	resetConsoleSlots();
	stubSocket();
	mocks.ticket.mockImplementation(({ name }: { name: string }) => {
		issued += 1;
		const ticket = String(issued).padStart(43, "A");
		return Promise.resolve({
			ticket,
			expiresAt: Date.now() + 30_000,
			url: `/ws/console/${name}?ticket=${ticket}`,
		});
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

const context = (
	over: Partial<ConsoleSlotContext> = {},
): ConsoleSlotContext => ({
	chatId: "c1",
	machine: "web01",
	state: "running",
	mode: "driving",
	run: EMPTY_RUN_VIEW,
	phone: false,
	takeOver: async () => true,
	handBack: async () => true,
	stop: () => {},
	close: () => {},
	...over,
});

function tree(ctx: ConsoleSlotContext, client: QueryClient) {
	return (
		<QueryClientProvider client={client}>
			<ConfirmProvider>
				<ConsolePane {...ctx} />
			</ConfirmProvider>
		</QueryClientProvider>
	);
}

function mount(ctx: ConsoleSlotContext) {
	const client = new QueryClient();
	const view = render(tree(ctx, client));
	return {
		...view,
		update: (next: ConsoleSlotContext) => view.rerender(tree(next, client)),
	};
}

const connected = async () => {
	await waitFor(() => expect(FakeRfb.instances.length).toBeGreaterThan(0));
	act(() => {
		FakeVncSocket.last.open();
		FakeRfb.last.connect();
	});
};

describe("the view-only flag follows who holds the console", () => {
	it("is on while the Assistant drives, off while the owner holds control, on again at once when handed back", async () => {
		const view = mount(context({ mode: "driving" }));
		await connected();
		expect(FakeRfb.last.viewOnly).toBe(true);

		view.update(context({ state: "paused", mode: "owner" }));
		await waitFor(() => expect(FakeRfb.last.viewOnly).toBe(false));

		// Hand back asked, the run has not continued yet: input is off already
		view.update(context({ state: "paused", mode: "handing-back" }));
		await waitFor(() => expect(FakeRfb.last.viewOnly).toBe(true));

		view.update(context({ state: "running", mode: "driving" }));
		expect(FakeRfb.last.viewOnly).toBe(true);
	});

	it("is on for a take over that is asked but not yet answered, and when no run is active", async () => {
		const view = mount(context({ mode: "pausing" }));
		await connected();
		expect(FakeRfb.last.viewOnly).toBe(true);
		view.update(context({ state: "idle", mode: "idle" }));
		expect(FakeRfb.last.viewOnly).toBe(true);
	});

	it("starts connecting view only (the flag is set before the first frame)", async () => {
		mount(context({ state: "paused", mode: "owner" }));
		await waitFor(() => expect(FakeRfb.instances).toHaveLength(1));
		expect(FakeRfb.last.viewOnly).toBe(false);
	});

	it("never reconnects when control changes hands (one ticket, one connection)", async () => {
		const view = mount(context({ mode: "driving" }));
		await connected();
		for (const mode of [
			"pausing",
			"owner",
			"handing-back",
			"driving",
		] as ControlMode[])
			view.update(context({ mode }));
		expect(mocks.ticket).toHaveBeenCalledTimes(1);
		expect(FakeRfb.instances).toHaveLength(1);
	});

	it("sends keys to the machine only while the owner holds control", async () => {
		const view = mount(context({ mode: "driving" }));
		await connected();
		const cad = screen.getByRole("button", { name: /Ctrl\+Alt\+Del/ });
		expect((cad as HTMLButtonElement).disabled).toBe(true);
		view.update(context({ state: "paused", mode: "owner" }));
		await waitFor(() =>
			expect(
				(
					screen.getByRole("button", {
						name: /Ctrl\+Alt\+Del/,
					}) as HTMLButtonElement
				).disabled,
			).toBe(false),
		);
	});
});

describe("the connection", () => {
	it("asks for a new ticket on every reconnect", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		mount(context());
		await connected();
		expect(mocks.ticket).toHaveBeenCalledTimes(1);
		act(() => FakeVncSocket.last.serverClose(1006));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1100);
		});
		await waitFor(() => expect(mocks.ticket).toHaveBeenCalledTimes(2));
		expect(FakeVncSocket.instances).toHaveLength(2);
		expect(FakeVncSocket.last.url).toContain(`ticket=${"2".padStart(43, "A")}`);
	});

	it("follows the machine the run works on (machine_use): a new connection for the new machine", async () => {
		const view = mount(context({ machine: "web01" }));
		await connected();
		expect(FakeVncSocket.last.url).toContain("/ws/console/web01?");
		view.update(context({ machine: "db01" }));
		await waitFor(() => expect(FakeVncSocket.instances).toHaveLength(2));
		expect(FakeVncSocket.last.url).toContain("/ws/console/db01?");
	});

	it("shows no screen and opens no connection while the run has no machine", () => {
		mount(context({ machine: null, run: EMPTY_RUN_VIEW }));
		expect(mocks.ticket).not.toHaveBeenCalled();
		expect(screen.getByText("No machine in this run yet")).toBeTruthy();
	});
});

describe("the overlay", () => {
	const action = (over: Partial<NonNullable<RunView["lastAction"]>> = {}) => ({
		...EMPTY_RUN_VIEW,
		machine: "web01",
		lastAction: {
			machine: "web01",
			kind: "click",
			x: 640,
			y: 360,
			label: "Click Continue",
			at: 1,
			...over,
		},
	});

	beforeEach(() => {
		// jsdom lays nothing out: the pane is 640 x 360 and there is no canvas yet, so the screen is taken to fill it
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
			left: 0,
			top: 0,
			right: 640,
			bottom: 360,
			width: 640,
			height: 360,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		});
	});

	it("draws the ring at the mapped place and the last action while the Assistant drives", async () => {
		const { container } = mount(context({ run: action() }));
		await waitFor(() =>
			expect(container.querySelector(".asst-con-mk")).not.toBeNull(),
		);
		const marker = container.querySelector<HTMLElement>(".asst-con-mk");
		// (640, 360) of the 1280x720 virtual screen is the middle of a 640 x 360 pane
		expect(marker?.style.transform).toBe("translate(320px, 180px)");
		expect(screen.getAllByText("Click Continue").length).toBeGreaterThan(0);
	});

	it("draws no marker and no last action once the run is over, though the stream's last action is still known", () => {
		const { container } = mount(
			context({ state: "done", mode: "idle", run: action() }),
		);
		expect(container.querySelector(".asst-con-mk")).toBeNull();
		expect(container.querySelector(".asst-con-foot")).toBeNull();
		expect(screen.queryByText("Click Continue")).toBeNull();
	});

	it("draws nothing for an action on another machine", () => {
		const { container } = mount(
			context({ machine: "db01", run: action({ machine: "web01" }) }),
		);
		expect(container.querySelector(".asst-con-mk")).toBeNull();
	});

	it("dims the ring while the owner holds control", async () => {
		const { container } = mount(
			context({ state: "paused", mode: "owner", run: action() }),
		);
		await waitFor(() =>
			expect(container.querySelector(".asst-con-mk.is-dim")).not.toBeNull(),
		);
	});
});

describe("the strip and the buttons", () => {
	it("says who holds the console, from the one mode", () => {
		const view = mount(context({ mode: "driving" }));
		expect(screen.getByText("Assistant is driving")).toBeTruthy();
		view.update(context({ state: "paused", mode: "owner" }));
		expect(screen.getByText("You have control")).toBeTruthy();
		view.update(context({ state: "idle", mode: "idle" }));
		expect(screen.getByText("No run is active")).toBeTruthy();
	});

	it("offers Take over, Hand back and Stop in the sheet on the phone and calls the page's own actions", async () => {
		const takeOver = vi.fn(async () => true);
		const handBack = vi.fn(async () => true);
		const stop = vi.fn();
		const view = mount(context({ phone: true, takeOver, handBack, stop }));
		screen.getByRole("button", { name: "Take over" }).click();
		expect(takeOver).toHaveBeenCalledTimes(1);
		screen.getByRole("button", { name: "Stop" }).click();
		expect(stop).toHaveBeenCalledTimes(1);
		view.update(
			context({
				phone: true,
				state: "paused",
				mode: "owner",
				takeOver,
				handBack,
				stop,
			}),
		);
		screen.getByRole("button", { name: "Hand back" }).click();
		expect(handBack).toHaveBeenCalledTimes(1);
		expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
	});

	it("leaves the buttons to the page's header on a wide screen (one header)", () => {
		mount(context({ phone: false }));
		expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
	});
});
