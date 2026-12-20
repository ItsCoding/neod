import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HEALTH_POLL_MS, HINT_AFTER_MS, RebootOverlay } from "./RebootDialog";

const answers: (Response | Error)[] = [];
const fetchMock = vi.fn(async () => {
	const next = answers.shift() ?? new Response("ok", { status: 200 });
	if (next instanceof Error) throw next;
	return next;
});

beforeEach(() => {
	vi.useFakeTimers();
	answers.length = 0;
	fetchMock.mockClear();
	vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const tick = (times = 1) =>
	act(async () => {
		for (let i = 0; i < times; i++)
			await vi.advanceTimersByTimeAsync(HEALTH_POLL_MS);
	});

describe("reboot overlay", () => {
	it("covers the page and reloads once the host answers again after it was away", async () => {
		const reload = vi.fn();
		render(<RebootOverlay reload={reload} />);
		expect(
			screen.getByRole("alertdialog", { name: "Rebooting the host" }),
		).toBeTruthy();

		// the host still answers for a moment: that is not "back"
		await tick();
		expect(fetchMock).toHaveBeenCalledWith("/healthz", { cache: "no-store" });
		expect(reload).not.toHaveBeenCalled();

		// it goes away (no answer, then a proxy error) and the page waits
		answers.push(
			new TypeError("Failed to fetch"),
			new Response("", { status: 502 }),
		);
		await tick(2);
		expect(reload).not.toHaveBeenCalled();

		// it answers again
		answers.push(new Response("ok", { status: 200 }));
		await tick();
		expect(reload).toHaveBeenCalledTimes(1);
		// and the page does not reload twice
		await tick(2);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("says what to check after five minutes without an answer", async () => {
		render(<RebootOverlay reload={vi.fn()} />);
		answers.push(...Array.from({ length: 200 }, () => new TypeError("down")));
		expect(screen.queryByText("This is taking longer than usual")).toBeNull();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(HINT_AFTER_MS + 1000);
		});
		expect(screen.getByText("This is taking longer than usual")).toBeTruthy();
	});
});
