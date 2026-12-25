import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { DONE } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	detail,
	IMMICH,
	JELLYFIN,
	JELLYFIN_DETAIL,
	TRACKER_DETAIL,
} from "../test-fixtures";
import { StackHeader } from "./StackHeader";

/** The hero card of a stack: what it names, its facts, its actions and where it goes. */

const mocks = vi.hoisted(() => ({
	action: vi.fn(),
	del: vi.fn(),
	jobWatch: vi.fn(),
	logTail: vi.fn(),
	composeGet: vi.fn(),
	hostInfo: vi.fn(),
	upload: vi.fn(),
	fromAddress: vi.fn(),
	removeIcon: vi.fn(),
	encode: vi.fn(),
}));

// jsdom has no canvas
vi.mock("../stack-icon-encode", () => ({ encodeStackIcon: mocks.encode }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: mocks.logTail },
		},
		totp: { status: { query: vi.fn().mockResolvedValue({ enabled: false }) } },
		stacks: {
			action: { mutate: mocks.action },
			delete: { mutate: mocks.del },
			compose: { get: { query: mocks.composeGet } },
			icon: {
				upload: { mutate: mocks.upload },
				fromAddress: { mutate: mocks.fromAddress },
				remove: { mutate: mocks.removeIcon },
			},
		},
	},
}));

const WINDOW: AppHost = {
	kind: "window",
	app: "docker",
	wide: true,
	visible: true,
	setImmersive: () => {},
	setBadge: () => {},
	back: () => {},
};
const PHONE: AppHost = { ...WINDOW, kind: "phone", wide: false };

function renderHeader(
	stack: Parameters<typeof StackHeader>[0]["stack"],
	host: AppHost | null = WINDOW,
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<main>
						<StackHeader stack={stack} />
					</main>
				</ConfirmProvider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({
			initialEntries: ["/docker", `/docker/${stack.name}`],
			initialIndex: 1,
		}),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<AppHostContext.Provider value={host}>
				<RouterProvider router={router} />
			</AppHostContext.Provider>
		</QueryClientProvider>,
	);
	return router;
}

const heroOf = async () =>
	(await screen.findByRole("heading", { level: 1 })).closest(
		".hero",
	) as HTMLElement;

const factOf = (hero: HTMLElement, label: string) => {
	const dt = within(hero).getByText(label, { selector: "dt" });
	return dt.parentElement?.querySelector("dd")?.textContent;
};

beforeEach(() => {
	mocks.action.mockReset().mockResolvedValue({ ok: true });
	mocks.del.mockReset().mockResolvedValue({ jobId: "job-1" });
	// the delete job is done as soon as it is watched
	mocks.jobWatch
		.mockReset()
		.mockImplementation(
			(_input: unknown, handlers: { onData(view: unknown): void }) => {
				handlers.onData({
					id: "job-1",
					kind: "stack.delete",
					state: "succeeded",
					progress: 100,
					message: "",
					steps: [],
					target: "jellyfin",
					createdAt: 1,
					updatedAt: 2,
					result: null,
				});
				return { unsubscribe: () => {} };
			},
		);
	mocks.logTail.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.composeGet.mockReset().mockResolvedValue({ text: "services: {}" });
	mocks.hostInfo.mockReset().mockResolvedValue({ timeZone: "Europe/Berlin" });
	mocks.upload.mockReset().mockResolvedValue({ ok: true });
	mocks.fromAddress.mockReset().mockResolvedValue({ ok: true });
	mocks.removeIcon.mockReset().mockResolvedValue({ ok: true });
	mocks.encode.mockReset().mockResolvedValue("cG5n");
});

describe("StackHeader as a hero card", () => {
	it("names the stack with its source tile, state badge, source line and tags", async () => {
		renderHeader(TRACKER_DETAIL);
		const hero = await heroOf();
		expect(within(hero).getByRole("heading", { level: 1 }).textContent).toBe(
			"tracker",
		);
		expect(hero.querySelector(".hero-lead .tile")).not.toBeNull();
		expect(hero.querySelector(".hero-badges")?.textContent).toContain(
			"Crash loop",
		);
		const sub = hero.querySelector(".hero-sub")?.textContent ?? "";
		expect(sub).toContain("Git · main");
		expect(sub).toContain("a1b2c3d");
		expect(sub).toContain("dev");
		expect(sub).toContain("bot");
	});

	it("shows how the stack is reached as exposure chips", async () => {
		renderHeader(JELLYFIN_DETAIL);
		const hero = await heroOf();
		expect(hero.querySelector(".hero-sub")?.textContent).toContain(
			"jellyfin.example.org",
		);
	});

	it("has the facts Containers, CPU · Memory, Last deploy and Project folder", async () => {
		renderHeader(
			detail(JELLYFIN, { cpuPercent: 12.5, memoryBytes: 512 * 1e6 }),
		);
		const hero = await heroOf();
		expect(factOf(hero, "Containers")).toBe("1 of 1 up");
		expect(factOf(hero, "CPU · Memory")).toContain("512 MB");
		expect(factOf(hero, "Last deploy")).toMatch(/^r1 · /);
		expect(factOf(hero, "Project folder")).toBe("/srv/stacks/jellyfin");
	});

	it("says '-' for the CPU and memory of a stack that is not running, and for a stack never deployed", async () => {
		renderHeader(detail(IMMICH, { lastDeploy: null }));
		const hero = await heroOf();
		expect(factOf(hero, "CPU · Memory")).toBe("-");
		expect(factOf(hero, "Last deploy")).toBe("-");
		expect(factOf(hero, "Containers")).toBe("0 of 4 up");
	});

	it("links back up to the list of stacks on a window, and leaves it to the navigation bar on a phone", async () => {
		renderHeader(JELLYFIN_DETAIL);
		const hero = await heroOf();
		expect(
			within(hero).getByRole("link", { name: "Stacks" }).getAttribute("href"),
		).toBe("/docker");
	});

	it("draws no back link on the phone", async () => {
		renderHeader(JELLYFIN_DETAIL, PHONE);
		const hero = await heroOf();
		expect(within(hero).queryByRole("link", { name: "Stacks" })).toBeNull();
	});

	it("has Restart, Stop and Redeploy as its actions for a running stack", async () => {
		const user = userEvent.setup();
		renderHeader(JELLYFIN_DETAIL);
		const hero = await heroOf();
		await user.click(within(hero).getByRole("button", { name: "Restart" }));
		expect(mocks.action).toHaveBeenCalledWith(
			expect.objectContaining({ name: "jellyfin", action: "restart" }),
		);
		await user.click(within(hero).getByRole("button", { name: "Stop" }));
		expect(mocks.action).toHaveBeenCalledWith(
			expect.objectContaining({ name: "jellyfin", action: "down" }),
		);
		expect(within(hero).getByRole("button", { name: "Redeploy" })).toBeTruthy();
		expect(within(hero).queryByRole("button", { name: "Start" })).toBeNull();
	});

	it("has Start instead of Stop for a stopped stack", async () => {
		const user = userEvent.setup();
		renderHeader(detail(IMMICH));
		const hero = await heroOf();
		expect(within(hero).queryByRole("button", { name: "Stop" })).toBeNull();
		await user.click(within(hero).getByRole("button", { name: "Start" }));
		expect(mocks.action).toHaveBeenCalledWith(
			expect.objectContaining({ name: "immich", action: "up" }),
		);
	});

	it("Redeploy opens the deploy dialog", async () => {
		const user = userEvent.setup();
		renderHeader(JELLYFIN_DETAIL);
		const hero = await heroOf();
		await user.click(within(hero).getByRole("button", { name: "Redeploy" }));
		expect(await screen.findByRole("dialog")).toBeTruthy();
	});

	it("the More menu has Export, Duplicate (inline only), View logs and Delete, and no own-window entry", async () => {
		const user = userEvent.setup();
		renderHeader(JELLYFIN_DETAIL);
		await user.click(
			await screen.findByRole("button", { name: "More actions for jellyfin" }),
		);
		const items = (await screen.findAllByRole("menuitem")).map(
			(i) => i.textContent,
		);
		expect(items).toEqual([
			"Duplicate…",
			"Export compose file",
			"View logs",
			"Delete stack…",
		]);
	});

	it("offers no Duplicate for a git stack", async () => {
		const user = userEvent.setup();
		renderHeader(TRACKER_DETAIL);
		await user.click(
			await screen.findByRole("button", { name: "More actions for tracker" }),
		);
		await screen.findAllByRole("menuitem");
		expect(screen.queryByRole("menuitem", { name: /Duplicate/ })).toBeNull();
	});

	it("View logs opens the Logs tab of the same stack", async () => {
		const user = userEvent.setup();
		const router = renderHeader(JELLYFIN_DETAIL);
		await user.click(
			await screen.findByRole("button", { name: "More actions for jellyfin" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: "View logs" }),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/docker/jellyfin/logs"),
		);
	});

	it("deleting the stack replaces its screen with the list", async () => {
		const user = userEvent.setup();
		const router = renderHeader(JELLYFIN_DETAIL);
		const replace = vi.spyOn(router.history, "replace");
		await user.click(
			await screen.findByRole("button", { name: "More actions for jellyfin" }),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Delete stack/ }),
		);
		await user.type(screen.getByLabelText(/Type/), "jellyfin");
		await user.click(screen.getByRole("button", { name: "Delete stack" }));
		await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(replace).toHaveBeenCalledWith("/docker", DONE));
	});
});

describe("StackHeader address pills", () => {
	it("lets their row shrink to the card, so a long address is cut off and not run off a phone", async () => {
		renderHeader(
			{
				...JELLYFIN_DETAIL,
				publicHostnames: [
					"films-and-series-for-the-whole-family-and-their-friends.example.test",
				],
			},
			PHONE,
		);
		const hero = await heroOf();
		const pill = within(hero).getByRole("link", { name: /films-and-series/ });
		const row = pill.closest(".dkr-hsub") as HTMLElement;
		// without it a flex child is never narrower than its longest unbroken text
		expect(row.style.minWidth).toBe("0px");
	});
});

describe("StackHeader icon", () => {
	const withIcon = (kind: "own" | "store") => ({
		...JELLYFIN_DETAIL,
		icon: { kind, url: `/api/docker/stack-icon/x/${kind}?v=1` },
	});
	const open = async (
		stack: Parameters<typeof StackHeader>[0]["stack"] = JELLYFIN_DETAIL,
	) => {
		const user = userEvent.setup();
		renderHeader(stack);
		const hero = await heroOf();
		await user.click(within(hero).getByRole("button", { name: "Change icon" }));
		const dialog = await screen.findByRole("dialog");
		return { user, dialog, hero };
	};
	const picture = new File(["x"], "icon.png", { type: "image/png" });
	const removeButton = (dialog: HTMLElement) =>
		within(dialog).getByRole("button", {
			name: "Remove my icon",
		}) as HTMLButtonElement;

	it("shows the picked picture in the tile", async () => {
		renderHeader(withIcon("own"));
		const hero = await heroOf();
		expect(hero.querySelector(".hero-lead img")?.getAttribute("src")).toBe(
			"/api/docker/stack-icon/x/own?v=1",
		);
	});

	it("Upload image scales the file and sends it", async () => {
		const { user, dialog } = await open();
		await user.upload(within(dialog).getByLabelText("Upload image"), picture);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.encode).toHaveBeenCalledWith(picture);
		expect(mocks.upload).toHaveBeenCalledWith({
			name: "jellyfin",
			png: "cG5n",
		});
	});

	it("From an address sends the address, and shows the server's refusal", async () => {
		mocks.fromAddress.mockRejectedValueOnce(
			new Error("Only https addresses are fetched"),
		);
		const { user, dialog } = await open();
		const field = within(dialog).getByLabelText("From an address");
		expect(dialog.textContent).toMatch(/port 443/);
		expect(dialog.textContent).toMatch(/not an IP address/);
		await user.type(field, "http://icons.example/a.png{enter}");
		expect(
			await within(dialog).findByText("Only https addresses are fetched"),
		).toBeTruthy();
		await user.clear(field);
		await user.type(field, "https://icons.example/a.png{enter}");
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.fromAddress).toHaveBeenLastCalledWith({
			name: "jellyfin",
			url: "https://icons.example/a.png",
		});
	});

	it("Remove my icon is only for an own icon", async () => {
		const { dialog } = await open(withIcon("store"));
		expect(removeButton(dialog).disabled).toBe(true);
	});

	it("Remove my icon removes it", async () => {
		const { user, dialog } = await open(withIcon("own"));
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
		await user.click(removeButton(dialog));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.removeIcon).toHaveBeenCalledWith({ name: "jellyfin" });
	});
});
