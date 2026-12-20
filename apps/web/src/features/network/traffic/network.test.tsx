import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { isConfirmRequired } from "@/lib/errors";
import { formatTime } from "@/lib/format";
import { confirmRequiredError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { result, status } from "./fixtures";
import { NetworkTab } from "./NetworkTab";
import {
	type Api,
	answerWithData,
	fakeContext,
	makeApi,
	renderNetwork,
} from "./test-utils";

const api = vi.hoisted(() => ({}) as import("./test-utils").Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const reauth = vi.hoisted(() => vi.fn());
vi.mock("@/features/auth/ConfirmDialog", () => ({
	ConfirmCancelledError: class extends Error {},
	// the real hook: run, and when the server asks for a confirmation ask for the password and run again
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
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
		() => fakeContext() as never,
	);
	reauth.mockReset().mockResolvedValue(undefined);
	Object.assign(api, makeApi());
	answerWithData(api);
});

const lastQuery = () =>
	(api as Api).netflows.query.query.mock.calls
		.map((c) => c[0])
		.filter((i) => i.pageSize === 200)
		.at(-1);

describe("Network tab: states", () => {
	it("is off by default: it says what it does and offers Turn on, and nothing is read", async () => {
		api.netflows.status.query.mockResolvedValue(status({ enabled: false }));
		renderNetwork(<NetworkTab />);
		expect(
			await screen.findByRole("heading", { name: "Network flows are off" }),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Turn on" })).toBeTruthy();
		expect(api.netflows.query.query).not.toHaveBeenCalled();
	});

	it("Turn on asks for the password when the login is old, then calls setEnabled and reads the status again", async () => {
		const user = userEvent.setup();
		api.netflows.status.query.mockResolvedValueOnce(status({ enabled: false }));
		api.netflows.setEnabled.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce(status());
		renderNetwork(<NetworkTab />);
		await user.click(await screen.findByRole("button", { name: "Turn on" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Turn on network flows",
		});
		await user.click(within(dialog).getByRole("button", { name: "Turn on" }));
		await waitFor(() => expect(reauth).toHaveBeenCalledTimes(1));
		await waitFor(() =>
			expect(api.netflows.setEnabled.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.netflows.setEnabled.mutate).toHaveBeenLastCalledWith({
			enabled: true,
		});
		// the status is read again and the tab shows the data
		expect(await screen.findByRole("group", { name: "Totals" })).toBeTruthy();
	});

	it("the Turn on dialog names what does leave the host: reverse DNS of outbound peers and the DB-IP download (I2)", async () => {
		const user = userEvent.setup();
		api.netflows.status.query.mockResolvedValue(status({ enabled: false }));
		renderNetwork(<NetworkTab />);
		await user.click(await screen.findByRole("button", { name: "Turn on" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Turn on network flows",
		});
		const text = dialog.textContent ?? "";
		expect(text).not.toMatch(/nothing leaves/i);
		expect(text).toMatch(/History stays on this host/);
		expect(text).toMatch(/DNS server/);
		expect(text).toMatch(/never of who connects in/);
		expect(text).toMatch(/once a month/i);
		expect(text).toMatch(/db-ip\.com/);
	});

	it("the Delete history dialog says that copies made before updates keep the history until they are replaced (M4)", async () => {
		const user = userEvent.setup();
		api.netflows.status.query.mockResolvedValue(status());
		renderNetwork(<NetworkTab />);
		await user.click(
			await screen.findByRole("button", { name: /Delete history/ }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Delete flow history",
		});
		expect(dialog.textContent).toMatch(
			/copies .*before (an )?updates? keep (it|the history) until they are replaced/i,
		);
	});

	it("says it is learning until learningUntil, with no other warning", async () => {
		api.netflows.status.query.mockResolvedValue(
			status({ learningUntil: Date.now() + 5 * 3_600_000 }),
		);
		renderNetwork(<NetworkTab />);
		expect(
			await screen.findByText(/neod is learning what is normal/),
		).toBeTruthy();
		expect(screen.queryByText(/br_netfilter/)).toBeNull();
	});

	it("warns that VM traffic is invisible when br_netfilter is off", async () => {
		api.netflows.status.query.mockResolvedValue(
			status({
				prereq: {
					brNetfilter: false,
					acct: true,
					timestamp: true,
					packages: true,
					units: true,
				},
			}),
		);
		renderNetwork(<NetworkTab />);
		expect(
			await screen.findByText(
				/Machine traffic isn't visible: br_netfilter is off/,
			),
		).toBeTruthy();
	});

	it("shows Off in the byte tiles when the kernel does not count bytes", async () => {
		api.netflows.status.query.mockResolvedValue(
			status({
				prereq: {
					brNetfilter: true,
					acct: false,
					timestamp: true,
					packages: true,
					units: true,
				},
			}),
		);
		renderNetwork(<NetworkTab />);
		await screen.findByRole("group", { name: "Totals" });
		expect(screen.getByText("Byte counts are off.")).toBeTruthy();
		expect(screen.getAllByText("Byte counts are off")).toHaveLength(2);
	});

	it("says which capture source restarts or is missing", async () => {
		api.netflows.status.query.mockResolvedValue(
			status({
				sources: { ct: "restarting", ctdump: "connected", pcap: "missing" },
			}),
		);
		renderNetwork(<NetworkTab />);
		expect(
			await screen.findByText(/reconnecting to the connection events/),
		).toBeTruthy();
		expect(
			screen.getByText(/cannot reach the names \(DNS and TLS\)/),
		).toBeTruthy();
	});

	it("offers the location update when there is no country database, and starts the job after a recent login", async () => {
		const user = userEvent.setup();
		api.netflows.status.query.mockResolvedValue(
			status({ geoip: { country: "missing", asn: { state: "missing" } } }),
		);
		renderNetwork(<NetworkTab />);
		expect(await screen.findByText(/No location database yet/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Update now" }));
		await waitFor(() =>
			expect(api.netflows.geoipUpdate.mutate).toHaveBeenCalledTimes(1),
		);
		// the job is followed: when it ends the status is asked again, so the banner about the missing database goes
		await waitFor(() =>
			expect(api.jobs.watch.subscribe).toHaveBeenCalledTimes(1),
		);
		const handlers = api.jobs.watch.subscribe.mock.calls[0]?.[1] as {
			onData: (view: unknown) => void;
		};
		// until the job ends the banner says it is updating, instead of offering the update again
		expect(
			screen.getByText("Updating the location data…", { selector: "b" }),
		).toBeTruthy();
		expect(
			screen
				.getByRole("button", { name: "Updating…" })
				.getAttribute("aria-busy"),
		).toBe("true");
		const before = api.netflows.status.query.mock.calls.length;
		api.netflows.status.query.mockResolvedValue(status());
		act(() =>
			handlers.onData({
				id: "job1",
				kind: "geoip.update",
				state: "succeeded",
				progress: 100,
				message: "Done",
				steps: [],
				target: null,
				createdAt: 1,
				updatedAt: 2,
				result: null,
			}),
		);
		await waitFor(() =>
			expect(api.netflows.status.query.mock.calls.length).toBeGreaterThan(
				before,
			),
		);
		expect(
			await screen.findByText("The location data is up to date"),
		).toBeTruthy();
	});

	it("shows the lossy banner with the latest window, and the tile brings it back after a dismissal", async () => {
		const user = userEvent.setup();
		const from = new Date(2026, 10, 23, 14, 2).getTime();
		api.netflows.status.query.mockResolvedValue(
			status({ lastLossy: [{ from, to: from + 60_000 }] }),
		);
		api.netflows.query.query.mockResolvedValue(
			result({ kpis: { ...result().kpis, lossyWindows: 2 } }),
		);
		renderNetwork(<NetworkTab />);
		expect(
			await screen.findByText(/the kernel dropped connection events/),
		).toBeTruthy();
		// The window follows the browser's clock format ("14:02–14:03" or "02:02 PM–02:03 PM").
		expect(
			screen.getByText(`${formatTime(from)}–${formatTime(from + 60_000)}`, {
				selector: ".tm",
			}),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(
			screen.queryByText(/the kernel dropped connection events/),
		).toBeNull();
		await user.click(screen.getByRole("button", { name: /Lossy windows/ }));
		expect(
			await screen.findByText(/the kernel dropped connection events/),
		).toBeTruthy();
	});

	it("says when the row cap removed old history and when the table holds only the biggest rows", async () => {
		api.netflows.query.query.mockResolvedValue(
			result({ capped: true, total: 400 }),
		);
		renderNetwork(<NetworkTab />);
		expect(
			await screen.findByText(/The oldest history was removed/),
		).toBeTruthy();
		expect(screen.getByText(/biggest 200 flows/)).toBeTruthy();
	});

	it("shows the totals, and the DB-IP credit with its link", async () => {
		renderNetwork(<NetworkTab />);
		const totals = await screen.findByRole("group", { name: "Totals" });
		expect(within(totals).getByText("Received ↓")).toBeTruthy();
		expect(within(totals).getByText("Destinations")).toBeTruthy();
		expect(within(totals).getByText("New today")).toBeTruthy();
		const credit = screen.getByRole("link", {
			name: "IP geolocation by DB-IP",
		});
		expect(credit.getAttribute("href")).toBe("https://db-ip.com");
	});

	it("has no accessibility violations on desktop", async () => {
		const { container } = renderNetwork(<NetworkTab />);
		await screen.findByRole("group", { name: "Totals" });
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("Network tab: filters", () => {
	it("starts with the 24 hour view and asks the API for it", async () => {
		renderNetwork(<NetworkTab />);
		await screen.findByRole("group", { name: "Totals" });
		expect(lastQuery()).toMatchObject({
			range: "24h",
			owners: [],
			direction: "both",
			scopes: [],
			search: "",
		});
	});

	it("takes its filters from the URL", async () => {
		renderNetwork(
			<NetworkTab />,
			"/network/traffic?range=7d&dir=in&owners=%5B%22stack%3Aimmich%22%5D",
		);
		await screen.findByRole("group", { name: "Totals" });
		await waitFor(() =>
			expect(lastQuery()).toMatchObject({
				range: "7d",
				direction: "in",
				owners: ["stack:immich"],
			}),
		);
	});

	it("a click on direction, range and a scope chip changes the query and the URL", async () => {
		const user = userEvent.setup();
		const { history } = renderNetwork(<NetworkTab />);
		await screen.findByRole("group", { name: "Totals" });
		await user.click(screen.getByRole("button", { name: /Out/ }));
		await waitFor(() =>
			expect(lastQuery()).toMatchObject({ direction: "out" }),
		);
		expect(history.location.search).toContain("dir=out");
		await user.click(screen.getByRole("button", { name: "7d" }));
		await waitFor(() => expect(lastQuery()).toMatchObject({ range: "7d" }));
		await user.click(screen.getByRole("button", { name: "LAN" }));
		await waitFor(() =>
			expect(lastQuery().scopes).toEqual(["internet", "tailscale", "tunnel"]),
		);
		expect(
			screen.getByRole("button", { name: "LAN" }).getAttribute("aria-pressed"),
		).toBe("false");
	});

	it("the last scope chip cannot be turned off", async () => {
		const user = userEvent.setup();
		renderNetwork(<NetworkTab />, "/network/traffic?scopes=lan");
		await screen.findByRole("group", { name: "Totals" });
		await user.click(screen.getByRole("button", { name: "LAN" }));
		expect(
			screen.getByRole("button", { name: "LAN" }).getAttribute("aria-pressed"),
		).toBe("true");
	});

	it("the owners of the pickers come from their own small call, not from a second full query (N3)", async () => {
		renderNetwork(<NetworkTab />);
		await screen.findByRole("group", { name: "Totals" });
		await waitFor(() =>
			expect(api.netflows.owners.query).toHaveBeenCalledWith({ range: "24h" }),
		);
		// every call of query is the one of the page (200 rows), none is the owner list's
		expect(
			(api as Api).netflows.query.query.mock.calls.every(
				(c) => c[0].pageSize === 200,
			),
		).toBe(true);
	});

	it("the owner picker lists every owner of the range and selecting one filters by it", async () => {
		const user = userEvent.setup();
		const { history } = renderNetwork(<NetworkTab />);
		await screen.findByRole("group", { name: "Totals" });
		await user.click(screen.getByRole("button", { name: /All owners/ }));
		const pop = await screen.findByRole("dialog", { name: "Choose owners" });
		expect(within(pop).getByLabelText("immich")).toBeTruthy();
		expect(within(pop).getByLabelText("caddy")).toBeTruthy();
		await user.click(within(pop).getByLabelText("immich"));
		await waitFor(() =>
			expect(lastQuery()).toMatchObject({ owners: ["stack:immich"] }),
		);
		expect(decodeURIComponent(history.location.search)).toContain(
			"stack:immich",
		);
		expect(screen.getByRole("button", { name: /^immich$/ })).toBeTruthy();
	});

	it("a network filter from the URL (a click on a group of the map) reaches the query as asOrg, shows as a chip, and the chip removes it (N2)", async () => {
		const user = userEvent.setup();
		const { history } = renderNetwork(
			<NetworkTab />,
			"/network/traffic?org=GitHub%2C+Inc.",
		);
		await screen.findByRole("group", { name: "Totals" });
		await waitFor(() =>
			expect(lastQuery()).toMatchObject({ asOrg: "GitHub, Inc.", search: "" }),
		);
		await user.click(
			screen.getByRole("button", {
				name: "Remove the filter: network GitHub, Inc.",
			}),
		);
		await waitFor(() => expect(lastQuery()).toMatchObject({ asOrg: "" }));
		expect(history.location.search).not.toContain("org");
	});

	it("the search text reaches the query after a short pause, and Clear filters empties it", async () => {
		const user = userEvent.setup();
		renderNetwork(<NetworkTab />);
		await screen.findByRole("group", { name: "Totals" });
		await user.type(screen.getByLabelText("Search flows"), "github");
		await waitFor(() =>
			expect(lastQuery()).toMatchObject({ search: "github" }),
		);
		await user.click(screen.getByRole("button", { name: "Clear filters" }));
		await waitFor(() => expect(lastQuery()).toMatchObject({ search: "" }));
		expect(
			(screen.getByLabelText("Search flows") as HTMLInputElement).value,
		).toBe("");
	});
});

describe("Network tab: in an app of the native shell", () => {
	const hostOf = (wide: boolean): AppHost => ({
		kind: "window",
		app: "network",
		wide,
		visible: true,
		setImmersive: () => {},
		setBadge: () => {},
		back: () => {},
	});
	const inHost = (wide: boolean) => (
		<AppHostContext.Provider value={hostOf(wide)}>
			<NetworkTab />
		</AppHostContext.Provider>
	);

	it("follows the width of its app frame: a compact window on a big screen gets the phone layout", async () => {
		mockViewport(true);
		const { container } = renderNetwork(inHost(false));
		await screen.findByRole("group", { name: "Totals" });
		expect(container.querySelector(".nf.is-phone")).toBeTruthy();
		expect(screen.queryByLabelText("Search flows")).toBeNull();
	});

	it("a wide window keeps the desktop layout with its filters in the page", async () => {
		mockViewport(false);
		const { container } = renderNetwork(inHost(true));
		await screen.findByRole("group", { name: "Totals" });
		expect(container.querySelector(".nf.is-phone")).toBeNull();
		expect(screen.getByLabelText("Search flows")).toBeTruthy();
	});

	it("keeps its states: off by default it offers Turn on, and nothing is read", async () => {
		mockViewport(true);
		api.netflows.status.query.mockResolvedValue(status({ enabled: false }));
		renderNetwork(inHost(true));
		expect(
			await screen.findByRole("heading", { name: "Network flows are off" }),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Turn on" })).toBeTruthy();
		expect(api.netflows.query.query).not.toHaveBeenCalled();
	});
});

describe("Network tab: phone", () => {
	beforeEach(() => mockViewport(false));

	it("has a compact filter row with a Filters button and the history, and a sheet for the rest", async () => {
		const user = userEvent.setup();
		const { container } = renderNetwork(<NetworkTab />);
		await screen.findByRole("group", { name: "Totals" });
		expect(screen.queryByLabelText("Search flows")).toBeNull();
		await user.click(screen.getByRole("button", { name: /Filters/ }));
		const sheet = await screen.findByRole("dialog", { name: "Filters" });
		await user.click(within(sheet).getByRole("button", { name: "↓ In" }));
		await waitFor(() => expect(lastQuery()).toMatchObject({ direction: "in" }));
		expect(
			within(sheet).getByRole("button", { name: "Clear filters" }),
		).toBeTruthy();
		expect(
			within(sheet).getByRole("button", { name: /Show \d+ flows/ }),
		).toBeTruthy();
		expect(container.querySelector(".nf.is-phone")).toBeTruthy();
	});

	it("the Filters button counts the active filters", async () => {
		renderNetwork(<NetworkTab />, "/network/traffic?dir=out&q=git");
		await screen.findByRole("group", { name: "Totals" });
		const button = screen.getByRole("button", { name: /Filters/ });
		expect(within(button).getByText("2")).toBeTruthy();
	});

	it("has no accessibility violations with the sheet open", async () => {
		const user = userEvent.setup();
		renderNetwork(<NetworkTab />);
		await screen.findByRole("group", { name: "Totals" });
		await user.click(screen.getByRole("button", { name: /Filters/ }));
		const sheet = await screen.findByRole("dialog", { name: "Filters" });
		expect((await axe(sheet)).violations).toEqual([]);
	});
});
