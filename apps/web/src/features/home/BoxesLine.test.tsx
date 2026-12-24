import type { BoxView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BoxesLine } from "./BoxesLine";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	boxes: { list: { query: vi.fn() } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// What this session's network allows (the provider is not mounted in this test): no levels = nothing is restricted.
const access = vi.hoisted(() => ({
	levels: undefined as Record<string, string> | undefined,
}));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => ({
		network: access.levels ? "lan" : undefined,
		ip: undefined,
		levels: access.levels,
	}),
}));

const local: BoxView = {
	id: "local",
	name: "neo-host",
	color: "blue",
	address: "192.168.1.10",
	link: "online",
	since: 0,
	reason: null,
	release: "0.9.4",
	memoryBytes: null,
	memoryFreeBytes: null,
	diskBytes: null,
	diskFreeBytes: null,
	threads: null,
	terminalEnabled: true,
	canWake: false,
};
const second: BoxView = {
	...local,
	id: "box-00000b02",
	name: "box-2",
	color: "green",
	address: "192.168.1.11",
};

function renderLine() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<BoxesLine />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	access.levels = undefined;
	api.features.list.query.mockReset().mockResolvedValue(["home", "settings"]);
	api.boxes.list.query.mockReset().mockResolvedValue([local]);
});

describe("the line of boxes on Home", () => {
	it("shows nothing while no box is added", async () => {
		const { container } = renderLine();
		await waitFor(() => expect(api.boxes.list.query).toHaveBeenCalled());
		expect(container.querySelector(".hm-boxes")).toBeNull();
	});

	it("shows an added box by its own name and colour, with its state", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		renderLine();
		const link = await screen.findByRole("link", { name: /box-2/ });
		expect(link.getAttribute("href")).toBe("/settings/boxes");
		expect(link.textContent).toBe("box-2online");
		expect(
			link
				.querySelector<HTMLElement>(".bx-chip[data-colour]")
				?.style.getPropertyValue("--c-dark"),
		).toBe("#4ade80");
		// "box" is Settings' own word: the line names the computer, and says nothing else of that kind
		expect(link.textContent).not.toMatch(/boxes/i);
	});

	it("says when a box is offline, and since when", async () => {
		api.boxes.list.query.mockResolvedValue([
			local,
			{
				...second,
				link: "offline",
				since: new Date(2026, 11, 21, 8, 14).getTime(),
			},
		]);
		renderLine();
		expect(await screen.findByText(/^offline since /)).toBeTruthy();
	});

	it("does not ask again every half minute while no box is added", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderLine();
			await waitFor(() =>
				expect(api.boxes.list.query).toHaveBeenCalledTimes(1),
			);
			await vi.advanceTimersByTimeAsync(95_000);
			expect(api.boxes.list.query).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps reading the state of an added box", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderLine();
			await waitFor(() =>
				expect(api.boxes.list.query).toHaveBeenCalledTimes(1),
			);
			await vi.advanceTimersByTimeAsync(65_000);
			expect(api.boxes.list.query.mock.calls.length).toBeGreaterThanOrEqual(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not ask for the boxes where this network hides Settings (no refused call, no audit row)", async () => {
		access.levels = { settings: "hidden" };
		const { container } = renderLine();
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(api.boxes.list.query).not.toHaveBeenCalled();
		expect(container.querySelector(".hm-boxes")).toBeNull();
	});

	it("asks where Settings is only view-only", async () => {
		access.levels = { settings: "view" };
		renderLine();
		await waitFor(() => expect(api.boxes.list.query).toHaveBeenCalled());
	});

	it("does not ask for the boxes where Settings is off", async () => {
		api.features.list.query.mockResolvedValue(["home"]);
		const { container } = renderLine();
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		expect(api.boxes.list.query).not.toHaveBeenCalled();
		expect(container.querySelector(".hm-boxes")).toBeNull();
	});
});
