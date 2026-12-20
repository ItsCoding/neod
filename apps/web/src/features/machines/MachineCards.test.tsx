import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { mockViewport } from "@/test/media";
import { MachineCards } from "./MachineCards";
import { DEBIAN, HAOS, machine } from "./test-fixtures";

const mocks = vi.hoisted(() => ({ statsLive: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: { statsLive: { subscribe: mocks.statsLive } },
	},
}));

type Observer = { onData: (event: unknown) => void };
let observer: Observer | undefined;

beforeEach(() => {
	observer = undefined;
	mocks.statsLive
		.mockReset()
		.mockImplementation((_input: unknown, next: Observer) => {
			observer = next;
			return { unsubscribe: () => {} };
		});
	mockViewport(false);
});

async function renderCards(
	rows = [DEBIAN, HAOS],
	request: (m: unknown, a: string) => void = () => {},
) {
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<MachineCards
					rows={rows}
					now={Date.UTC(2026, 9, 30, 10, 0, 0)}
					request={request}
				/>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	await act(async () => {
		render(<RouterProvider router={router} />);
	});
}

describe("MachineCards (P-99)", () => {
	it("a running machine has its quick power button, Shut down, and a stopped one Start", async () => {
		const request = vi.fn();
		await renderCards([DEBIAN, HAOS], request);
		const user = userEvent.setup();
		await user.click(
			screen.getByRole("button", { name: `Shut down ${DEBIAN.name}` }),
		);
		expect(request).toHaveBeenCalledWith(DEBIAN, "shutdown");
		await user.click(screen.getByRole("button", { name: "Start" }));
		expect(request).toHaveBeenCalledWith(HAOS, "start");
	});

	it("a paused machine offers Resume", async () => {
		const request = vi.fn();
		await renderCards([machine({ name: "p1", state: "paused" })], request);
		await userEvent.click(screen.getByRole("button", { name: "Resume" }));
		expect(request).toHaveBeenCalledWith(
			expect.objectContaining({ name: "p1" }),
			"resume",
		);
	});

	it("a running machine keeps its Console link", async () => {
		await renderCards([DEBIAN]);
		expect(screen.getByRole("link", { name: "Console" })).toBeTruthy();
	});

	it("shows no sparkline until there are samples, only the figure", async () => {
		await renderCards([DEBIAN]);
		const card = screen.getByRole("article");
		expect(within(card).queryByRole("img", { name: /CPU of/ })).toBeNull();
		expect(card.querySelector(".chart")).toBeNull();
		expect(within(card).getByText("12% CPU")).toBeTruthy();
	});

	it("draws the sparkline once the samples arrive", async () => {
		await renderCards([DEBIAN]);
		act(() => {
			observer?.onData({
				kind: "snapshot",
				points: [{ cpuPercent: 5 }, { cpuPercent: 12 }, { cpuPercent: 9 }],
			});
		});
		const card = screen.getByRole("article");
		expect(card.querySelector(".chart")).not.toBeNull();
		expect(within(card).getByText("12% CPU")).toBeTruthy();
	});
});
