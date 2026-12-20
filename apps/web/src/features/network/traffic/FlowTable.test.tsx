import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { mockViewport } from "@/test/media";
import { FlowTable } from "./FlowTable";
import { DEFAULT_FILTERS, type Filters } from "./filters";
import { NOW, ROWS, row } from "./fixtures";
import { answerWithData, makeApi, renderNetwork } from "./test-utils";

const api = vi.hoisted(() => ({}) as import("./test-utils").Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

beforeEach(() => {
	mockViewport(true);
	Object.assign(api, makeApi());
	answerWithData(api);
});

function table(
	over: Partial<Parameters<typeof FlowTable>[0]> = {},
	filters: Filters = DEFAULT_FILTERS,
) {
	const props = {
		rows: ROWS,
		total: ROWS.length,
		filters,
		onSort: vi.fn(),
		onClear: vi.fn(),
		now: NOW,
		bytesOff: false,
		phone: false,
		highlightId: null,
		onHighlight: vi.fn(),
		...over,
	};
	return { ...renderNetwork(<FlowTable {...props} />), props };
}

describe("destinations table", () => {
	it("lists each flow: owner, destination with its name source, port, bytes, connections, times and the New badge", async () => {
		table();
		const region = await screen.findByRole("region", { name: "Destinations" });
		const github = within(region)
			.getByText("api.github.com")
			.closest("tr") as HTMLElement;
		expect(within(github).getByText("immich")).toBeTruthy();
		expect(within(github).getByText("DNS")).toBeTruthy();
		expect(within(github).getByText("443/tcp")).toBeTruthy();
		expect(within(github).getByText("38 MB")).toBeTruthy();
		expect(within(github).getByText("4.2 MB")).toBeTruthy();
		expect(within(github).getByText("120")).toBeTruthy();
		const cdn = within(region)
			.getByText("cdn.example.net")
			.closest("tr") as HTMLElement;
		expect(within(cdn).getByText("New")).toBeTruthy();
		expect(within(cdn).getByText("now")).toBeTruthy();
		const caddy = within(region)
			.getByText("macbook.lan")
			.closest("tr") as HTMLElement;
		expect(within(caddy).getByText("LAN")).toBeTruthy();
		const tailnet = within(region)
			.getByText("pixel.example-tailnet.ts.net")
			.closest("tr") as HTMLElement;
		expect(within(tailnet).getByText("Tailscale")).toBeTruthy();
	});

	it("a column header sorts: the current column says how, and a click asks for the column with the mock's first direction", async () => {
		const user = userEvent.setup();
		const { props } = table();
		const region = await screen.findByRole("region", { name: "Destinations" });
		const received = within(region).getByRole("columnheader", {
			name: /Received/,
		});
		expect(received.getAttribute("aria-sort")).toBe("descending");
		expect(
			within(region)
				.getByRole("columnheader", { name: /Owner/ })
				.getAttribute("aria-sort"),
		).toBeNull();
		await user.click(within(region).getByRole("button", { name: /Owner/ }));
		expect(props.onSort).toHaveBeenLastCalledWith("owner", true);
		await user.click(within(region).getByRole("button", { name: /Sent/ }));
		expect(props.onSort).toHaveBeenLastCalledWith("bytesOut", false);
		await user.click(within(region).getByRole("button", { name: /Last seen/ }));
		expect(props.onSort).toHaveBeenLastCalledWith("lastSeen", true);
	});

	it("a row opens to its history, name, IP, place and the owner's page; a second click closes it", async () => {
		const user = userEvent.setup();
		table();
		const region = await screen.findByRole("region", { name: "Destinations" });
		await user.click(
			within(region).getByRole("button", {
				name: "Show details of api.github.com",
			}),
		);
		expect(
			within(region).getByText(/neod saw the lookup that came right before/),
		).toBeTruthy();
		expect(within(region).getByText("140.82.121.4")).toBeTruthy();
		expect(within(region).getByText(/GitHub, Inc\./)).toBeTruthy();
		await waitFor(() =>
			expect(api.netflows.series.query).toHaveBeenCalledWith({
				owner: "stack:immich",
				direction: "out",
				peerIp: "140.82.121.4",
				port: 443,
				proto: "tcp",
				scope: "internet",
				range: "24h",
			}),
		);
		expect(
			await within(region).findByRole("img", { name: "Traffic over time" }),
		).toBeTruthy();
		await user.click(
			within(region).getByRole("button", {
				name: "Hide details of api.github.com",
			}),
		);
		expect(within(region).queryByText(/neod saw the lookup/)).toBeNull();
	});

	it("links the owner's page: a stack to its Containers page, a VM to Machines, a host unit to nothing", async () => {
		const user = userEvent.setup();
		table();
		const region = await screen.findByRole("region", { name: "Destinations" });
		await user.click(
			within(region).getByRole("button", {
				name: "Show details of api.github.com",
			}),
		);
		expect(
			within(region)
				.getByRole("link", { name: /Open immich in Containers/ })
				.getAttribute("href"),
		).toBe("/docker/immich");
		await user.click(
			within(region).getByRole("button", {
				name: "Show details of pixel.example-tailnet.ts.net",
			}),
		);
		expect(
			within(region)
				.getByRole("link", { name: /Open dev-host in Machines/ })
				.getAttribute("href"),
		).toBe("/machines/dev-host");
		await user.click(
			within(region).getByRole("button", {
				name: "Show details of macbook.lan",
			}),
		);
		expect(within(region).getAllByRole("link")).toHaveLength(2);
		expect(
			within(region).getByText(
				"Tailscale peer, named exactly as in your tailnet.",
			),
		).toBeTruthy();
	});

	it("shows twelve rows and the rest on request", async () => {
		const user = userEvent.setup();
		const many = Array.from({ length: 20 }, (_, i) =>
			row({
				peerIp: `10.0.0.${i}`,
				peerName: `host-${i}.example`,
				bytesIn: 1000 - i,
			}),
		);
		table({ rows: many, total: 20 });
		const region = await screen.findByRole("region", { name: "Destinations" });
		expect(within(region).getAllByRole("row")).toHaveLength(13);
		expect(within(region).getByText("Showing 12 of 20")).toBeTruthy();
		await user.click(
			within(region).getByRole("button", { name: "Show all 20" }),
		);
		expect(within(region).getAllByRole("row")).toHaveLength(21);
		await user.click(
			within(region).getByRole("button", { name: "Show fewer" }),
		);
		expect(within(region).getAllByRole("row")).toHaveLength(13);
	});

	it("over 90 days an inbound row is a total per service", async () => {
		table(
			{
				rows: [
					row({
						direction: "in",
						peerIp: "",
						peerName: "LAN devices",
						scope: "lan",
						nameSource: "local",
					}),
				],
				total: 1,
			},
			{ ...DEFAULT_FILTERS, range: "90d" },
		);
		const region = await screen.findByRole("region", { name: "Destinations" });
		expect(within(region).getByText("totals")).toBeTruthy();
		expect(within(region).getByText("various")).toBeTruthy();
	});

	it("without byte counts it shows dashes and no history", async () => {
		const user = userEvent.setup();
		table({ bytesOff: true });
		const region = await screen.findByRole("region", { name: "Destinations" });
		expect(within(region).getAllByText("—").length).toBeGreaterThan(5);
		await user.click(
			within(region).getByRole("button", {
				name: "Show details of api.github.com",
			}),
		);
		expect(
			within(region).getByText("No history shown: byte counts are off."),
		).toBeTruthy();
		expect(api.netflows.series.query).not.toHaveBeenCalled();
	});

	it("hovering a row lights its dot on the globe", async () => {
		const user = userEvent.setup();
		const { props } = table();
		const region = await screen.findByRole("region", { name: "Destinations" });
		await user.hover(
			within(region).getByText("api.github.com").closest("tr") as HTMLElement,
		);
		expect(props.onHighlight).toHaveBeenLastCalledWith("140.82.121.4");
		await user.unhover(
			within(region).getByText("api.github.com").closest("tr") as HTMLElement,
		);
		expect(props.onHighlight).toHaveBeenLastCalledWith(null);
	});

	it("says so and offers Clear filters when nothing matches", async () => {
		const user = userEvent.setup();
		const { props } = table({ rows: [], total: 0 });
		await user.click(
			await screen.findByRole("button", { name: "Clear filters" }),
		);
		expect(props.onClear).toHaveBeenCalled();
		expect(screen.getByText("No flows match these filters")).toBeTruthy();
	});

	it("has no accessibility violations, open or closed", async () => {
		const user = userEvent.setup();
		const { container } = table();
		await screen.findByRole("region", { name: "Destinations" });
		expect((await axe(container)).violations).toEqual([]);
		await user.click(
			screen.getByRole("button", { name: "Show details of api.github.com" }),
		);
		await screen.findByRole("img", { name: "Traffic over time" });
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("destinations as cards on a phone", () => {
	beforeEach(() => mockViewport(false));

	it("a card holds the name, owner, port, bytes and when; it opens to the same detail", async () => {
		const user = userEvent.setup();
		const { container } = table({ phone: true });
		await screen.findByRole("region", { name: "Destinations" });
		expect(container.querySelector("table")).toBeNull();
		const card = screen
			.getByText("api.github.com")
			.closest(".nf-c") as HTMLElement;
		expect(within(card).getByText("immich")).toBeTruthy();
		expect(within(card).getByText("↓ 38 MB")).toBeTruthy();
		expect(within(card).getByText("120 conn")).toBeTruthy();
		await user.click(within(card).getByRole("button"));
		expect(within(card).getByText(/neod saw the lookup/)).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
	});
});
