import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	ScreenChromeProvider,
	useScreenState,
} from "@/features/native/ScreenChrome";
import { mockViewport } from "@/test/media";
import { BreakdownScreen } from "./BreakdownScreen";
import { events, points, row, snapshot } from "./test-fixtures";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	hostInfo: vi.fn(),
	subscribe: vi.fn(),
	history: vi.fn(),
	events: vi.fn(),
	machines: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		machines: { list: { query: mocks.machines } },
		activity: {
			live: { subscribe: mocks.subscribe },
			history: { query: mocks.history },
			events: { query: mocks.events },
		},
	},
}));

vi.mock("@/components/shell/nav", () => ({
	NavLink: ({
		href,
		children,
		...props
	}: {
		href: string;
		children?: ReactNode;
	}) => (
		<a href={href} {...props}>
			{children}
		</a>
	),
	useGo: () => vi.fn(),
	isPlainClick: () => true,
}));

type Handlers = { onData: (event: unknown) => void };
let live: Handlers;

function ScreenProbe() {
	const options = useScreenState()?.options;
	return (
		<p data-testid="screen">
			{options ? `${options.title} | ${options.subtitle ?? ""}` : "none"}
		</p>
	);
}

const HOST: AppHost = {
	kind: "window",
	app: "activity",
	wide: true,
	visible: true,
	setImmersive: () => {},
	setBadge: () => {},
	back: () => {},
};

function mount(kind: "stack" | "vm", name: string, host: AppHost = HOST) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<AppHostContext.Provider value={host}>
				<ScreenChromeProvider>
					<ScreenProbe />
					<main>
						<BreakdownScreen kind={kind} name={name} />
					</main>
				</ScreenChromeProvider>
			</AppHostContext.Provider>
		</QueryClientProvider>,
	);
}

const emit = (latest = snapshot()) =>
	act(() => live.onData({ kind: "snapshot", latest }));

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mockViewport(true);
	mocks.features.mockResolvedValue(["home", "activity", "docker", "machines"]);
	mocks.hostInfo.mockResolvedValue({ timeZone: "UTC" });
	mocks.history.mockResolvedValue(points(30));
	mocks.events.mockResolvedValue(events);
	mocks.machines.mockResolvedValue([]);
	mocks.subscribe.mockImplementation((_input: unknown, handlers: Handlers) => {
		live = handlers;
		return { unsubscribe: () => {} };
	});
});

describe("the breakdown screen of a stack", () => {
	it("has a hero with the stack's name, its numbers and a way to its Docker page, above the share of the host and its events", async () => {
		mount("stack", "media");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit();
		expect(
			await screen.findByRole("heading", { level: 1, name: "media" }),
		).toBeTruthy();
		const hero = screen.getByRole("heading", { level: 1 }).closest("section");
		expect(hero?.textContent).toContain("Stack");
		expect(hero?.textContent).toContain("12 %");
		expect(hero?.textContent).toContain("4 GB");
		expect(
			within(hero as HTMLElement)
				.getByRole("link", { name: "Open in Docker" })
				.getAttribute("href"),
		).toBe("/docker/media");
		expect(await screen.findByText("Share of the host")).toBeTruthy();
		expect(screen.getByText("What happened to media")).toBeTruthy();
		await waitFor(() =>
			expect(mocks.history).toHaveBeenCalledWith({
				kind: "stack",
				key: "media",
				range: "24h",
			}),
		);
		expect(
			screen.getByRole("list", { name: "Containers of this stack, right now" })
				.children,
		).toHaveLength(2);
	});

	it("says its title and the owner's kind to the chrome, and goes back to the Containers tab", async () => {
		const { container } = mount("stack", "media");
		await waitFor(() =>
			expect(screen.getByTestId("screen").textContent).toBe("media | Stack"),
		);
		await screen.findByRole("heading", { level: 1, name: "media" });
		expect(container.querySelector(".hero-back")?.getAttribute("href")).toBe(
			"/activity/containers",
		);
	});

	it("shows a restarting container as the state of its stack", async () => {
		mount("stack", "media");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit(
			snapshot({
				rows: [
					row("stack", "media", { cpuPct: 3 }),
					row("container", "media-db-1", {
						stack: "media",
						state: "restarting",
					}),
					row("container", "media-jellyfin-1", {
						stack: "media",
						state: "running",
					}),
				],
			}),
		);
		expect(await screen.findByText("Restarting")).toBeTruthy();
	});

	it("without the Docker feature there is no link to Docker", async () => {
		mocks.features.mockResolvedValue(["home", "activity"]);
		mount("stack", "media");
		await screen.findByRole("heading", { level: 1, name: "media" });
		expect(screen.queryByRole("link", { name: "Open in Docker" })).toBeNull();
	});
});

describe("the breakdown screen of a machine", () => {
	it("asks for the history of the machine's id, and has a way to its Machines page", async () => {
		mount("vm", "win11");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit();
		expect(
			await screen.findByRole("heading", { level: 1, name: "win11" }),
		).toBeTruthy();
		const hero = screen.getByRole("heading", { level: 1 }).closest("section");
		expect(hero?.textContent).toContain("Machine");
		expect(hero?.textContent).toContain("Running");
		expect(hero?.textContent).toContain("8 GB");
		expect(
			within(hero as HTMLElement)
				.getByRole("link", { name: "Open in Machines" })
				.getAttribute("href"),
		).toBe("/machines/win11");
		await waitFor(() =>
			expect(mocks.history).toHaveBeenCalledWith({
				kind: "vm",
				key: "uuid-1",
				range: "24h",
			}),
		);
		expect(screen.getByText("What happened to win11")).toBeTruthy();
	});

	it("finds the id of a machine that is not running in the machine list", async () => {
		mocks.machines.mockResolvedValue([
			{ id: "uuid-9", name: "old-box", title: null, state: "stopped" },
		]);
		mount("vm", "old-box");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit();
		await waitFor(() =>
			expect(mocks.history).toHaveBeenCalledWith({
				kind: "vm",
				key: "uuid-9",
				range: "24h",
			}),
		);
		expect(
			screen.getByRole("heading", { level: 1, name: "old-box" }),
		).toBeTruthy();
	});

	it("says so for a machine that is neither running nor in the list", async () => {
		mount("vm", "ghost");
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit();
		expect(await screen.findByText("No such machine")).toBeTruthy();
		expect(mocks.history).not.toHaveBeenCalled();
	});
});

describe("the breakdown screen with Activity off", () => {
	it("says the app is switched off and asks the server for nothing", async () => {
		mocks.features.mockResolvedValue(["home", "docker"]);
		mount("stack", "media");
		expect(await screen.findByText("Activity is switched off")).toBeTruthy();
		expect(mocks.subscribe).not.toHaveBeenCalled();
		expect(mocks.history).not.toHaveBeenCalled();
	});
});

describe("the breakdown screen on the phone", () => {
	it("has no back link of its own: the navigation bar has it", async () => {
		const { container } = mount("stack", "media", {
			...HOST,
			kind: "phone",
			wide: false,
		});
		await screen.findByRole("heading", { level: 1, name: "media" });
		expect(container.querySelector(".hero-back")).toBeNull();
	});
});
