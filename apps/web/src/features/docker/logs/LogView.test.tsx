import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { type WindowApi, WindowContext } from "@/lib/window";
import { mockViewport } from "@/test/media";
import { container, logLine } from "../test-fixtures";
import { type LogContainer, LogView } from "./LogView";

const mocks = vi.hoisted(() => ({ stream: vi.fn(), hostInfo: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		docker: { logs: { stream: { subscribe: mocks.stream } } },
	},
}));

const WEB = "1a2b3c4d5e6f";
const DB = "6f5e4d3c2b1a";
const WEB2 = "2b3c4d5e6f70";

const web = container({
	id: WEB,
	name: "webapp-web-1",
	stack: "webapp",
	service: "web",
});
const db = container({
	id: DB,
	name: "webapp-db-1",
	stack: "webapp",
	service: "db",
});
const CONTAINERS: LogContainer[] = [web, db];

type Observer = {
	onData: (e: unknown) => void;
	onError?: (e: unknown) => void;
};
let observers: Observer[] = [];
const feed = (event: unknown) =>
	act(async () => {
		for (const o of observers) o.onData(event);
	});

/** Set by the view's harness: the containers the window lists change (a scale-up adds a replica). */
let setContainers: (c: LogContainer[]) => void = () => {};

function Harness({ initial }: { initial: LogContainer[] }) {
	const [list, setList] = useState(initial);
	setContainers = setList;
	return (
		<LogView source={{ stack: "webapp" }} containers={list} title="webapp" />
	);
}

async function renderView({
	visible = true,
	containers = CONTAINERS,
}: {
	visible?: boolean;
	containers?: LogContainer[];
} = {}) {
	const queryClient = new QueryClient();
	const value = { window: {} as WindowApi, visible };
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<WindowContext.Provider value={value}>
					<main>
						<Harness initial={containers} />
					</main>
				</WindowContext.Provider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	await screen.findByRole("log", { name: "Log output" });
}

beforeEach(() => {
	observers = [];
	mocks.stream.mockReset().mockImplementation((_i: unknown, o: Observer) => {
		observers.push(o);
		return { unsubscribe: () => {} };
	});
	mocks.hostInfo.mockReset().mockResolvedValue({ timeZone: "UTC" });
	mockViewport(true);
});

const log = () => screen.getByRole("log", { name: "Log output" });
const chip = (name: string) => screen.getByRole("button", { name });
const allChip = () =>
	within(screen.getByRole("group", { name: "Containers" })).getByRole(
		"button",
		{ name: "All" },
	);
const levelChip = (name: string) =>
	within(screen.getByRole("group", { name: "Level" })).getByRole("button", {
		name,
	});
const rowsText = () =>
	[...log().querySelectorAll(".dkr-ll:not(.is-skipped) .m")].map(
		(r) => r.textContent,
	);

/** Two containers with a line each, the web line first in time. */
const twoLines = () =>
	feed({
		kind: "snapshot",
		lines: [
			logLine({
				seq: 1,
				at: 1000,
				container: WEB,
				name: "webapp-web-1",
				text: "from web",
			}),
			logLine({
				seq: 1,
				at: 2000,
				container: DB,
				name: "webapp-db-1",
				service: "db",
				text: "from db",
			}),
		],
	});

describe("LogView", () => {
	it("merges two containers in time order and marks skipped lines", async () => {
		await renderView();
		await feed({
			kind: "snapshot",
			lines: [
				logLine({
					seq: 1,
					at: 3000,
					container: DB,
					name: "webapp-db-1",
					service: "db",
					text: "third",
				}),
				logLine({ seq: 1, at: 1000, text: "first" }),
				logLine({ seq: 2, at: 2000, text: "second" }),
			],
		});
		await feed({ kind: "skipped", count: 12 });
		expect(rowsText()).toEqual(["first", "second", "third"]);
		expect(screen.getByText("12 lines skipped")).toBeTruthy();
	});

	it("a reconnect replaces the lines without duplicates", async () => {
		await renderView();
		await feed({
			kind: "snapshot",
			lines: [
				logLine({ seq: 1, text: "one" }),
				logLine({ seq: 2, text: "two" }),
			],
		});
		await feed({ kind: "lines", lines: [logLine({ seq: 3, text: "three" })] });
		// The same line twice (a replay) is dropped; then a snapshot replaces everything.
		await feed({ kind: "lines", lines: [logLine({ seq: 3, text: "three" })] });
		expect(log().querySelectorAll(".dkr-ll")).toHaveLength(3);
		await feed({
			kind: "snapshot",
			lines: [
				logLine({ seq: 2, text: "two" }),
				logLine({ seq: 3, text: "three" }),
				logLine({ seq: 4, text: "four" }),
			],
		});
		expect(rowsText()).toEqual(["two", "three", "four"]);
	});

	it("filters by level, and the search term is marked", async () => {
		const user = userEvent.setup();
		await renderView();
		await feed({
			kind: "snapshot",
			lines: [
				logLine({ seq: 1, at: 1000, text: "GET /health ok" }),
				logLine({
					seq: 2,
					at: 2000,
					level: "error",
					text: "connection refused",
				}),
			],
		});
		await user.click(levelChip("Errors"));
		expect(within(log()).getByText(/connection/)).toBeTruthy();
		expect(within(log()).queryByText("GET /health ok")).toBeNull();
		await user.click(levelChip("All"));
		await user.type(
			screen.getByRole("searchbox", { name: "Search logs" }),
			"health",
		);
		expect(log().querySelector("mark")?.textContent).toBe("health");
		expect(within(log()).queryByText("connection refused")).toBeNull();
	});

	it("a plain click on a chip switches that container off, and on again", async () => {
		const user = userEvent.setup();
		await renderView();
		await twoLines();
		await user.click(chip("webapp-db-1"));
		expect(chip("webapp-db-1").getAttribute("aria-pressed")).toBe("false");
		expect(within(log()).queryByText("from db")).toBeNull();
		expect(within(log()).getByText("from web")).toBeTruthy();
		await user.click(chip("webapp-db-1"));
		expect(within(log()).getByText("from db")).toBeTruthy();
	});

	it("All shows every container again", async () => {
		const user = userEvent.setup();
		await renderView();
		await twoLines();
		await user.click(chip("webapp-db-1"));
		await user.click(chip("webapp-web-1"));
		expect(within(log()).queryByText("from web")).toBeNull();
		expect(within(log()).queryByText("from db")).toBeNull();
		await user.click(allChip());
		expect(within(log()).getByText("from web")).toBeTruthy();
		expect(within(log()).getByText("from db")).toBeTruthy();
	});

	it("a modifier click keeps only that container", async () => {
		await renderView();
		await twoLines();
		fireEvent.click(chip("webapp-db-1"), { metaKey: true });
		expect(within(log()).queryByText("from web")).toBeNull();
		expect(within(log()).getByText("from db")).toBeTruthy();
		expect(chip("webapp-db-1").getAttribute("aria-pressed")).toBe("true");
		expect(chip("webapp-web-1").getAttribute("aria-pressed")).toBe("false");
	});

	it("under 'only this one', a container the chips do not list (a replica added later) stays out; with All it shows", async () => {
		const user = userEvent.setup();
		await renderView();
		await twoLines();
		fireEvent.click(chip("webapp-db-1"), { metaKey: true });
		await feed({
			kind: "lines",
			lines: [
				logLine({
					seq: 9,
					at: 9000,
					container: WEB2,
					name: "webapp-web-2",
					text: "from a new replica",
				}),
			],
		});
		expect(within(log()).queryByText("from a new replica")).toBeNull();
		expect(within(log()).getByText("from db")).toBeTruthy();
		await user.click(allChip());
		expect(within(log()).getByText("from a new replica")).toBeTruthy();
	});

	it("under 'only this one', the chip of a replica that appears later is not pressed, and a click turns it on", async () => {
		const user = userEvent.setup();
		await renderView();
		await twoLines();
		fireEvent.click(chip("webapp-db-1"), { metaKey: true });
		const web2 = container({
			id: WEB2,
			name: "webapp-web-2",
			stack: "webapp",
			service: "web",
		});
		await act(async () => setContainers([web, db, web2]));
		expect(chip("webapp-web-2").getAttribute("aria-pressed")).toBe("false");
		await user.click(chip("webapp-web-2"));
		expect(chip("webapp-web-2").getAttribute("aria-pressed")).toBe("true");
		expect(chip("webapp-web-1").getAttribute("aria-pressed")).toBe("false");
	});

	it("with every chip on again, All is the selection", async () => {
		const user = userEvent.setup();
		await renderView();
		await twoLines();
		fireEvent.click(chip("webapp-db-1"), { metaKey: true });
		expect(allChip().getAttribute("aria-pressed")).toBe("false");
		await user.click(chip("webapp-web-1"));
		expect(allChip().getAttribute("aria-pressed")).toBe("true");
		expect(within(log()).getByText("from web")).toBeTruthy();
		expect(within(log()).getByText("from db")).toBeTruthy();
	});

	it("each line shows the name of its container, so replicas of one service differ", async () => {
		const web2 = container({
			id: WEB2,
			name: "webapp-web-2",
			stack: "webapp",
			service: "web",
		});
		await renderView({ containers: [web, web2] });
		await feed({
			kind: "snapshot",
			lines: [
				logLine({
					seq: 1,
					at: 1000,
					container: WEB,
					name: "webapp-web-1",
					text: "one",
				}),
				logLine({
					seq: 1,
					at: 2000,
					container: WEB2,
					name: "webapp-web-2",
					text: "two",
				}),
			],
		});
		const names = [...log().querySelectorAll(".dkr-ll .c")].map(
			(c) => c.textContent,
		);
		expect(names).toEqual(["webapp-web-1", "webapp-web-2"]);
		expect(chip("webapp-web-2")).toBeTruthy();
	});

	it("offers to stream only the selected containers when lines were skipped", async () => {
		const user = userEvent.setup();
		await renderView();
		await twoLines();
		await user.click(chip("webapp-web-1"));
		expect(
			screen.queryByRole("button", {
				name: "Stream only the selected containers",
			}),
		).toBeNull();
		await feed({ kind: "skipped", count: 40 });
		await user.click(
			screen.getByRole("button", {
				name: "Stream only the selected containers",
			}),
		);
		expect(mocks.stream).toHaveBeenLastCalledWith(
			{ containers: [DB], tail: 500 },
			expect.anything(),
		);
		expect(mocks.stream).toHaveBeenCalledTimes(2);
		expect(
			screen.getByRole("button", { name: "Stream all containers" }),
		).toBeTruthy();
	});

	it("does not offer the narrower stream without a selection", async () => {
		await renderView();
		await twoLines();
		await feed({ kind: "skipped", count: 40 });
		expect(
			screen.queryByRole("button", {
				name: "Stream only the selected containers",
			}),
		).toBeNull();
	});

	it("a hidden window streams nothing until it is shown", async () => {
		await renderView({ visible: false });
		expect(mocks.stream).not.toHaveBeenCalled();
	});

	it("a visible window subscribes to its source", async () => {
		await renderView();
		expect(mocks.stream).toHaveBeenCalledWith(
			{ stack: "webapp", tail: 500 },
			expect.anything(),
		);
	});

	it("says it is reconnecting when the link breaks", async () => {
		await renderView();
		await feed({ kind: "snapshot", lines: [logLine({ seq: 1 })] });
		await act(async () => {
			for (const o of observers) o.onError?.(new Error("closed"));
		});
		expect(await screen.findByText("reconnecting")).toBeTruthy();
	});

	it("has no accessibility violations", async () => {
		await renderView();
		await feed({ kind: "snapshot", lines: [logLine({ seq: 1 })] });
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});
