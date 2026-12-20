import type { FlowTickerItem } from "@neo/shared";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { isConfirmRequired } from "@/lib/errors";
import { confirmRequiredError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { DEFAULT_FILTERS } from "./filters";
import { live, NEW_DESTINATIONS, NOW, status } from "./fixtures";
import { NewDestinations } from "./NewDestinations";
import { Ticker, tickerMatches } from "./Ticker";
import { answerWithData, makeApi, renderNetwork } from "./test-utils";

const api = vi.hoisted(() => ({}) as import("./test-utils").Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const reauth = vi.hoisted(() => vi.fn());
vi.mock("@/features/auth/ConfirmDialog", () => ({
	ConfirmCancelledError: class extends Error {},
	useRetryAfterConfirm: () => async (run: () => Promise<unknown>) => {
		try {
			return await run();
		} catch (cause) {
			if (!isConfirmRequired(cause)) throw cause;
			await reauth();
			return run();
		}
	},
}));

beforeEach(() => {
	mockViewport(true);
	reauth.mockReset().mockResolvedValue(undefined);
	Object.assign(api, makeApi());
	answerWithData(api);
});

const items = (): FlowTickerItem[] => live().ticker.slice().reverse();

describe("Ticker", () => {
	it("lists the connections newest first with time, direction, name and port, owner and what happened", () => {
		render(
			<Ticker
				items={items()}
				filters={DEFAULT_FILTERS}
				conn="live"
				highlightId={null}
				onHighlight={() => {}}
			/>,
		);
		const rows = document.querySelectorAll(".nf-tick-row");
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain("macbook.lan:443");
		expect(rows[0]?.textContent).toContain("caddy · tcp · in");
		expect(rows[0]?.textContent).toContain("closed");
		expect(rows[1]?.textContent).toContain("api.github.com:443");
		expect(rows[1]?.textContent).toContain("opened");
	});

	it("follows the filters of the page", () => {
		const [closed, opened] = items() as [FlowTickerItem, FlowTickerItem];
		expect(
			tickerMatches(opened, { ...DEFAULT_FILTERS, owners: ["stack:immich"] }),
		).toBe(true);
		expect(
			tickerMatches(closed, { ...DEFAULT_FILTERS, owners: ["stack:immich"] }),
		).toBe(false);
		expect(tickerMatches(closed, { ...DEFAULT_FILTERS, dir: "out" })).toBe(
			false,
		);
		expect(tickerMatches(opened, { ...DEFAULT_FILTERS, scopes: ["lan"] })).toBe(
			false,
		);
		expect(tickerMatches(opened, { ...DEFAULT_FILTERS, q: "GITHUB" })).toBe(
			true,
		);
		expect(tickerMatches(opened, { ...DEFAULT_FILTERS, q: "gitlab" })).toBe(
			false,
		);
	});

	it("Pause freezes the list while data keeps arriving; Resume shows it", async () => {
		const user = userEvent.setup();
		const first = items();
		const props = {
			filters: DEFAULT_FILTERS,
			conn: "live" as const,
			highlightId: null,
			onHighlight: () => {},
		};
		const { rerender } = render(<Ticker items={first} {...props} />);
		await user.click(screen.getByRole("button", { name: "Pause" }));
		const newer: FlowTickerItem = {
			...first[0]!,
			ts: NOW + 5000,
			peerName: "late.example",
		};
		rerender(<Ticker items={[newer, ...first]} {...props} />);
		expect(screen.queryByText(/late\.example/)).toBeNull();
		await user.click(screen.getByRole("button", { name: "Resume" }));
		expect(screen.getByText(/late\.example/)).toBeTruthy();
	});

	it("tells the globe about a connection that arrives after the first batch", () => {
		const onEvent = vi.fn();
		const props = {
			filters: DEFAULT_FILTERS,
			conn: "live" as const,
			highlightId: null,
			onHighlight: () => {},
			onEvent,
		};
		const first = items();
		const { rerender } = render(<Ticker items={[]} {...props} />);
		rerender(<Ticker items={first} {...props} />);
		expect(onEvent).toHaveBeenCalledTimes(2);
		const fresh: FlowTickerItem = { ...first[0]!, ts: NOW + 9000 };
		act(() => rerender(<Ticker items={[fresh, ...first]} {...props} />));
		expect(onEvent).toHaveBeenCalledTimes(3);
		expect(onEvent).toHaveBeenLastCalledWith(fresh);
	});

	it("lighting a line lights the dot of its destination", async () => {
		const user = userEvent.setup();
		const onHighlight = vi.fn();
		render(
			<Ticker
				items={items()}
				filters={DEFAULT_FILTERS}
				conn="live"
				highlightId={null}
				onHighlight={onHighlight}
			/>,
		);
		await user.hover(screen.getByText("api.github.com:443"));
		expect(onHighlight).toHaveBeenLastCalledWith("140.82.121.4");
	});

	it("says what it waits for, and has no accessibility violations", async () => {
		const { container } = render(
			<Ticker
				items={[]}
				filters={DEFAULT_FILTERS}
				conn="connecting"
				highlightId={null}
				onHighlight={() => {}}
			/>,
		);
		expect(screen.getByText("Waiting for connections.")).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
	});
});

const choices = [
	{ owner: "stack:immich", label: "immich", bytes: 5 },
	{ owner: "unit:caddy", label: "caddy", bytes: 4 },
	{ owner: "vm:abc", label: "dev-host", bytes: 3 },
];

function panel(over: Partial<Parameters<typeof NewDestinations>[0]> = {}) {
	return renderNetwork(
		<NewDestinations
			items={NEW_DESTINATIONS}
			alerts={[]}
			choices={choices}
			status={status()}
			now={NOW}
			{...over}
		/>,
	);
}

describe("New destinations", () => {
	it("lists the newest destinations with their owner, basis and age", async () => {
		panel();
		const region = await screen.findByRole("complementary", {
			name: "New destinations",
		});
		expect(within(region).getByText("cdn.example.net")).toBeTruthy();
		expect(within(region).getByText("3 h ago")).toBeTruthy();
		expect(within(region).getByText("name")).toBeTruthy();
	});

	it("says nothing is new, and says it is still learning during the first day", async () => {
		panel({ items: [] });
		expect(await screen.findByText(/Nothing new lately/)).toBeTruthy();
		panel({ items: [], status: status({ learningUntil: NOW + 3_600_000 }) });
		expect(
			await screen.findByText(/still learning what is normal/),
		).toBeTruthy();
	});

	it("a Tell me switch asks for the password when the login is old, then calls setAlert", async () => {
		const user = userEvent.setup();
		api.netflows.setAlert.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ ok: true });
		panel();
		const sw = await screen.findByRole("switch", {
			name: "Tell me about new destinations for immich",
		});
		expect((sw as HTMLInputElement).checked).toBe(false);
		await user.click(sw);
		await waitFor(() => expect(reauth).toHaveBeenCalledTimes(1));
		await waitFor(() =>
			expect(api.netflows.setAlert.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.netflows.setAlert.mutate).toHaveBeenLastCalledWith({
			owner: "stack:immich",
			on: true,
		});
	});

	it("shows which owners are on, and turning one off calls setAlert with off", async () => {
		const user = userEvent.setup();
		panel({ alerts: ["unit:caddy"] });
		const sw = await screen.findByRole("switch", {
			name: "Tell me about new destinations for caddy",
		});
		expect((sw as HTMLInputElement).checked).toBe(true);
		await user.click(sw);
		await waitFor(() =>
			expect(api.netflows.setAlert.mutate).toHaveBeenCalledWith({
				owner: "unit:caddy",
				on: false,
			}),
		);
	});

	it("a gateway owner says its peers change by design, and its switch still works", async () => {
		const user = userEvent.setup();
		panel();
		await screen.findByRole("complementary", { name: "New destinations" });
		expect(screen.getByText(/peers change by design/)).toBeTruthy();
		await user.click(
			screen.getByRole("switch", {
				name: "Tell me about new destinations for caddy",
			}),
		);
		await waitFor(() =>
			expect(api.netflows.setAlert.mutate).toHaveBeenCalled(),
		);
		// immich is not a gateway: exactly one note
		expect(screen.getAllByText(/peers change by design/)).toHaveLength(1);
	});

	it("a VM's switch is off-limits while br_netfilter is off", async () => {
		panel({
			status: status({
				prereq: {
					brNetfilter: false,
					acct: true,
					timestamp: true,
					packages: true,
					units: true,
				},
			}),
		});
		const sw = await screen.findByRole("switch", {
			name: "Tell me about new destinations for dev-host",
		});
		expect((sw as HTMLInputElement).disabled).toBe(true);
		expect(
			screen.getByText(/Machine traffic isn't visible, so nothing can be new/),
		).toBeTruthy();
	});

	it("Dismiss calls dismissNew for that owner and key", async () => {
		const user = userEvent.setup();
		panel();
		await user.click(
			await screen.findByRole("button", {
				name: "Dismiss cdn.example.net for immich",
			}),
		);
		await waitFor(() =>
			expect(api.netflows.dismissNew.mutate).toHaveBeenCalledWith({
				owner: "stack:immich",
				key: "cdn.example.net",
			}),
		);
	});

	it("has no accessibility violations", async () => {
		const { container } = panel({ alerts: ["unit:caddy"] });
		await screen.findByRole("complementary", { name: "New destinations" });
		expect((await axe(container)).violations).toEqual([]);
	});
});
