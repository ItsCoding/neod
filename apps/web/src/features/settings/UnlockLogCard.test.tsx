import type { StateLockStatus, UnlockAttemptView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UnlockLogCard } from "./UnlockLogCard";

const api = vi.hoisted(() => ({
	statelock: {
		status: { query: vi.fn() },
		attempts: { query: vi.fn() },
		dismissFailures: { mutate: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const T0 = Date.UTC(2026, 10, 26, 12);
const row = (
	id: number,
	result: UnlockAttemptView["result"],
	source = "10.0.0.9",
): UnlockAttemptView => ({ id, at: T0 - id * 1000, source, result });

function renderCard() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<UnlockLogCard />
		</QueryClientProvider>,
	);
}

const status = (s: Partial<StateLockStatus>): StateLockStatus => ({
	configured: true,
	lastUnlock: null,
	failedSinceLast: 0,
	...s,
});

beforeEach(() => {
	for (const fn of [
		api.statelock.status.query,
		api.statelock.attempts.query,
		api.statelock.dismissFailures.mutate,
	])
		fn.mockReset();
	api.statelock.attempts.query.mockResolvedValue([]);
});

describe("UnlockLogCard", () => {
	it("shows nothing at all on a host without the state lock, and does not even ask for the log", async () => {
		api.statelock.status.query.mockResolvedValue(status({ configured: false }));
		const { container } = renderCard();
		await waitFor(() => expect(api.statelock.status.query).toHaveBeenCalled());
		expect(container.innerHTML).toBe("");
		expect(api.statelock.attempts.query).not.toHaveBeenCalled();
	});

	it("shows nothing when the status cannot be read", async () => {
		api.statelock.status.query.mockRejectedValue(new Error("boom"));
		const { container } = renderCard();
		await waitFor(() => expect(api.statelock.status.query).toHaveBeenCalled());
		expect(container.innerHTML).toBe("");
	});

	it("lists the attempts with their result and where they came from", async () => {
		api.statelock.status.query.mockResolvedValue(
			status({ lastUnlock: { at: T0, source: "console" } }),
		);
		api.statelock.attempts.query.mockResolvedValue([
			row(3, "wrong", "192.168.1.20"),
			row(2, "opened", "ssh:10.0.0.5"),
			row(1, "opened", "console"),
		]);
		renderCard();
		expect(await screen.findByText("Unlock log")).toBeTruthy();
		expect(await screen.findAllByText("Wrong password")).not.toHaveLength(0);
		expect(screen.getAllByText("Unlocked").length).toBeGreaterThan(0);
		expect(screen.getAllByText(/SSH from 10\.0\.0\.5/).length).toBeGreaterThan(
			0,
		);
		expect(screen.getAllByText(/the console/).length).toBeGreaterThan(0);
		expect(screen.getByText(/last unlocked/)).toBeTruthy();
		// no failed tries: no dismiss button
		expect(screen.queryByRole("button", { name: /Dismiss/ })).toBeNull();
	});

	it("names a try that the unlock environment refused because of too many wrong ones", async () => {
		api.statelock.status.query.mockResolvedValue(status({}));
		api.statelock.attempts.query.mockResolvedValue([
			row(2, "rate-limited", "192.168.1.20"),
			row(1, "wrong", "192.168.1.20"),
		]);
		renderCard();
		expect(await screen.findByText("Too many tries")).toBeTruthy();
	});

	it("failed tries show a notice with a dismiss button that clears it", async () => {
		api.statelock.status.query.mockResolvedValue(
			status({ failedSinceLast: 2 }),
		);
		api.statelock.attempts.query.mockResolvedValue([
			row(2, "wrong"),
			row(1, "wrong"),
		]);
		api.statelock.dismissFailures.mutate.mockResolvedValue({ ok: true });
		renderCard();
		expect(await screen.findByText(/2 failed unlock tries/)).toBeTruthy();
		api.statelock.status.query.mockResolvedValue(
			status({ failedSinceLast: 0 }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: /Dismiss the notice/ }),
		);
		await waitFor(() =>
			expect(api.statelock.dismissFailures.mutate).toHaveBeenCalledTimes(1),
		);
		await waitFor(() =>
			expect(screen.queryByText(/2 failed unlock tries/)).toBeNull(),
		);
	});

	it("a full page offers 'Show older' and asks for the page before the last row", async () => {
		api.statelock.status.query.mockResolvedValue(status({}));
		const page = Array.from({ length: 25 }, (_, i) => row(100 - i, "opened"));
		api.statelock.attempts.query.mockResolvedValueOnce(page);
		api.statelock.attempts.query.mockResolvedValueOnce([row(70, "wrong")]);
		renderCard();
		const more = await screen.findByRole("button", { name: "Show older" });
		await userEvent.click(more);
		await waitFor(() =>
			expect(api.statelock.attempts.query).toHaveBeenLastCalledWith({
				limit: 25,
				before: 76,
			}),
		);
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Show older" })).toBeNull(),
		);
	});

	it("an empty log says so", async () => {
		api.statelock.status.query.mockResolvedValue(status({}));
		renderCard();
		expect(await screen.findByText("Nothing logged yet")).toBeTruthy();
	});
});
