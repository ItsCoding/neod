import type { Machine } from "@neo/shared";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PendingOp, SHUTDOWN_NOTICE_MS } from "./ShutdownWait";

type Row = Pick<Machine, "name" | "busy">;
const shutting: Row = {
	name: "dev-01",
	busy: { op: "shutdown", since: 1 },
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const wait = (ms: number) =>
	act(() => {
		vi.advanceTimersByTime(ms);
	});

describe("PendingOp", () => {
	test("shows the spinner for 60 s of a pending shutdown, then the notice", () => {
		render(<PendingOp machine={shutting} request={vi.fn()} />);
		expect(SHUTDOWN_NOTICE_MS).toBe(60_000);
		expect(screen.getByRole("button", { name: /shutting down/i })).toBeTruthy();
		wait(SHUTDOWN_NOTICE_MS - 1);
		expect(screen.queryByText("dev-01 did not shut down.")).toBeNull();
		wait(1);
		expect(screen.getByText("dev-01 did not shut down.")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /shutting down/i })).toBeNull();
	});

	test("Force off asks for the force off dialog of the page", () => {
		const request = vi.fn();
		render(<PendingOp machine={shutting} request={request} />);
		wait(SHUTDOWN_NOTICE_MS);
		fireEvent.click(screen.getByRole("button", { name: "Force off" }));
		expect(request).toHaveBeenCalledWith(shutting, "forceOff");
	});

	test("Keep waiting hides the notice and asks again after another 60 s", () => {
		const request = vi.fn();
		render(<PendingOp machine={shutting} request={request} />);
		wait(SHUTDOWN_NOTICE_MS);
		fireEvent.click(screen.getByRole("button", { name: "Keep waiting" }));
		expect(screen.queryByText("dev-01 did not shut down.")).toBeNull();
		expect(screen.getByRole("button", { name: /shutting down/i })).toBeTruthy();
		wait(SHUTDOWN_NOTICE_MS - 1);
		expect(screen.queryByText("dev-01 did not shut down.")).toBeNull();
		wait(1);
		expect(screen.getByText("dev-01 did not shut down.")).toBeTruthy();
		expect(request).not.toHaveBeenCalled();
	});

	test("only a shutdown gets the notice: a start that takes long keeps its spinner", () => {
		render(
			<PendingOp
				machine={{ name: "dev-01", busy: { op: "start", since: 1 } }}
				request={vi.fn()}
			/>,
		);
		wait(SHUTDOWN_NOTICE_MS * 3);
		expect(screen.getByRole("button", { name: /starting/i })).toBeTruthy();
		expect(screen.queryByText(/did not shut down/)).toBeNull();
	});

	test("the notice goes away when the shutdown ends", () => {
		const { rerender } = render(
			<PendingOp machine={shutting} request={vi.fn()} />,
		);
		wait(SHUTDOWN_NOTICE_MS);
		expect(screen.getByText("dev-01 did not shut down.")).toBeTruthy();
		rerender(
			<PendingOp machine={{ name: "dev-01", busy: null }} request={vi.fn()} />,
		);
		expect(screen.queryByText(/did not shut down/)).toBeNull();
	});

	test("a second shutdown starts a new 60 s", () => {
		const { rerender } = render(
			<PendingOp machine={shutting} request={vi.fn()} />,
		);
		wait(SHUTDOWN_NOTICE_MS);
		rerender(
			<PendingOp machine={{ name: "dev-01", busy: null }} request={vi.fn()} />,
		);
		rerender(<PendingOp machine={shutting} request={vi.fn()} />);
		wait(SHUTDOWN_NOTICE_MS - 1);
		expect(screen.queryByText(/did not shut down/)).toBeNull();
		wait(1);
		expect(screen.getByText("dev-01 did not shut down.")).toBeTruthy();
	});
});
