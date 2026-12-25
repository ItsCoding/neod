import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	fireEvent,
	render,
	renderHook,
	screen,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, TouchEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSwipeBetween } from "./PhoneChrome";
import { SessionSwitcher } from "./SessionSwitcher";
import { DEVICE, session } from "./test-socket";

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: { targets: { list: { query: async () => [] } } },
	},
}));
vi.mock("./useTerminalWindow", () => ({
	useTerminalWindow: () => ({ href: (path: string) => path }),
}));
vi.mock("@/components/shell/nav", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/components/shell/nav")>()),
	NavLink: ({ href, ...props }: ComponentProps<"a">) => (
		<a href={href} {...props} />
	),
}));

const A = "aaaaaaaaaa";
const B = "bbbbbbbbbb";
const C = "cccccccccc";
const D = "dddddddddd";
const SESSIONS = [
	session({ id: A, name: "alpha" }),
	session({ id: B, name: "beta" }),
	session({ id: C, name: "gamma", state: "ended", controller: null }),
	session({ id: D, name: "delta" }),
];

function renderSheet() {
	const props = {
		open: true,
		onOpenChange: vi.fn(),
		currentId: A,
		sessions: SESSIONS,
		tabs: [A, B, C],
		device: DEVICE,
		onOpen: vi.fn(),
		onClose: vi.fn(),
		onReorder: vi.fn(),
	};
	render(
		<QueryClientProvider client={new QueryClient()}>
			<SessionSwitcher {...props} />
		</QueryClientProvider>,
	);
	return props;
}

const openList = () => screen.getByRole("list", { name: "Open sessions" });
const handle = (name: string) =>
	screen.getByRole("button", { name: new RegExp(`^Move ${name}`) });
const at = (clientX: number, clientY = 20) => ({
	pointerId: 1,
	pointerType: "touch",
	button: 0,
	clientX,
	clientY,
});

describe("the phone's sheet of open sessions", () => {
	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
	});
	afterEach(() => vi.useRealTimers());

	it("lists the open ones in their order, then every other session", () => {
		renderSheet();
		expect(
			within(openList())
				.getAllByRole("listitem")
				.map((li) => li.querySelector("b")?.textContent),
		).toEqual(["alpha", "beta", "gamma"]);
		expect(
			within(screen.getByRole("list", { name: "Other sessions" })).getByText(
				"delta",
			),
		).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "New session" }).getAttribute("href"),
		).toBe("/terminal/new");
		expect(
			screen.getByRole("link", { name: "Start screen" }).getAttribute("href"),
		).toBe("/terminal/sessions");
	});

	it("a swipe to the left closes, with the sheet out of the way of the question", () => {
		const props = renderSheet();
		const row = within(openList()).getByText("beta").closest("button");
		if (!row) throw new Error("no row");
		fireEvent.pointerDown(row, at(300));
		fireEvent.pointerMove(row, at(180));
		fireEvent.pointerUp(row, at(180));
		fireEvent.click(row);
		expect(props.onClose).toHaveBeenCalledWith(B);
		expect(props.onOpenChange).toHaveBeenCalledWith(false);
		// the click that ends the swipe opens nothing
		expect(props.onOpen).not.toHaveBeenCalled();
	});

	it("a short swipe does nothing, and a tap opens", () => {
		const props = renderSheet();
		const row = within(openList()).getByText("beta").closest("button");
		if (!row) throw new Error("no row");
		fireEvent.pointerDown(row, at(300));
		fireEvent.pointerUp(row, at(270));
		expect(props.onClose).not.toHaveBeenCalled();
		fireEvent.pointerDown(row, at(300));
		fireEvent.pointerUp(row, at(300));
		fireEvent.click(row);
		expect(props.onOpen).toHaveBeenCalledWith(B);
	});

	it("an ended tab goes and the sheet stays", async () => {
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		const props = renderSheet();
		await user.click(screen.getByRole("button", { name: "Close gamma" }));
		expect(props.onClose).toHaveBeenCalledWith(C);
		expect(props.onOpenChange).not.toHaveBeenCalled();
	});

	it("reorders with the arrow keys on the handle", () => {
		const props = renderSheet();
		fireEvent.keyDown(handle("beta"), { key: "ArrowUp" });
		expect(props.onReorder).toHaveBeenLastCalledWith(B, A);
		fireEvent.keyDown(handle("beta"), { key: "ArrowDown" });
		expect(props.onReorder).toHaveBeenLastCalledWith(B, null);
		props.onReorder.mockClear();
		fireEvent.keyDown(handle("alpha"), { key: "ArrowUp" });
		expect(props.onReorder).not.toHaveBeenCalled();
	});

	it("drags only after the handle was held", () => {
		const props = renderSheet();
		fireEvent.pointerDown(handle("alpha"), at(20, 20));
		fireEvent.pointerMove(handle("alpha"), at(20, 90));
		fireEvent.pointerUp(handle("alpha"), at(20, 90));
		expect(props.onReorder).not.toHaveBeenCalled();
		fireEvent.pointerDown(handle("alpha"), at(20, 20));
		act(() => {
			vi.advanceTimersByTime(300);
		});
		fireEvent.pointerMove(handle("alpha"), at(20, 90));
		fireEvent.pointerUp(handle("alpha"), at(20, 90));
		// every row measures zero here: the dragged one ends below all others
		expect(props.onReorder).toHaveBeenCalledWith(A, null);
	});
});

describe("a swipe across the phone's header", () => {
	const swipe = (current: string, dx: number, dy = 0) => {
		const onOpen = vi.fn();
		const { result } = renderHook(() =>
			useSwipeBetween([A, B, C], current, onOpen),
		);
		const target = document.body;
		const touch = (x: number, y: number) => ({ clientX: x, clientY: y });
		const event = (list: object) =>
			({
				...list,
				target,
				currentTarget: target,
			}) as unknown as TouchEvent<HTMLElement>;
		result.current.onTouchStart(event({ touches: [touch(200, 10)] }));
		result.current.onTouchEnd(
			event({ changedTouches: [touch(200 + dx, 10 + dy)] }),
		);
		return onOpen;
	};

	it("goes to the next session to the left and the one before to the right", () => {
		expect(swipe(B, -120)).toHaveBeenCalledWith(C);
		expect(swipe(B, 120)).toHaveBeenCalledWith(A);
	});

	it("stops at the ends and ignores a short or a steep one", () => {
		expect(swipe(C, -120)).not.toHaveBeenCalled();
		expect(swipe(A, 120)).not.toHaveBeenCalled();
		expect(swipe(B, -30)).not.toHaveBeenCalled();
		expect(swipe(B, -90, 80)).not.toHaveBeenCalled();
	});
});
