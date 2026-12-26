import type { BrowserApproval } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserApprovalsCard } from "./BrowserApprovalsCard";

const mocks = vi.hoisted(() => ({ history: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: { approvals: { history: { query: mocks.history } } },
}));

const line = (
	id: string,
	over: Partial<BrowserApproval> = {},
): BrowserApproval => ({
	id,
	browser: `Browser ${id}`,
	network: "lan",
	address: "192.168.1.42",
	method: "password",
	createdAt: Date.UTC(2026, 11, 23, 18, 40),
	outcome: "approved",
	answeredBy: { via: "device", device: "Safari on iOS" },
	answeredAt: Date.UTC(2026, 11, 23, 18, 41),
	...over,
});

const show = () =>
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<BrowserApprovalsCard />
		</QueryClientProvider>,
	);
const rowOf = (id: string) => {
	const cell = screen.getByText(`Browser ${id}`);
	return (cell.closest("tr, li") ?? cell.parentElement)?.textContent ?? "";
};

beforeEach(() => {
	mocks.history.mockReset();
});

describe("browser approvals", () => {
	it("says what happened to each and who answered", async () => {
		mocks.history.mockResolvedValue([
			line("a"),
			line("b", { outcome: "refused" }),
			line("c", { outcome: "expired", answeredBy: null }),
			line("d", { outcome: "too-many" }),
			line("e", { answeredBy: { via: "button", device: null } }),
			line("f", {
				network: "tailscale",
				answeredBy: { via: "cli", device: null },
			}),
			line("g", { outcome: "unused" }),
			line("h", { outcome: "waiting", answeredBy: null }),
		]);
		show();
		await screen.findByText("Browser a");
		for (const [id, words] of [
			["a", ["Approved", "Safari on iOS", "Home network", "192.168.1.42"]],
			["b", ["Refused, not you"]],
			["c", ["Ran out", "No one"]],
			["d", ["3 wrong codes"]],
			["e", ["Power button"]],
			["f", ["Command on the server", "Tailscale"]],
			["g", ["Approved, not used"]],
			["h", ["Waiting", "No one yet"]],
		] as const)
			for (const word of words) expect(rowOf(id), id).toContain(word);
	});

	it("gives who answered a line of its own on a phone, where a long line is cut", async () => {
		vi.stubGlobal("matchMedia", () => ({
			matches: false,
			addEventListener: () => {},
			removeEventListener: () => {},
		}));
		mocks.history.mockResolvedValue([
			line("a"),
			line("c", { outcome: "expired", answeredBy: null }),
			line("e", { answeredBy: { via: "button", device: null } }),
			line("f", { answeredBy: { via: "cli", device: null } }),
			line("g", { answeredBy: { via: "device", device: null } }),
		]);
		show();
		await screen.findByText("Browser a");
		expect(screen.getByText("By Safari on iOS")).toBeTruthy();
		expect(screen.getByText("No one answered")).toBeTruthy();
		// inside the sentence no capital: a device keeps its own name
		expect(screen.getByText("By the power button")).toBeTruthy();
		expect(screen.getByText("By the command on the server")).toBeTruthy();
		expect(screen.getByText("By a device that was removed")).toBeTruthy();
		// from which address it asked is what the list is looked at for, beside who answered: a line of its own, a long one
		// would be cut off behind the time and the network
		expect(screen.getAllByText("192.168.1.42")).toHaveLength(5);
		vi.unstubAllGlobals();
	});

	it("says so while nothing was ever asked", async () => {
		mocks.history.mockResolvedValue([]);
		show();
		expect(await screen.findByText("Nothing asked yet")).toBeTruthy();
	});

	it("says when the list cannot be read", async () => {
		mocks.history.mockRejectedValue(new Error("Not from this network."));
		show();
		expect(await screen.findByText("Not from this network.")).toBeTruthy();
	});
});
