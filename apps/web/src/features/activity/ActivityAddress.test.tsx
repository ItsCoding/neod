import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
	useRouterState,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { tileDef } from "@/features/home/tiles/registry";
import { mockViewport } from "@/test/media";
import { ActivityPage } from "./ActivityPage";
import { resetBoxChoice } from "./box-choice";
import { fromOutside } from "./box-context";
import { BOX, HERE, SECOND } from "./box-test-support";
import { resetHardwareBuffer } from "./hardware/useHardware";

// The computer on the screen is in the address, so that a reload, Back and a copied link show it again.

const server = await vi.hoisted(async () => {
	const { boxMocks } = await import("./box-test-support");
	return boxMocks();
});
const { mocks } = server;

vi.mock("@/lib/trpc", () => ({ trpcClient: server.client }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useConfirm: () => ({ requestConfirm: mocks.confirm }),
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

beforeEach(() => {
	server.reset();
	resetBoxChoice();
	resetHardwareBuffer();
	mockViewport(true);
});

/** The Activity rows of the page table, in short: the tab, the box and the range from the address. */
function Screen() {
	const { pathname, search } = useRouterState({ select: (s) => s.location });
	const [, , tab, named] = pathname.split("/");
	const query = search as { box?: string; range?: number };
	return (
		<main>
			<ActivityPage
				tab={tab}
				box={tab === "use" ? named : query.box}
				range={query.range === undefined ? undefined : String(query.range)}
			/>
		</main>
	);
}

/** Opens Activity at `href` with a history that had `before`, as the browser would load it. */
function open(href: string, ...before: string[]) {
	const root = createRootRoute({ component: Screen });
	const history = createMemoryHistory({ initialEntries: [...before, href] });
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({ getParentRoute: () => root, path: "$" }),
		]),
		history,
	});
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const rendered = render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<RouterProvider router={router} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...rendered, history, queryClient };
}

const address = (history: { location: { href: string } }) =>
	history.location.href;
const chip = async (name: RegExp) =>
	within(await screen.findByRole("group", { name: "Box" })).getByRole(
		"button",
		{ name },
	);
const tab = (name: RegExp) =>
	within(screen.getByRole("tablist", { name: "Activity sections" })).getByRole(
		"tab",
		{ name },
	);
const chosen = async (name: RegExp) =>
	waitFor(async () =>
		expect((await chip(name)).getAttribute("aria-pressed")).toBe("true"),
	);

describe("the computer is in the address", () => {
	it("names the box a click chose, and nothing for this server", async () => {
		const { history } = open("/activity");
		await userEvent.click(await chip(/second-box/));
		await waitFor(() => expect(address(history)).toBe(`/activity?box=${BOX}`));
		await userEvent.click(await chip(/neo-host/));
		await waitFor(() => expect(address(history)).toBe("/activity"));
	});

	it("stays in the tab links and in the address from tab to tab", async () => {
		const { history } = open(`/activity?box=${BOX}`);
		await chosen(/second-box/);
		expect(tab(/^Processes/).getAttribute("href")).toBe(
			`/activity/processes?box=${BOX}`,
		);
		expect(tab(/^Overview/).getAttribute("href")).toBe(`/activity?box=${BOX}`);
		expect(tab(/^Disk use/).getAttribute("href")).toBe(`/activity/use/${BOX}`);
		await userEvent.click(tab(/^Hardware/));
		await waitFor(() =>
			expect(address(history)).toBe(`/activity/hardware?box=${BOX}`),
		);
		await userEvent.click(tab(/^Disk use/));
		await waitFor(() => expect(address(history)).toBe(`/activity/use/${BOX}`));
	});

	it("has plain tab links for this server", async () => {
		open("/activity");
		await chip(/neo-host/);
		expect(tab(/^Processes/).getAttribute("href")).toBe("/activity/processes");
		expect(tab(/^Disk use/).getAttribute("href")).toBe("/activity/use");
	});

	it.each([
		["/activity/system", `/activity/system?box=${BOX}`],
		["/activity/use", `/activity/use/${BOX}`],
		["/activity/use?range=7", `/activity/use/${BOX}?range=7`],
	])(
		"is written into %s when a link inside Activity leaves it out",
		async (to, then) => {
			const { history } = open(`/activity?box=${BOX}`);
			await chosen(/second-box/);
			act(() => history.push(to));
			await waitFor(() => expect(address(history)).toBe(then));
			await chosen(/second-box/);
		},
	);

	// Activity stays mounted in the background with its choice; a link from Home, the menu bar or Attention names its computer
	// (`fromOutside`), and that wins over the choice, also a second time.
	it.each([
		["the CPU tile", () => tileDef("cpu")?.open(undefined)],
		["the Disk I/O tile", () => tileDef("disk-io")?.open(undefined)],
		["the Recent events tile", () => tileDef("recent-events")?.open(undefined)],
		["a quick action", () => fromOutside("/activity")],
		["Disk use", () => fromOutside("/activity/use")],
	])(
		"gives way to this server when %s is followed while the other computer is chosen",
		async (_from, link) => {
			const href = link() as string;
			const tidied = href.replace("?box=local", "");
			const { history } = open(`/activity?box=${BOX}`);
			await chosen(/second-box/);
			for (let time = 0; time < 2; time += 1) {
				act(() => history.push(href));
				await chosen(/neo-host/);
				await waitFor(() => expect(address(history)).toBe(tidied));
				await userEvent.click(await chip(/second-box/));
				await chosen(/second-box/);
			}
		},
	);

	it("shows the same computer after a reload of any tab", async () => {
		const first = open(`/activity?box=${BOX}`);
		await chosen(/second-box/);
		await userEvent.click(tab(/^System/));
		await waitFor(() =>
			expect(address(first.history)).toBe(`/activity/system?box=${BOX}`),
		);
		const href = address(first.history);
		first.unmount();
		resetBoxChoice();
		open(href);
		await chosen(/second-box/);
	});

	it("shows on Back and Forward the computer each entry showed", async () => {
		const { history } = open("/activity");
		await chip(/neo-host/);
		await userEvent.click(tab(/^System/));
		await userEvent.click(await chip(/second-box/));
		await waitFor(() =>
			expect(address(history)).toBe(`/activity/system?box=${BOX}`),
		);
		act(() => history.back());
		await chosen(/neo-host/);
		expect(address(history)).toBe("/activity");
		act(() => history.forward());
		await chosen(/second-box/);
		expect(address(history)).toBe(`/activity/system?box=${BOX}`);
	});

	it.each(["/activity", "/activity/use"])(
		"keeps %s about this server when links led on and Back returns to it",
		async (start) => {
			const { history } = open(start);
			await chip(/neo-host/);
			act(() => history.push(`/activity?box=${BOX}`));
			await chosen(/second-box/);
			act(() => history.back());
			await chosen(/neo-host/);
			expect(address(history)).toBe(start);
			act(() => history.forward());
			await chosen(/second-box/);
			act(() => history.push("/activity/system?box=local"));
			await chosen(/neo-host/);
			await waitFor(() => expect(address(history)).toBe("/activity/system"));
			act(() => history.back());
			await chosen(/second-box/);
			act(() => history.forward());
			await chosen(/neo-host/);
			expect(address(history)).toBe("/activity/system");
		},
	);

	it("lets a plain link keep the computer that is chosen, after Back too", async () => {
		const { history } = open("/activity");
		await chip(/neo-host/);
		act(() => history.push("/activity/system"));
		await waitFor(() => expect(tab(/^System/)).toBeTruthy());
		await chosen(/neo-host/);
		expect(address(history)).toBe("/activity/system");
		await userEvent.click(await chip(/second-box/));
		act(() => history.push("/activity/hardware"));
		await waitFor(() =>
			expect(address(history)).toBe(`/activity/hardware?box=${BOX}`),
		);
		await chosen(/second-box/);
	});

	it.each([
		["/activity?box=local", "/activity"],
		["/activity/system?box=box-0000dead", "/activity/system"],
		["/activity/system?box=nonsense", "/activity/system"],
	])("tidies %s to this server and stays there", async (from, to) => {
		const { history } = open(from);
		await chosen(/neo-host/);
		await waitFor(() => expect(address(history)).toBe(to));
		const calls = mocks.boxes.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(address(history)).toBe(to);
		expect(mocks.boxes.mock.calls.length).toBe(calls);
	});

	it("drops a box that was removed while it was shown", async () => {
		const { history, queryClient } = open(`/activity/system?box=${BOX}`);
		await chosen(/second-box/);
		mocks.boxes.mockResolvedValue([HERE]);
		await act(() =>
			queryClient.invalidateQueries({ queryKey: ["activity", "boxes"] }),
		);
		await waitFor(() => expect(address(history)).toBe("/activity/system"));
		expect(screen.queryByRole("group", { name: "Box" })).toBeNull();
	});

	it("keeps the address while the computers cannot be read", async () => {
		mocks.boxes.mockRejectedValue(new Error("no connection"));
		const { history } = open(`/activity/system?box=${BOX}`);
		await waitFor(() => expect(mocks.boxes).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(address(history)).toBe(`/activity/system?box=${BOX}`);
	});

	it("touches no address with one box", async () => {
		mocks.boxes.mockResolvedValue([HERE]);
		const { history } = open("/activity/system");
		await waitFor(() => expect(mocks.boxes).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(address(history)).toBe("/activity/system");
		expect(history.length).toBe(1);
	});

	it("waits for the box's row before it links to it", async () => {
		mocks.boxes.mockResolvedValue([HERE, SECOND]);
		const { history } = open(`/activity/use/${BOX}?range=30`);
		await chosen(/second-box/);
		expect(address(history)).toBe(`/activity/use/${BOX}?range=30`);
	});
});
