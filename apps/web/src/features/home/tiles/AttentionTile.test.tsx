import type { AttentionItem } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setCover } from "@/lib/signed-out";
import { attentionTile } from "./AttentionTile";
import { type HomeData, HomeDataContext } from "./home-data";

const mocks = vi.hoisted(() => ({ features: vi.fn(), attention: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		attention: {
			list: { query: mocks.attention },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));

vi.mock("@/components/shell/nav", () => ({
	NavLink: (props: {
		href: string;
		children?: ReactNode;
		"aria-label"?: string;
	}) => (
		<a href={props.href} aria-label={props["aria-label"]}>
			{props.children}
		</a>
	),
}));

const item = (n: number): AttentionItem => ({
	id: `machine-crashed:vm${n}`,
	level: n === 0 ? "error" : "warn",
	title: `vm${n} crashed`,
	detail: "It stopped by itself.",
	href: `/machines/vm${n}`,
});

function draw(conn: HomeData["conn"] = "live") {
	const Tile = attentionTile.component;
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<HomeDataContext.Provider value={{ conn } as HomeData}>
				<Tile size="row" config={undefined} editing={false} />
			</HomeDataContext.Provider>
		</QueryClientProvider>,
	);
	return client;
}

beforeEach(() => {
	setCover(null);
	mocks.features.mockReset().mockResolvedValue(["home", "machines"]);
	mocks.attention.mockReset().mockResolvedValue([]);
});

describe("Needs attention tile", () => {
	it("starts across the grid, one or two rows high, and opens no page of its own", () => {
		expect(attentionTile.defaultSize).toBe("row");
		expect(attentionTile.sizes).toEqual(["row", "2x1", "2x2"]);
		expect(attentionTile.open(undefined)).toBeNull();
		expect(attentionTile.feature).toBeUndefined();
	});

	it("names itself, counts what is open and lists every item", async () => {
		mocks.attention.mockResolvedValue([0, 1, 2, 3, 4].map(item));
		draw();
		expect(await screen.findByText("5 open")).toBeTruthy();
		expect(screen.getByText("Needs attention")).toBeTruthy();
		expect(screen.getAllByRole("listitem")).toHaveLength(5);
		expect(screen.getByRole("link", { name: "Open vm0 crashed" })).toBeTruthy();
	});

	it("says in one line that nothing needs attention", async () => {
		draw();
		expect(await screen.findByText("Nothing needs attention")).toBeTruthy();
		expect(screen.queryByText("Needs attention")).toBeNull();
		expect(screen.queryByRole("list")).toBeNull();
	});

	it("does not say all is well before the list is read, or when it cannot be read", async () => {
		mocks.attention.mockImplementation(() => new Promise(() => {}));
		draw();
		expect(await screen.findByText("Checking…")).toBeTruthy();
		expect(screen.queryByText("Nothing needs attention")).toBeNull();
	});

	it("says that the list could not be read", async () => {
		mocks.attention.mockRejectedValue(new Error("boom"));
		draw();
		expect(
			await screen.findByText("Could not check what needs attention"),
		).toBeTruthy();
	});

	it.each(["reconnecting", "refused"] as const)(
		"does not say all is well while the page is %s",
		async (conn) => {
			draw(conn);
			const words = await screen.findByText("Not connected");
			expect(screen.queryByText("Nothing needs attention")).toBeNull();
			expect(words.closest("p")?.className).not.toContain("is-ok");
		},
	);

	it("says it is checking during the first connect, and only after a while that there is none", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			draw("connecting");
			await act(() => vi.advanceTimersByTimeAsync(1000));
			const words = screen.getByText("Checking…");
			expect(words.closest("p")?.className).not.toContain("is-ok");
			expect(screen.queryByText("Not connected")).toBeNull();
			expect(screen.queryByText("Nothing needs attention")).toBeNull();
			await act(() => vi.advanceTimersByTimeAsync(5000));
			expect(screen.getByText("Not connected")).toBeTruthy();
			expect(screen.queryByText("Nothing needs attention")).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the items it knows while the page is not connected", async () => {
		mocks.attention.mockResolvedValue([item(0)]);
		draw("reconnecting");
		expect(await screen.findByText("vm0 crashed")).toBeTruthy();
		expect(screen.queryByText("Not connected")).toBeNull();
	});

	it("does not say all is well after the list could not be read again", async () => {
		const client = draw();
		await screen.findByText("Nothing needs attention");
		mocks.attention.mockRejectedValue(new Error("boom"));
		await act(() => client.refetchQueries());
		expect(
			await screen.findByText("Could not check what needs attention"),
		).toBeTruthy();
	});

	it("shows no item behind the sign-in", async () => {
		mocks.attention.mockResolvedValue([item(0)]);
		setCover("signed-out");
		draw();
		expect(await screen.findByText("Signed out")).toBeTruthy();
		expect(screen.queryByText("vm0 crashed")).toBeNull();
	});
});
