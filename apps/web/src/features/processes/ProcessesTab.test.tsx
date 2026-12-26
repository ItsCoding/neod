import "@/test/locale-en-gb";
import type { ProcessesOverviewEvent, ProcessUse } from "@neo/shared";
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
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { allowedMore } from "@/lib/allowed-more";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import {
	ALL,
	answer,
	BUSY,
	CADDY,
	FILEBROWSER,
	holder,
	IMMICH,
	JELLYFIN,
	judged,
	KB,
	MB,
	ML,
	PG1,
	proc,
	sample,
	share,
} from "./fixtures";
import { ProcessesTab } from "./index";
import { useOverview } from "./useOverview";

type Observer = {
	onData: (event: ProcessesOverviewEvent) => void;
	onError?: (error: unknown) => void;
	onConnectionStateChange?: (s: { state: string }) => void;
};
const mocks = vi.hoisted(() => ({
	subscribe: vi.fn(),
	confirm: vi.fn(),
	system: vi.fn(),
	chips: vi.fn(),
}));
// Counts how often a row draws its chips.
vi.mock("./Chips", async (load) => {
	const real = await load<typeof import("./Chips")>();
	return {
		ShareChips: (props: Parameters<typeof real.ShareChips>[0]) => {
			mocks.chips();
			return real.ShareChips(props);
		},
	};
});
// The link to another app needs the router, which these tests do not set up.
vi.mock("@/components/shell/nav", () => ({
	NavLink: (props: React.ComponentProps<"a">) => <a {...props} />,
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		processes: { overview: { subscribe: mocks.subscribe } },
		activity: { system: { query: mocks.system } },
		host: { info: { query: async () => ({ timeZone: "UTC" }) } },
	},
}));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useConfirm: () => ({ requestConfirm: mocks.confirm }),
}));

const subs: Array<{
	input: { view: string };
	observer: Observer;
	unsubscribe: ReturnType<typeof vi.fn>;
}> = [];
const last = () => subs[subs.length - 1] as (typeof subs)[number];
const send = (event: ProcessesOverviewEvent) =>
	act(() => {
		last().observer.onData(event);
	});
const show = (processes: ProcessUse[] = ALL, over = {}) =>
	send(sample(processes, over));

function renderTab(host?: Partial<AppHost>) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const tab = <ProcessesTab />;
	return render(
		<QueryClientProvider client={queryClient}>
			{host ? (
				<AppHostContext.Provider
					value={{
						kind: "window",
						app: "activity",
						wide: true,
						visible: true,
						setImmersive: () => {},
						setBadge: () => {},
						back: () => {},
						...host,
					}}
				>
					{tab}
				</AppHostContext.Provider>
			) : (
				tab
			)}
		</QueryClientProvider>,
	);
}

// `hidden`: behind the open details the list is hidden from screen readers
const table = () =>
	screen.getByRole("table", { name: "Processes", hidden: true });
/** The name of every row on the screen, in order. */
const rowNames = () =>
	[...table().querySelectorAll("tbody tr")].map(
		(tr) => tr.querySelector("b")?.textContent?.replace(/^[▸▾]/, "") ?? "",
	);
const rowOf = (name: string) => {
	const found = [...table().querySelectorAll("tbody tr")].find(
		(tr) => tr.querySelector("b")?.textContent?.replace(/^[▸▾]/, "") === name,
	);
	if (!found) throw new Error(`no row ${name}`);
	return found as HTMLElement;
};
const cells = (name: string) =>
	within(rowOf(name))
		.getAllByRole("cell")
		.slice(1)
		.map((td) => td.textContent);
const search = () =>
	screen.getByRole("searchbox", { name: "Search processes" });
const orderBy = () => screen.getByRole("combobox", { name: "Order by" });
const list = () => table().closest(".prc-list") as HTMLElement;

let visibility: "visible" | "hidden" = "visible";
beforeEach(() => {
	subs.length = 0;
	visibility = "visible";
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => visibility,
	});
	mocks.confirm.mockReset();
	mocks.system.mockReset().mockResolvedValue({
		at: Date.now(),
		uptimeSeconds: 3 * 86_400,
	});
	mocks.subscribe
		.mockReset()
		.mockImplementation((input: { view: string }, observer: Observer) => {
			const unsubscribe = vi.fn();
			subs.push({ input, observer, unsubscribe });
			return { unsubscribe };
		});
	mockViewport(true);
});

describe("the list", () => {
	it("subscribes to the processes and says what it waits for", () => {
		renderTab();
		expect(subs.map((s) => s.input)).toEqual([{ view: "processes" }]);
		expect(screen.getByText("Reading the process list…")).toBeTruthy();
	});

	it("has the Processes, NAS and History parts in the switch", () => {
		renderTab();
		const parts = screen.getByRole("group", { name: "Part" });
		expect(
			within(parts)
				.getAllByRole("button")
				.map((b) => b.textContent),
		).toEqual(["Processes", "NAS", "History"]);
	});

	it("shows the columns, the rows by disk use and what the mock says around them", () => {
		renderTab();
		show();
		expect(
			[...table().querySelectorAll("th")].map((th) =>
				th.textContent?.replace(/i$/, ""),
			),
		).toEqual([
			"Process",
			"App",
			"CPU",
			"Memory",
			"Read",
			"Write",
			"Network",
			"NAS",
		]);
		expect(rowNames().slice(0, 4)).toEqual([
			"immich-server",
			"postgres",
			"python3",
			"postgres",
		]);
		expect(cells("immich-server")).toEqual([
			"immich › immich-server",
			"38.2%",
			"640 MB",
			"12.4 MB/s",
			"310 kB/s",
			"↓ 42 kB/s↑ 1.1 MB/s",
			"photos · 12 files",
		]);
		expect(cells("jellyfin").at(-1)).toBe("media · 1 folder");
		expect(cells("caddy")[5]).toBe("↓ 1.2 MB/s↑ 1.2 MB/sTCP only");
		expect(screen.getByText("Live, every 3 s")).toBeTruthy();
		expect(
			screen.getByText(/passwords and tokens in them are hidden/),
		).toBeTruthy();
		expect(
			screen.getByPlaceholderText(
				"Search process, command, user, app or share…",
			),
		).toBeTruthy();
		for (const chip of [
			"All",
			"Using the NAS",
			"Reading or writing",
			"Using the network",
		])
			expect(screen.getByRole("button", { name: chip })).toBeTruthy();
	});

	it("shows what is unknown or too small as –, never as zero", () => {
		renderTab();
		show();
		expect(cells("Kernel")).toEqual([
			"Kernel",
			"1.4%",
			"–",
			"–",
			"–",
			"–",
			"–",
		]);
		expect(cells("NFS client (kernel)")).toEqual([
			"Kernel",
			"–",
			"–",
			"–",
			"–",
			"↓ 12.3 MB/s↑ 180 kB/s",
			"–",
		]);
		expect(table().textContent).not.toMatch(/\b0(\.0)? ?(B|%|kB)/);
	});

	it("says why a process that shares its network has no numbers", () => {
		renderTab();
		show([PG1]);
		expect(
			within(rowOf("postgres")).getByTitle(
				"This process shares its network with 2 others in immich › database. Turn on Group by app to see it.",
			).textContent,
		).toBe("–");
	});

	it("names the kernel rows and opens no details for them", () => {
		renderTab();
		show();
		expect(rowOf("Kernel").title).toBe(
			"Kernel threads. Data written to the NAS is counted for the program that wrote it, not here.",
		);
		expect(within(rowOf("Kernel")).getByText("kernel threads")).toBeTruthy();
		expect(
			within(rowOf("NFS client (kernel)")).getByText(
				"the connection from this server to the NAS",
			),
		).toBeTruthy();
		for (const name of ["Kernel", "NFS client (kernel)"]) {
			expect(within(rowOf(name)).queryByRole("button")).toBeNull();
			fireEvent.click(rowOf(name));
		}
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("order, filter and search", () => {
	it("orders by a header, turns it, and by the select", async () => {
		const user = userEvent.setup();
		renderTab();
		show();
		const header = (name: RegExp) => screen.getByRole("columnheader", { name });
		// disk use is read and write together: one header says so, and "neither up nor down of this column"
		expect(header(/^Read/).getAttribute("aria-sort")).toBe("other");
		expect(header(/^Write/).getAttribute("aria-sort")).toBeNull();
		await user.click(screen.getByRole("button", { name: "CPU" }));
		expect(rowNames()[0]).toBe("python3");
		expect(header(/^CPU/).getAttribute("aria-sort")).toBe("descending");
		expect(header(/^Read/).getAttribute("aria-sort")).toBeNull();
		await user.click(screen.getByRole("button", { name: "CPU" }));
		expect(rowNames().at(-1)).toBe("python3");
		await user.selectOptions(orderBy(), "write");
		expect(rowNames()[0]).toBe("postgres");
		await user.selectOptions(orderBy(), "name");
		expect(rowNames()[0]).toBe("caddy");
		expect(
			within(orderBy())
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual([
			"Disk use (read + write)",
			"Read",
			"Write",
			"Network",
			"CPU",
			"Memory",
			"Name",
		]);
	});

	it("filters to who uses the NAS", async () => {
		const user = userEvent.setup();
		renderTab();
		show();
		await user.click(screen.getByRole("button", { name: "Using the NAS" }));
		expect(rowNames()).toEqual([
			"immich-server",
			"python3",
			"filebrowser",
			"jellyfin",
		]);
	});

	it("searches, and says when nothing matches", async () => {
		const user = userEvent.setup();
		renderTab();
		show();
		await user.type(search(), "immich_ml");
		expect(rowNames()).toEqual(["python3"]);
		await user.clear(search());
		await user.type(search(), "plex");
		expect(screen.getByText("No process matches")).toBeTruthy();
		expect(
			screen.getByText("Nothing in the 214 processes matches “plex”."),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Clear search" }));
		expect(rowNames().length).toBe(ALL.length);
	});

	it("says when no process has files open on a NAS share", async () => {
		const user = userEvent.setup();
		renderTab();
		show([CADDY]);
		show([CADDY]);
		await user.click(screen.getByRole("button", { name: "Using the NAS" }));
		expect(
			screen.getByText("No process has files open on a NAS share right now."),
		).toBeTruthy();
		expect(screen.queryByRole("table")).toBeNull();
	});

	it.each([
		[
			"Reading or writing",
			"Nothing in the 214 processes is reading or writing right now.",
		],
		[
			"Using the network",
			"Nothing in the 214 processes is using the network right now.",
		],
	])("says when the filter %s finds nothing", async (chip, text) => {
		const user = userEvent.setup();
		renderTab();
		show([JELLYFIN].map((p) => ({ ...p, net: null })));
		await user.click(screen.getByRole("button", { name: chip }));
		expect(screen.getByText(text)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
	});
});

describe("group by app", () => {
	it("folds into apps with their sums, and unfolds one", async () => {
		const user = userEvent.setup();
		renderTab();
		show();
		await user.click(screen.getByRole("switch", { name: "Group by app" }));
		expect(rowNames()).toEqual([
			"immich",
			"filebrowser",
			"jellyfin",
			"Kernel",
			"neo-caddy",
		]);
		expect(within(rowOf("immich")).getByText("5 processes")).toBeTruthy();
		expect(cells("immich")).toEqual([
			"Stack",
			"114.6%",
			"2.1 GB",
			"13.4 MB/s",
			"1.8 MB/s",
			"↓ 50 kB/s↑ 1.1 MB/s",
			"photos · 13 files",
		]);
		const unfold = within(rowOf("immich")).getByRole("button", {
			expanded: false,
		});
		await user.click(unfold);
		expect(rowNames().slice(0, 6)).toEqual([
			"immich",
			"immich-server",
			"postgres",
			"python3",
			"postgres",
			"postgres",
		]);
		expect(cells("immich-server")[0]).toBe("immich › immich-server");
		await user.click(rowOf("immich"));
		expect(rowNames()).toHaveLength(5);
	});
});

describe("the order holds while somebody works with the list", () => {
	const fast = (p: ProcessUse, readBps: number) => ({ ...p, readBps });
	const a = proc({ pid: 1, name: "a", readBps: 3 * MB });
	const b = proc({ pid: 2, name: "b", readBps: 2 * MB });
	const c = proc({ pid: 3, name: "c", readBps: 9 * MB });

	it("under the pointer: values go on, new ones come at the bottom, ended ones stay", () => {
		renderTab();
		show([a, b]);
		fireEvent.pointerEnter(list(), { pointerType: "mouse" });
		expect(screen.getByText("Live, order held")).toBeTruthy();
		show([fast(b, 5 * MB), c]);
		expect(rowNames()).toEqual(["a", "b", "c"]);
		expect(rowOf("a").dataset.ended).toBe("true");
		expect(cells("a").slice(1)).toEqual(["–", "–", "–", "–", "–", "–"]);
		expect(cells("b")[3]).toBe("5.0 MB/s");
		fireEvent.pointerLeave(list(), { pointerType: "mouse" });
		expect(rowNames()).toEqual(["c", "b"]);
		expect(screen.getByText("Live, every 3 s")).toBeTruthy();
	});

	it("while a finger touches it, and 3 s after", () => {
		vi.useFakeTimers();
		try {
			renderTab();
			show([a, b]);
			fireEvent.touchStart(list());
			show([a, fast(b, 5 * MB)]);
			expect(rowNames()).toEqual(["a", "b"]);
			fireEvent.touchEnd(list(), { touches: [] });
			act(() => vi.advanceTimersByTime(2_900));
			show([a, fast(b, 6 * MB)]);
			expect(rowNames()).toEqual(["a", "b"]);
			act(() => vi.advanceTimersByTime(200));
			expect(rowNames()).toEqual(["b", "a"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("while the keyboard focus is in it", async () => {
		const user = userEvent.setup();
		renderTab();
		show([a, b]);
		const name = within(rowOf("a")).getByRole("button");
		act(() => {
			// jsdom: what the keyboard focuses matches :focus-visible
			fireEvent.keyDown(document.body, { key: "Tab" });
			name.focus();
		});
		show([a, fast(b, 5 * MB)]);
		expect(rowNames()).toEqual(["a", "b"]);
		await user.click(search());
		expect(rowNames()).toEqual(["b", "a"]);
	});

	it("keeps the focus on a row whose process ends, which opens nothing any more", () => {
		renderTab();
		show([a, b]);
		const name = within(rowOf("a")).getByRole("button");
		act(() => {
			fireEvent.keyDown(document.body, { key: "Tab" });
			name.focus();
		});
		show([b]);
		expect(document.activeElement).toBe(name);
		expect(name.getAttribute("aria-disabled")).toBe("true");
		fireEvent.click(name);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("while the details are open", async () => {
		const user = userEvent.setup();
		renderTab();
		show([a, b]);
		await user.click(rowOf("b"));
		fireEvent.pointerLeave(list(), { pointerType: "mouse" });
		show([a, fast(b, 5 * MB)]);
		expect(rowNames()).toEqual(["a", "b"]);
		await user.click(screen.getByRole("button", { name: "Close" }));
		fireEvent.pointerLeave(list(), { pointerType: "mouse" });
		act(() => (document.activeElement as HTMLElement | null)?.blur());
		expect(rowNames()).toEqual(["b", "a"]);
	});

	it("but another order or search is another list", async () => {
		const user = userEvent.setup();
		renderTab();
		show([a, b]);
		fireEvent.pointerEnter(list(), { pointerType: "mouse" });
		await user.selectOptions(orderBy(), "name");
		fireEvent.pointerEnter(list(), { pointerType: "mouse" });
		expect(rowNames()).toEqual(["a", "b"]);
		await user.click(screen.getByRole("button", { name: "Read" }));
		expect(rowNames()).toEqual(["a", "b"]);
		await user.click(screen.getByRole("button", { name: "Read" }));
		expect(rowNames()).toEqual(["b", "a"]);
	});
});

describe("details", () => {
	const open = async (name: string, processes: ProcessUse[] = ALL) => {
		const user = userEvent.setup();
		renderTab();
		show(processes);
		await user.click(rowOf(name));
		return { user, panel: await screen.findByRole("dialog") };
	};

	it("says who the process is and what it has open on the NAS", async () => {
		const { panel } = await open("immich-server");
		expect(
			within(panel).getByRole("heading", {
				name: "immich-server (process 4181)",
			}),
		).toBeTruthy();
		const text = panel.textContent ?? "";
		for (const part of [
			"App: immich › immich-server",
			"User: root",
			"Command: node /usr/src/app/server/dist/main.js",
			"CPU 38.2% · Memory 640 MB",
			"Network: ↓ 42 kB/s ↑ 1.1 MB/s",
			"Open on the NAS",
			"photos › /2024/IMG_0412.HEIC",
			"inside the app as /usr/src/app/upload/library/2024/IMG_0412.HEIC",
			"photos › /2024folder",
			"photos › (deleted)deleted while still open; the NAS no longer tells its name",
			"and 7 more",
			"File names are shown only here and in the history of the last 7 days.",
		])
			expect(text, part).toContain(part);
		expect(within(panel).getAllByText("In use")).toHaveLength(2);
		expect(
			within(panel).getByTitle(
				"Its read or write position moved 24 MB since the last look. Reads from memory count here too.",
			),
		).toBeTruthy();
		// started 3 days of uptime ago, a little after the host
		expect(
			await within(panel).findByText(/Running since \w{3} \d/),
		).toBeTruthy();
	});

	it("says no In use for a holder that only has files open", async () => {
		const { panel } = await open("jellyfin");
		expect(panel.textContent).toContain("media › /Movies");
		expect(panel.textContent).toContain(
			"folder · inside the app as /media/Movies",
		);
		expect(within(panel).queryByText("In use")).toBeNull();
	});

	it("shows an unmapped file as the app sees it", async () => {
		const { panel } = await open("filebrowser");
		expect(panel.textContent).toContain(
			"media: /srv/Home Videos/beach-2019.movthe path as the app sees it; its place inside the share is not known",
		);
	});

	it("says when nothing is open, with the shared network sentence", async () => {
		const { panel } = await open("postgres", [PG1]);
		// a second list: the first one may be from before anybody looked at open files
		show([PG1]);
		expect(panel.textContent).toContain("No files open on a NAS share.");
		expect(panel.textContent).toContain(
			"This process shares its network with 2 others in immich › database. Turn on Group by app to see it.",
		);
	});

	it("follows the process, and says – for one that ended", async () => {
		const { panel } = await open("immich-server");
		show([{ ...IMMICH, cpuPct: 12 }]);
		expect(panel.textContent).toContain("CPU 12.0%");
		show([CADDY]);
		expect(panel.textContent).toContain("immich-server (process 4181)");
		expect(panel.textContent).toContain("CPU – · Memory –");
		expect(panel.textContent).toContain("Network: –");
		expect(panel.textContent).toContain("No files open on a NAS share.");
	});

	it("closes", async () => {
		const { user } = await open("caddy");
		await user.click(screen.getByRole("button", { name: "Close" }));
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("column help", () => {
	it.each([
		[
			"Read",
			"What the process made this server fetch from a disk or the NAS. Reads answered from memory do not count. It can include programs this one started that have ended.",
		],
		[
			"Write",
			"What the process wrote, counted when it wrote it. The disk or the NAS may get it about half a minute later. It can include programs this one started that have ended.",
		],
		[
			"Network",
			"Data sent and received. Apps with their own network show the app's total. Programs of the host count TCP only.",
		],
		[
			"NAS",
			"Shares this process had files or folders open on when neod last looked.",
		],
	])("explains %s", async (column, text) => {
		const user = userEvent.setup();
		renderTab();
		show();
		await user.click(screen.getByRole("button", { name: `About ${column}` }));
		expect(screen.getByText(text)).toBeTruthy();
	});

	it("explains all four at once on a phone", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		renderTab();
		show();
		await user.click(screen.getByRole("button", { name: "About the columns" }));
		const help = screen.getByRole("dialog", { name: "About the columns" });
		for (const column of ["Read: ", "Write: ", "Network: ", "NAS: "])
			expect(help.textContent).toContain(column);
	});
});

describe("what the server says about the list", () => {
	it("is not available while the helper never answered", () => {
		renderTab();
		send({
			kind: "unavailable",
			message: "The host did not answer",
			answer: sample().answer,
			shares: [],
		});
		expect(screen.getByText("The process list is not available")).toBeTruthy();
		expect(
			screen.getByText("The host did not answer. neod tries again on its own."),
		).toBeTruthy();
		expect(screen.queryByRole("searchbox")).toBeNull();
		expect(screen.queryByRole("table")).toBeNull();
	});

	it("is old: dimmed and said so", () => {
		renderTab();
		show(ALL, { stale: true });
		expect(screen.getByText("Showing the last list")).toBeTruthy();
		expect(list().classList.contains("prc-stale")).toBe(true);
		expect(screen.queryByText("Live, every 3 s")).toBeNull();
		show();
		expect(screen.queryByText("Showing the last list")).toBeNull();
		expect(list().classList.contains("prc-stale")).toBe(false);
	});

	it("is cut: says so without numbers, which the server does not have", () => {
		renderTab();
		show(ALL, { truncated: true, totalProcesses: 2_500 });
		expect(
			screen.getByText("The list does not show every process of this host."),
		).toBeTruthy();
	});

	it("says that an old list is old", () => {
		renderTab();
		show(ALL, { stale: true });
		expect(
			screen.getByText(
				"The host did not answer the latest request. This list is old and updates when it answers again.",
			),
		).toBeTruthy();
	});
});

describe("asking the server", () => {
	it("asks again at once when the lease ends, and keeps the list", () => {
		renderTab();
		show();
		send({ kind: "lease-ended" });
		expect(subs).toHaveLength(2);
		expect(subs[0]?.unsubscribe).toHaveBeenCalled();
		expect(table()).toBeTruthy();
	});

	it("asks for nothing while the page is hidden", () => {
		visibility = "hidden";
		renderTab();
		expect(subs).toHaveLength(0);
		visibility = "visible";
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(subs).toHaveLength(1);
		visibility = "hidden";
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(subs[0]?.unsubscribe).toHaveBeenCalled();
	});

	it("asks for nothing while its window is minimised", () => {
		renderTab({ visible: false });
		expect(subs).toHaveLength(0);
	});

	it("stops when the tab goes away", () => {
		renderTab().unmount();
		expect(subs[0]?.unsubscribe).toHaveBeenCalled();
	});

	it("says that the connection dropped, and tries again after a server error", () => {
		vi.useFakeTimers();
		try {
			renderTab();
			show();
			act(() => {
				last().observer.onConnectionStateChange?.({ state: "connecting" });
			});
			expect(screen.getByText("Reconnecting")).toBeTruthy();
			show();
			expect(screen.queryByText("Reconnecting")).toBeNull();
			act(() => {
				last().observer.onError?.(new Error("closed"));
			});
			expect(screen.getByText("Reconnecting")).toBeTruthy();
			act(() => {
				vi.advanceTimersByTime(5100);
			});
			expect(subs).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("asks for the 12 h sign-in when the server wants it, then subscribes again", async () => {
		mocks.confirm.mockResolvedValue(undefined);
		renderTab();
		await act(async () => {
			last().observer.onError?.(confirmRequiredError());
		});
		expect(mocks.confirm).toHaveBeenCalledTimes(1);
		expect(subs).toHaveLength(2);
		show();
		expect(table()).toBeTruthy();
	});

	it("says so when the sign-in is not confirmed, and Try again asks once more", async () => {
		const user = userEvent.setup();
		mocks.confirm.mockRejectedValueOnce(new Error("cancelled"));
		renderTab();
		await act(async () => {
			last().observer.onError?.(confirmRequiredError());
		});
		expect(screen.getByText("The process list was not opened")).toBeTruthy();
		expect(screen.getByText(/Confirm your sign-in/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(subs).toHaveLength(2);
	});

	it("shows the server's refusal in its own words and does not retry on a timer", () => {
		vi.useFakeTimers();
		try {
			renderTab();
			act(() => {
				last().observer.onError?.(
					trpcError(
						"Too many process lists are open. Close one and try again.",
						"UNAVAILABLE",
					),
				);
			});
			expect(screen.getByText(/Too many process lists are open/)).toBeTruthy();
			act(() => {
				vi.advanceTimersByTime(60_000);
			});
			expect(subs).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("asks a refused list once more when this network may do more", () => {
		renderTab();
		act(() => {
			last().observer.onError?.(
				trpcError("Not from this network.", "FORBIDDEN"),
			);
		});
		expect(screen.getByText(/Not from this network/)).toBeTruthy();
		act(() => allowedMore());
		expect(subs).toHaveLength(2);
		show();
		expect(screen.queryByText(/Not from this network/)).toBeNull();
		act(() => allowedMore());
		expect(subs).toHaveLength(2);
	});
});

describe("on a phone", () => {
	beforeEach(() => {
		mockViewport(false);
	});
	const card = (name: string) => {
		const found = [...document.querySelectorAll(".prc-card")].find(
			(c) => c.querySelector("b")?.textContent?.replace(/^[▸▾]/, "") === name,
		);
		if (!found) throw new Error(`no card ${name}`);
		return found as HTMLElement;
	};

	it("shows cards: name, app, read and write, NAS chips", () => {
		renderTab();
		show();
		expect(screen.queryByRole("table")).toBeNull();
		expect(card("immich-server").textContent).toBe(
			"immich-serverimmich › immich-serverRead 12.4 MB/sWrite 310 kB/sphotos · 12 files",
		);
		expect(card("Kernel").tagName).toBe("DIV");
		expect(screen.getByText(/passwords and tokens/)).toBeTruthy();
	});

	it.each([
		["cpu", "CPU 38.2%"],
		["mem", "640 MB"],
		["net", "↓ 42 kB/s ↑ 1.1 MB/s"],
	])("adds the value it is ordered by: %s", async (key, value) => {
		const user = userEvent.setup();
		renderTab();
		show();
		await user.selectOptions(orderBy(), key);
		expect(card("immich-server").textContent).toContain(value);
	});

	it("unfolds an app and opens the details", async () => {
		const user = userEvent.setup();
		renderTab();
		show([
			PG1,
			{
				...PG1,
				pid: 4411,
				startTime: 4511,
				net: PG1.net && { ...PG1.net, rxBps: 5 * KB },
			},
		]);
		await user.click(screen.getByRole("switch", { name: "Group by app" }));
		await user.click(card("immich"));
		await user.click(
			document.querySelector(".prc-card.prc-child") as HTMLElement,
		);
		expect((await screen.findByRole("dialog")).textContent).toContain(
			"This process shares its network with 2 others in immich › database.",
		);
	});
});

/** A share whose judgement says that the last look did not see everything. */
const partialShare = () =>
	share("photos", {
		judgement: { ...share("photos").judgement, partial: true },
	});
const NOT_ALL_READ =
	"neod could not see everything just now, so it cannot say that no files are open.";
const NOT_ALL_READ_LIST =
	"neod could not see everything just now, so it cannot say that no process has files open on a NAS share.";

describe("rows that change places while held", () => {
	it("shows a process once when it is folded into its app", async () => {
		const user = userEvent.setup();
		renderTab();
		show([PG1]);
		await user.click(screen.getByRole("switch", { name: "Group by app" }));
		await user.click(rowOf("immich"));
		fireEvent.pointerEnter(list(), { pointerType: "mouse" });
		const late = proc({ pid: 9, name: "sh", command: "", user: "" });
		show([PG1, late]);
		show([PG1, { ...late, command: "sh -c true", user: "0", app: PG1.app }]);
		expect(rowNames()).toEqual(["immich", "postgres", "sh"]);
	});
});

describe("after the details close", () => {
	const a = proc({ pid: 1, name: "a", readBps: 3 * MB });
	const b = proc({ pid: 2, name: "b", readBps: 2 * MB });
	const c = proc({ pid: 3, name: "c", readBps: 1 * MB });
	const faster = { ...c, readBps: 9 * MB };
	const button = (name: string) => within(rowOf(name)).getByRole("button");
	/** Radix gives its own focus back one task after the dialog is gone. */
	const settled = () =>
		act(() => new Promise<void>((done) => setTimeout(done, 20)));
	const openByKeyboard = async (name: string) => {
		const user = userEvent.setup();
		renderTab();
		show([a, b, c]);
		act(() => {
			fireEvent.keyDown(document.body, { key: "Tab" });
			button(name).focus();
		});
		await user.keyboard("{Enter}");
		await screen.findByRole("dialog");
		await settled();
		return user;
	};
	const close = async (user: ReturnType<typeof userEvent.setup>) => {
		await user.keyboard("{Escape}");
		await settled();
		expect(screen.queryByRole("dialog")).toBeNull();
	};

	it("the keyboard focus is back on the row, and the order still holds", async () => {
		const user = await openByKeyboard("b");
		show([a, b, faster]);
		await close(user);
		expect(document.activeElement).toBe(button("b"));
		expect(rowNames()).toEqual(["a", "b", "c"]);
		expect(screen.getByText("Live, order held")).toBeTruthy();
		await user.click(search());
		expect(rowNames()).toEqual(["c", "a", "b"]);
	});

	// An app window makes its body inert while a dialog is open, and lifts that one draw after the dialog is gone.
	// jsdom lets an inert element take the focus, so the case looks at when it is asked to.
	it("waits for the window to stop being inert, and holds the order until then", async () => {
		const user = await openByKeyboard("b");
		const windowBody = list().closest(".prc")?.parentElement as HTMLElement;
		windowBody.setAttribute("inert", "");
		show([a, b, faster]);
		await close(user);
		expect(document.activeElement).not.toBe(button("b"));
		expect(rowNames()).toEqual(["a", "b", "c"]);
		windowBody.removeAttribute("inert");
		await settled();
		await settled();
		expect(document.activeElement).toBe(button("b"));
		expect(rowNames()).toEqual(["a", "b", "c"]);
	});

	it("goes to the next row when the process has ended", async () => {
		const user = await openByKeyboard("a");
		show([b, faster]);
		await close(user);
		expect(document.activeElement).toBe(button("b"));
		expect(rowNames()).toEqual(["a", "b", "c"]);
		// and stays there when the ended one leaves with the hold
		await user.click(search());
		expect(rowNames()).toEqual(["c", "b"]);
	});

	it("goes to the row above when the last one has ended", async () => {
		const user = await openByKeyboard("c");
		show([a, b]);
		await close(user);
		expect(document.activeElement).toBe(button("b"));
	});

	it("goes back to the card on a phone", async () => {
		mockViewport(false);
		const user = userEvent.setup();
		renderTab();
		show([a, b]);
		const card = () =>
			document.querySelector('.prc-card[data-row="2:102"]') as HTMLElement;
		act(() => {
			fireEvent.keyDown(document.body, { key: "Tab" });
			card().focus();
		});
		await user.keyboard("{Enter}");
		await screen.findByRole("dialog");
		await close(user);
		expect(document.activeElement).toBe(card());
	});
});

describe("when not everything was looked at", () => {
	it("does not say that no files are open, in the details", async () => {
		const user = userEvent.setup();
		renderTab();
		show([CADDY], { shares: [partialShare()] });
		await user.click(rowOf("caddy"));
		const panel = await screen.findByRole("dialog");
		expect(panel.textContent).toContain(NOT_ALL_READ);
		expect(panel.textContent).not.toContain("No files open on a NAS share.");
	});

	it("does not say that no process has files open", async () => {
		const user = userEvent.setup();
		renderTab();
		show([CADDY], { shares: [partialShare()] });
		await user.click(screen.getByRole("button", { name: "Using the NAS" }));
		expect(screen.getByText(NOT_ALL_READ_LIST)).toBeTruthy();
		expect(
			screen.queryByText("No process has files open on a NAS share right now."),
		).toBeNull();
	});

	it("still says that a search matched nothing under the NAS filter", async () => {
		const user = userEvent.setup();
		renderTab();
		show([CADDY], { shares: [partialShare()] });
		await user.click(screen.getByRole("button", { name: "Using the NAS" }));
		await user.type(search(), "caddy");
		expect(
			screen.getByText(
				"No listed process under “Using the NAS” matches “caddy”.",
			),
		).toBeTruthy();
		expect(screen.queryByText(NOT_ALL_READ_LIST)).toBeNull();
	});

	it("keeps the chips of what was seen", () => {
		renderTab();
		show([IMMICH], { shares: [partialShare()] });
		expect(cells("immich-server").at(-1)).toBe("photos · 12 files");
	});
});

describe("a list without every process", () => {
	it("calls no missing process ended", async () => {
		const user = userEvent.setup();
		renderTab();
		show([IMMICH, CADDY], { truncated: true });
		await user.click(rowOf("immich-server"));
		const panel = await screen.findByRole("dialog");
		show([CADDY], { truncated: true });
		expect(panel.textContent).toContain(
			"The list does not show every process of this host.",
		);
		expect(panel.textContent).not.toContain("This process has ended.");
		expect(panel.textContent).toContain("CPU – · Memory –");
		expect(panel.textContent).toContain(NOT_ALL_READ);
		expect(rowOf("immich-server").dataset.ended).toBeUndefined();
		// by the element: the open drawer hides the list from role queries
		expect(
			[...rowOf("immich-server").querySelectorAll("td")]
				.slice(2, 4)
				.map((td) => td.textContent),
		).toEqual(["–", "–"]);
	});

	it.each([
		["plex", "All", "No listed process matches “plex”."],
		[
			"",
			"Reading or writing",
			"No listed process is reading or writing right now.",
		],
		[
			"",
			"Using the network",
			"No listed process is using the network right now.",
		],
	])("claims nothing about all of them: “%s” %s", async (query, chip, text) => {
		const user = userEvent.setup();
		renderTab();
		show([{ ...JELLYFIN, net: null }], { truncated: true });
		await user.click(screen.getByRole("button", { name: chip }));
		if (query) await user.type(search(), query);
		expect(screen.getByText(text)).toBeTruthy();
	});
});

describe("open details that are not current", () => {
	const OLD = "These values are not current.";
	const open = async () => {
		const user = userEvent.setup();
		renderTab();
		show([IMMICH]);
		await user.click(rowOf("immich-server"));
		return screen.findByRole("dialog");
	};

	it("say so while the list is stale", async () => {
		const panel = await open();
		expect(panel.textContent).not.toContain(OLD);
		show([IMMICH], { stale: true });
		expect(panel.textContent).toContain(OLD);
		show([IMMICH]);
		expect(panel.textContent).not.toContain(OLD);
	});

	it("say so while reconnecting and when the list is not available", async () => {
		const panel = await open();
		act(() => {
			last().observer.onConnectionStateChange?.({ state: "connecting" });
		});
		expect(panel.textContent).toContain(OLD);
		send({
			kind: "unavailable",
			message: "The host did not answer",
			answer: sample().answer,
			shares: [],
		});
		expect(panel.textContent).toContain(OLD);
		expect(panel.textContent).not.toContain("This process has ended.");
	});

	it("say that the process has ended", async () => {
		const panel = await open();
		show([CADDY]);
		expect(panel.textContent).toContain("This process has ended.");
		expect(panel.textContent).toContain("No files open on a NAS share.");
	});
});

describe("empty sentences", () => {
	it("names the filter when a search finds nothing under it", async () => {
		const user = userEvent.setup();
		renderTab();
		show();
		await user.click(screen.getByRole("button", { name: "Using the NAS" }));
		await user.type(search(), "caddy");
		expect(
			screen.getByText("No process under “Using the NAS” matches “caddy”."),
		).toBeTruthy();
	});

	it.each(["Reading or writing", "Using the network"])(
		"claims no rates before the second look: %s",
		async (chip) => {
			const user = userEvent.setup();
			renderTab();
			show([{ ...JELLYFIN, net: null }], { windowMs: 0 });
			await user.click(screen.getByRole("button", { name: chip }));
			expect(screen.getByText("neod is taking its first look.")).toBeTruthy();
		},
	);

	it("says that a shared network counts only in Group by app", async () => {
		const user = userEvent.setup();
		renderTab();
		show([PG1]);
		await user.click(screen.getByRole("button", { name: "Using the network" }));
		expect(
			screen.getByText(
				"No process with a network of its own is using the network right now. Processes that share an app's network are counted only in Group by app.",
			),
		).toBeTruthy();
	});
});

describe("the first look on an idle server", () => {
	const FIRST = "neod is taking its first look.";
	const NOBODY = "No process has files open on a NAS share right now.";
	const NONE = "No files open on a NAS share.";
	const usingTheNas = () =>
		userEvent.click(screen.getByRole("button", { name: "Using the NAS" }));

	it("does not say that no process has files open", async () => {
		renderTab();
		show([CADDY]);
		await usingTheNas();
		expect(screen.getByText(FIRST)).toBeTruthy();
		expect(screen.queryByText(NOBODY)).toBeNull();
		show([CADDY]);
		expect(screen.getByText(NOBODY)).toBeTruthy();
	});

	it("does not say that no files are open, in the details", async () => {
		renderTab();
		show([CADDY]);
		await userEvent.click(rowOf("caddy"));
		const panel = await screen.findByRole("dialog");
		expect(panel.textContent).toContain(FIRST);
		expect(panel.textContent).not.toContain(NONE);
		show([CADDY]);
		expect(panel.textContent).toContain(NONE);
	});

	it("takes a first event with open files as a look", async () => {
		renderTab();
		show([IMMICH, CADDY]);
		await userEvent.click(rowOf("caddy"));
		expect((await screen.findByRole("dialog")).textContent).toContain(NONE);
	});

	it("is the first look again after the connection dropped", async () => {
		renderTab();
		show([CADDY]);
		show([CADDY]);
		await usingTheNas();
		expect(screen.getByText(NOBODY)).toBeTruthy();
		act(() => {
			last().observer.onConnectionStateChange?.({ state: "connecting" });
		});
		show([CADDY]);
		expect(screen.getByText(FIRST)).toBeTruthy();
	});

	// the server never read the NFS tables: it answers "first look" with no share, however long it goes on
	const unread = { answer: answer({ state: "first-look" }), shares: [] };

	it("goes on while the server has never seen the shares, however many lists came", async () => {
		renderTab();
		show([CADDY], unread);
		show([CADDY], unread);
		await usingTheNas();
		expect(screen.getByText(FIRST)).toBeTruthy();
		expect(screen.queryByText(NOBODY)).toBeNull();
	});

	it("goes on in the details too", async () => {
		renderTab();
		show([CADDY], unread);
		show([CADDY], unread);
		await userEvent.click(rowOf("caddy"));
		const panel = await screen.findByRole("dialog");
		expect(panel.textContent).toContain(FIRST);
		expect(panel.textContent).not.toContain(NONE);
	});

	it("is not the first look again after the lease was renewed", async () => {
		renderTab();
		show([CADDY]);
		show([CADDY]);
		await usingTheNas();
		send({ kind: "lease-ended" });
		show([CADDY]);
		expect(screen.getByText(NOBODY)).toBeTruthy();
	});
});

describe("a focused row that is taken away", () => {
	it("lets go of the order", () => {
		renderTab();
		show([PG1]);
		fireEvent.click(screen.getByRole("switch", { name: "Group by app" }));
		const late = proc({ pid: 9, name: "sh", command: "", user: "" });
		show([PG1, late]);
		act(() => {
			within(rowOf("sh")).getByRole("button").focus();
		});
		expect(screen.getByText("Live, order held")).toBeTruthy();
		// described now, and folded into immich: its row on the top is gone
		show([PG1, { ...late, command: "sh -c true", user: "0", app: PG1.app }]);
		expect(rowNames()).toEqual(["immich"]);
		expect(screen.getByText("Live, every 3 s")).toBeTruthy();
	});
});

describe("drawing again", () => {
	it("skips the rows that say the same as before", () => {
		renderTab();
		show([IMMICH]);
		mocks.chips.mockClear();
		show([{ ...IMMICH }]);
		expect(mocks.chips).not.toHaveBeenCalled();
		show([{ ...IMMICH, cpuPct: 12 }]);
		expect(mocks.chips).toHaveBeenCalled();
	});

	it("opens the details of the process as it is now", async () => {
		const user = userEvent.setup();
		renderTab();
		show([IMMICH]);
		// the row says the same, so it is not drawn again; the user of the process is only in the details
		show([{ ...IMMICH, user: "1000" }]);
		await user.click(rowOf("immich-server"));
		expect((await screen.findByRole("dialog")).textContent).toContain(
			"User: 1000",
		);
	});
});

describe("for a screen reader", () => {
	it("names a row by the process, with the command line beside it", () => {
		renderTab();
		show([CADDY]);
		expect(
			screen.getByRole("button", {
				name: "caddy",
				description: "/opt/neo/caddy/caddy run",
			}),
		).toBeTruthy();
	});

	it("announces that the order holds", () => {
		renderTab();
		show([CADDY]);
		const status = screen
			.getByText("Live, every 3 s")
			.closest('[role="status"]');
		expect(status).not.toBeNull();
		fireEvent.pointerEnter(list(), { pointerType: "mouse" });
		expect(status?.textContent).toBe("Live, order held");
		show([CADDY], { stale: true });
		expect(status?.isConnected).toBe(true);
		expect(status?.textContent).toBe("");
	});

	it("says what In use means", async () => {
		const user = userEvent.setup();
		renderTab();
		show([IMMICH]);
		await user.click(rowOf("immich-server"));
		const panel = await screen.findByRole("dialog");
		expect(panel.querySelector(".sr-only")?.textContent).toContain(
			"Its read or write position moved 24 MB since the last look.",
		);
	});
});

describe("what the parts to come need", () => {
	it("keeps the answer and the shares of a list that is not available", () => {
		const { result } = renderHook(() => useOverview("nas"), {
			wrapper: ({ children }) => (
				<QueryClientProvider client={new QueryClient()}>
					{children}
				</QueryClientProvider>
			),
		});
		expect(last().input).toEqual({ view: "nas" });
		send({
			kind: "unavailable",
			message: "The host did not answer",
			answer: sample().answer,
			shares: [share("photos")],
		});
		expect(result.current.unavailable?.answer).toEqual(sample().answer);
		expect(result.current.unavailable?.shares).toEqual([share("photos")]);
	});

	it("gives a share its colour by name, wherever it stands in the list", () => {
		const media = () =>
			rowOf("jellyfin").querySelector(".prc-sq")?.getAttribute("data-s");
		renderTab();
		show([JELLYFIN]);
		const before = media();
		show([{ ...JELLYFIN, cpuPct: 9 }], {
			shares: [share("media"), share("backups"), share("photos")],
		});
		expect(media()).toBe(before);
	});
});

/* ---- the NAS line and the NAS part -------------------------------------------------------------- */

const PHOTOS = () =>
	judged(
		"photos",
		{
			traffic: "data",
			named: "likely",
			holders: [
				holder("immich-server", "likely", { moved: true }),
				holder("python3", "possible"),
			],
		},
		{
			readBps: 12 * MB,
			requestsPerSec: 140,
			ops: { data: 820, list: 6, check: 14 },
		},
	);
const busy = () => ({
	answer: BUSY,
	shares: [PHOTOS(), share("media"), share("backups")],
});
const LINE = "NAS: photos reads 12 MB/s, likely immich-server";
const nasLine = () =>
	screen.getByRole("button", { name: /, open NAS$/ }) as HTMLElement;
const noNasLine = () => screen.queryByRole("button", { name: /, open NAS$/ });
const part = (name: "Processes" | "NAS") =>
	within(screen.getByRole("group", { name: "Part" })).getByRole("button", {
		name,
	});
const openNas = async (processes: ProcessUse[] = [IMMICH, ML], over = {}) => {
	const user = userEvent.setup();
	renderTab();
	await user.click(part("NAS"));
	show(processes, { ...busy(), ...over });
	return user;
};
const card = (name: string) =>
	screen.getByRole("region", { name, hidden: true });

describe("the NAS line", () => {
	it("stands between the parts and the search, and opens the NAS part", async () => {
		const user = userEvent.setup();
		renderTab();
		show([IMMICH, ML], busy());
		const line = nasLine();
		expect(line.getAttribute("aria-label")).toBe(`${LINE}, open NAS`);
		expect(line.textContent).toContain(LINE);
		const after = Node.DOCUMENT_POSITION_FOLLOWING;
		expect(part("NAS").compareDocumentPosition(line) & after).toBeTruthy();
		expect(line.compareDocumentPosition(search()) & after).toBeTruthy();
		await user.click(line);
		expect(last().input).toEqual({ view: "nas" });
		expect(subs[0]?.unsubscribe).toHaveBeenCalled();
		expect(part("NAS").getAttribute("aria-pressed")).toBe("true");
		expect(document.activeElement).toBe(part("NAS"));
		expect(noNasLine()).toBeNull();
	});

	it("stays under a search, a filter, the groups and an empty list", async () => {
		const user = userEvent.setup();
		renderTab();
		show([CADDY], busy());
		await user.type(search(), "nothing like it");
		expect(screen.getByText("No process matches")).toBeTruthy();
		expect(nasLine()).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Using the NAS" }));
		await user.click(screen.getByRole("switch", { name: "Group by app" }));
		expect(nasLine()).toBeTruthy();
	});

	it("keeps its height while nothing is known, and is absent without a share", () => {
		const view = renderTab();
		const place = () => view.container.querySelector(".prc-nasline");
		expect(place()).not.toBeNull();
		expect(noNasLine()).toBeNull();
		show([CADDY], { answer: answer({ state: "no-shares" }), shares: [] });
		expect(place()).toBeNull();
		expect(noNasLine()).toBeNull();
	});

	it("is dimmed while the list is old", () => {
		renderTab();
		show([IMMICH], busy());
		expect(nasLine().classList).not.toContain("prc-stale");
		show([IMMICH], { ...busy(), stale: true });
		expect(nasLine().classList).toContain("prc-stale");
	});

	it("is read out when the state, the share or the program changes, not at every rate", () => {
		renderTab();
		show([IMMICH], busy());
		const said = () =>
			document.querySelector('.prc-nasline [role="status"]')?.textContent;
		expect(said()).toBe(LINE);
		show([IMMICH], { ...busy(), answer: { ...BUSY, rateBps: 30 * MB } });
		expect(nasLine().textContent).toContain("30 MB/s");
		expect(said()).toBe(LINE);
		show([IMMICH], {
			...busy(),
			answer: { ...BUSY, who: null, why: "holders", file: null },
		});
		expect(said()).toBe(
			"NAS: photos reads 12 MB/s, no program with a file open there fits",
		);
	});

	it("speaks for a server whose process list is not available", () => {
		renderTab();
		send({
			kind: "unavailable",
			message: "The host did not answer",
			answer: { ...BUSY, who: null, why: "no-list", file: null },
			shares: busy().shares,
		});
		expect(nasLine().textContent).toContain(
			"NAS: photos reads 12 MB/s, program not known",
		);
	});

	it("is not there when the list was refused", () => {
		const view = renderTab();
		act(() => {
			last().observer.onError?.(
				trpcError("Too many process lists are open.", "UNAVAILABLE"),
			);
		});
		expect(view.container.querySelector(".prc-nasline")).toBeNull();
	});
});

describe("the NAS part", () => {
	it("answers first, explains the badges and shows a card per share", async () => {
		await openNas([IMMICH, ML, JELLYFIN], {
			shares: [
				PHOTOS(),
				judged("media", { holders: [holder("jellyfin", "open")] }),
				share("backups", { mounted: false }),
			],
		});
		expect(
			screen.getByRole("heading", {
				name: "This server is using the NAS now: photos reads 12 MB/s, likely immich-server.",
			}),
		).toBeTruthy();
		expect(
			screen.getByText(
				"immich-server is reading IMG_0412.HEIC right now: its position in the file moved since the last look. The other programs below read less, or only hold files open.",
			),
		).toBeTruthy();
		expect(
			screen.getByText(
				"Has a file open there, and its reading or writing fits the traffic best.",
			),
		).toBeTruthy();
		const photos = card("photos");
		expect(photos.textContent).toContain(
			"Reads 12 MB/s · Writes 0 B/s · 140 requests/s",
		);
		expect(photos.textContent).toContain(
			"In the last 6 s: 820 data, 6 folder listings, 14 checks",
		);
		expect(photos.textContent).toContain("Who works on this share");
		const people = within(photos).getAllByRole("button");
		expect(people.map((b) => b.textContent)).toEqual([
			"immich-server",
			"python3",
		]);
		expect(photos.textContent).toContain(
			"Read 12.4 MB/s · Write 310 kBall disks and shares".replace("kB", "kB/s"),
		);
		expect(photos.textContent).toContain("/2024/IMG_0412.HEIC");
		expect(within(photos).getAllByText("In use")).toHaveLength(2);
		expect(photos.textContent).toContain("and 7 more");
		expect(card("media").textContent).toContain("Has files open");
		expect(card("backups").textContent).toContain(
			"Not mounted right now: nothing reaches the NAS through this share.",
		);
		expect(document.body.textContent).toContain(
			"it is shown as likely or possible, never as certain.",
		);
		expect(screen.queryByRole("table")).toBeNull();
		expect(screen.queryByRole("searchbox")).toBeNull();
	});

	it("says that the server is not using the NAS, and points to the History", async () => {
		await openNas([], {
			answer: answer(),
			shares: [share("photos"), share("media")],
		});
		expect(
			screen.getByRole("heading", {
				name: /^This server is not using the NAS right now\./,
			}),
		).toBeTruthy();
		expect(document.body.textContent).toContain("Was it busy earlier?");
		expect(
			screen.getByRole("button", { name: "Look at the History" }),
		).toBeTruthy();
	});

	it("says it is taking its first look before the first list, and on an idle server's first one", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(part("NAS"));
		expect(
			screen.getByRole("heading", {
				name: "neod is taking its first look at the NAS.",
			}),
		).toBeTruthy();
		const idle = { answer: answer(), shares: [share("photos")] };
		show([], idle);
		expect(card("photos").textContent).toContain(
			"neod is taking its first look.",
		);
		expect(document.body.textContent).not.toContain(
			"No process on this server has a file open here.",
		);
		show([], idle);
		expect(card("photos").textContent).toContain(
			"No process on this server has a file open here.",
		);
	});

	it("offers Storage when no share is set up", async () => {
		await openNas([], { answer: answer({ state: "no-shares" }), shares: [] });
		expect(
			screen.getByRole("heading", { name: "No NAS share is set up." }),
		).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "Open Storage" }).getAttribute("href"),
		).toBe("/disk/nas");
	});

	it("opens the details of a program and gives the focus back to it", async () => {
		const user = await openNas();
		const button = () =>
			screen.getByRole("button", { name: "python3", hidden: true });
		act(() => button().focus());
		await user.keyboard("{Enter}");
		const panel = await screen.findByRole("dialog");
		expect(panel.textContent).toContain("python3 (process 4302)");
		await user.keyboard("{Escape}");
		await vi.waitFor(() => expect(document.activeElement).toBe(button()));
	});

	it("does not call a process ended that only closed its file", async () => {
		const user = await openNas();
		await user.click(screen.getByRole("button", { name: "python3" }));
		const panel = await screen.findByRole("dialog");
		// the NAS view lists only who holds something: python3 is gone from it
		show([IMMICH], busy());
		expect(panel.textContent).toContain(
			"This process is not in the NAS list any more. It may have closed its files or ended.",
		);
		expect(panel.textContent).not.toContain("This process has ended.");
		expect(panel.textContent).toContain("CPU – · Memory –");
	});

	it("is dimmed and says why while the list is old or the connection is gone", async () => {
		await openNas();
		const body = () => document.querySelector(".prc-nas") as HTMLElement;
		expect(body().classList).not.toContain("prc-stale");
		show([IMMICH], { ...busy(), stale: true });
		expect(body().classList).toContain("prc-stale");
		expect(screen.getByText("Showing the last list")).toBeTruthy();
		act(() => {
			last().observer.onConnectionStateChange?.({ state: "connecting" });
		});
		expect(screen.getByText("Reconnecting")).toBeTruthy();
	});

	it("names no program and claims nothing about them without a process list", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(part("NAS"));
		send({
			kind: "unavailable",
			message: "The host did not answer",
			answer: { ...BUSY, who: null, why: "no-list", file: null },
			shares: busy().shares,
		});
		expect(
			screen.getByRole("heading", {
				name: "This server is using the NAS now (photos, 12 MB/s). The process list is not available, so no program can be named.",
			}),
		).toBeTruthy();
		expect(card("photos").textContent).toContain(
			"The process list is not available, so it is not known who has files open here.",
		);
		expect(within(card("photos")).queryByRole("button")).toBeNull();
	});

	it("says the server's words when the list was refused", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(part("NAS"));
		act(() => {
			last().observer.onError?.(
				trpcError("Too many process lists are open.", "UNAVAILABLE"),
			);
		});
		expect(screen.getByText("Too many process lists are open.")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	});

	it("reads the answer out when its subject changes", async () => {
		await openNas();
		const said = () =>
			document.querySelector('.prc-nas [role="status"]')?.textContent;
		const before = said();
		expect(before).toContain("likely immich-server.");
		show([IMMICH, ML], { ...busy(), answer: { ...BUSY, rateBps: 30 * MB } });
		expect(said()).toBe(before);
		show([IMMICH, ML], { ...busy(), answer: answer() });
		expect(said()).toContain("is not using the NAS");
	});

	it("keeps the search and the filter of the list for the way back", async () => {
		const user = userEvent.setup();
		renderTab();
		show([IMMICH, CADDY]);
		await user.type(search(), "immich");
		await user.click(part("NAS"));
		await user.click(part("Processes"));
		expect(last().input).toEqual({ view: "processes" });
		// nothing of the other view passes for the list
		expect(screen.getByText("Reading the process list…")).toBeTruthy();
		show([IMMICH, CADDY]);
		expect((search() as HTMLInputElement).value).toBe("immich");
		expect(rowNames()).toEqual(["immich-server"]);
	});

	it("has no accessibility violations", async () => {
		await openNas();
		const found = await axe(document.body);
		expect(
			found.violations.map((v) => v.id).filter((id) => id !== "region"),
		).toEqual([]);
	});
});

describe("the order on the NAS cards holds while somebody works with them", () => {
	const jellyfin = { ...JELLYFIN, readBps: MB };
	const browser = (readBps: number) => ({ ...FILEBROWSER, readBps });
	const rsync = proc({
		pid: 7000,
		name: "rsync",
		readBps: 9 * MB,
		nas: FILEBROWSER.nas,
	});
	const media = () => card("media");
	const names = () =>
		[...media().querySelectorAll(".prc-person button")].map(
			(b) => b.textContent,
		);
	const person = (name: string) =>
		within(media()).getByRole("button", { name, hidden: true });
	const cardsList = () => document.querySelector(".prc-shares") as HTMLElement;

	it("under the pointer: values go on, a new one comes at the bottom, one that left stays", async () => {
		await openNas([jellyfin, browser(0)]);
		fireEvent.pointerEnter(cardsList(), { pointerType: "mouse" });
		show([jellyfin, browser(5 * MB)], busy());
		expect(names()).toEqual(["jellyfin", "filebrowser"]);
		expect(media().textContent).toContain("Read 5.0 MB/s");

		show([browser(5 * MB), rsync], busy());
		expect(names()).toEqual(["jellyfin", "filebrowser", "rsync"]);
		const left = person("jellyfin").closest("li") as HTMLElement;
		expect(person("jellyfin").dataset.ended).toBe("true");
		expect(left.textContent).toContain("Read – · Write –");
		// what was there keeps its room, so that no row below moves under the pointer, but is neither seen nor read out
		const hidden = [...left.querySelectorAll<HTMLElement>("*")]
			.filter((e) => e.style.visibility === "hidden")
			.map((e) => e.textContent)
			.join(" ");
		expect(hidden).toContain("Has files open");
		expect(hidden).toContain("/Movies");
		expect(within(left).queryByRole("list")).toBeNull();
		// and nothing in it takes the keyboard
		expect(
			[...left.querySelectorAll<HTMLElement>("*")].filter(
				(e) => e.tabIndex >= 0 && e.closest('[style*="hidden"]'),
			),
		).toEqual([]);
		// it opens nothing any more
		fireEvent.click(person("jellyfin"));
		expect(screen.queryByRole("dialog")).toBeNull();

		fireEvent.pointerLeave(cardsList(), { pointerType: "mouse" });
		expect(names()).toEqual(["rsync", "filebrowser"]);
	});

	it("keeps the keyboard focus on a name, also when its program leaves the card", async () => {
		await openNas([jellyfin, browser(0)]);
		act(() => {
			// jsdom: what the keyboard focuses matches :focus-visible
			fireEvent.keyDown(document.body, { key: "Tab" });
			person("jellyfin").focus();
		});
		show([jellyfin, browser(5 * MB)], busy());
		expect(names()).toEqual(["jellyfin", "filebrowser"]);
		show([browser(5 * MB)], busy());
		expect(names()).toEqual(["jellyfin", "filebrowser"]);
		expect(document.activeElement).toBe(person("jellyfin"));
	});

	it("holds while the details are open, and until the focus is back", async () => {
		const user = await openNas([jellyfin, browser(0)]);
		act(() => person("jellyfin").focus());
		await user.keyboard("{Enter}");
		await screen.findByRole("dialog");
		show([jellyfin, browser(5 * MB)], busy());
		expect(names()).toEqual(["jellyfin", "filebrowser"]);
		await user.keyboard("{Escape}");
		await vi.waitFor(() =>
			expect(document.activeElement).toBe(person("jellyfin")),
		);
		expect(names()).toEqual(["jellyfin", "filebrowser"]);
	});
});

it("has no accessibility violations, as a table, as cards and with the details", async () => {
	const user = userEvent.setup();
	const view = renderTab();
	show();
	const desktop = await axe(view.container);
	expect(desktop.violations.map((v) => v.id)).toEqual([]);
	await user.click(rowOf("immich-server"));
	await screen.findByRole("dialog");
	const details = await axe(document.body);
	expect(
		details.violations.map((v) => v.id).filter((id) => id !== "region"),
	).toEqual([]);
	view.unmount();
	mockViewport(false);
	const phone = renderTab();
	show();
	const small = await axe(phone.container);
	expect(small.violations.map((v) => v.id)).toEqual([]);
});
