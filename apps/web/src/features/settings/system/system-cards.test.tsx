import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { AskingRouter } from "@/test/asking-router";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { FeaturesCard } from "../about/FeaturesCard";
import { formatUptime, osName, ServerCard } from "../about/ServerCard";
import { JobsHistory } from "./JobsHistory";

const mocks = vi.hoisted(() => ({
	hostInfo: vi.fn(),
	features: vi.fn(),
	jobsList: vi.fn(),
	jobGet: vi.fn(),
	logTail: vi.fn(),
	jobWatch: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		features: { list: { query: mocks.features } },
		jobs: {
			list: { query: mocks.jobsList },
			get: { query: mocks.jobGet },
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: mocks.logTail },
		},
	},
}));

type Handlers = {
	onData(tail: { lines: string[]; nextLine: number; final: boolean }): void;
	onError(error: unknown): void;
};

const HOST = {
	hostname: "neo-host",
	os: "Debian GNU/Linux 13 (trixie)",
	kernel: "6.12.0-amd64",
	uptimeSeconds: 273_600,
	neoVersion: "0.4.2-abc1234",
	timeZone: "Europe/Berlin",
};

const job = (
	id: string,
	kind: string,
	state: string,
	over: Record<string, unknown> = {},
) => ({
	id,
	kind,
	state,
	progress: null,
	message: "",
	steps: [],
	target: "demo",
	createdAt: Date.now() - 3_600_000,
	updatedAt: Date.now() - 3_000_000,
	result: null,
	...over,
});

function renderWith(ui: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>{ui}</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mockViewport(true);
	mocks.hostInfo.mockReset().mockResolvedValue(HOST);
	mocks.features.mockReset().mockResolvedValue(["home", "docker", "desktop"]);
	mocks.jobsList.mockReset().mockResolvedValue([]);
	mocks.logTail.mockReset().mockImplementation(() => ({
		unsubscribe: () => {},
	}));
	mocks.jobWatch.mockReset().mockImplementation(() => ({
		unsubscribe: () => {},
	}));
});

describe("formatUptime", () => {
	it("says days and hours, then hours and minutes, then minutes", () => {
		expect(formatUptime(273_600)).toBe("3 days, 4 hours");
		expect(formatUptime(3 * 3600 + 5 * 60)).toBe("3 hours, 5 minutes");
		expect(formatUptime(5 * 60)).toBe("5 minutes");
	});
});

describe("This server", () => {
	it("shows host name, OS, kernel, time zone and uptime, and leaves the version to About neod", async () => {
		renderWith(<ServerCard host={HOST} />);
		expect(await screen.findByText("neo-host")).toBeTruthy();
		expect(screen.queryByText("0.4.2-abc1234")).toBeNull();
		expect(screen.getByText("Debian GNU/Linux 13 (trixie)")).toBeTruthy();
		expect(screen.getByText("6.12.0-amd64")).toBeTruthy();
		expect(screen.getByText("Europe/Berlin")).toBeTruthy();
		expect(screen.getByText("3 days, 4 hours")).toBeTruthy();
	});
});

describe("osName", () => {
	it("writes the platform of a development host in words and leaves a distribution as it is", () => {
		expect(osName("darwin")).toBe("macOS");
		expect(osName("linux")).toBe("Linux");
		expect(osName("Debian GNU/Linux 13 (trixie)")).toBe(
			"Debian GNU/Linux 13 (trixie)",
		);
	});
});

describe("Features", () => {
	it("counts the enabled features and lists them as chips behind Show features, read-only", async () => {
		const user = userEvent.setup();
		renderWith(<FeaturesCard />);
		expect(await screen.findByText("3 features are on.")).toBeTruthy();
		expect(screen.queryByText("docker")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Show features" }));
		expect(screen.getByText("docker")).toBeTruthy();
		expect(screen.getByText("desktop")).toBeTruthy();
		expect(screen.queryByRole("checkbox")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Hide features" }));
		expect(screen.queryByText("docker")).toBeNull();
	});
});

describe("Jobs", () => {
	it("lists the jobs newest first with kind, target and state", async () => {
		mocks.jobsList.mockResolvedValue([
			job("aaaaaaaaaaaa", "stack.deploy", "succeeded"),
			job("bbbbbbbbbbbb", "machine.create", "failed", { target: "vm1" }),
		]);
		renderWith(<JobsHistory />);
		expect(await screen.findByText("Deploy stack")).toBeTruthy();
		expect(screen.getByText("Create machine")).toBeTruthy();
		expect(screen.getByText("Succeeded")).toBeTruthy();
		expect(screen.getByText("Failed")).toBeTruthy();
		expect(screen.getByText("vm1")).toBeTruthy();
	});

	it("a deploy that stopped for the owner is not listed as succeeded", async () => {
		mocks.jobsList.mockResolvedValue([
			job("aaaaaaaaaaaa", "stack.deploy", "succeeded", {
				result: { result: "needs-approval" },
			}),
		]);
		renderWith(<JobsHistory />);
		expect(await screen.findByText("Waiting for approval")).toBeTruthy();
		expect(screen.queryByText("Succeeded")).toBeNull();
	});

	it("says so when there are no jobs yet", async () => {
		renderWith(<JobsHistory />);
		expect(await screen.findByText("No jobs yet")).toBeTruthy();
	});

	it("opens the log of the job the address names, again each time the address names it", async () => {
		const user = userEvent.setup();
		const deploy = job("aaaaaaaaaaaa", "stack.deploy", "succeeded");
		mocks.jobsList.mockResolvedValue([deploy]);
		mocks.jobGet.mockImplementation(async ({ id }: { id: string }) => {
			if (id === deploy.id) return deploy;
			throw trpcError("No such job", "NOT_FOUND");
		});
		let href = () => "";
		let go = (_to: string) => {};
		renderWith(
			<AskingRouter
				at="/settings/about?job=aaaaaaaaaaaa"
				page={<JobsHistory />}
				onRouter={(current, push) => {
					href = current;
					go = push;
				}}
			/>,
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("Log · Deploy stack");
		// closing the log takes the job out of the address, so the same link leads there again
		await user.click(
			within(dialog)
				.getAllByRole("button", { name: "Close" })
				.at(-1) as Element,
		);
		await waitFor(() => expect(href()).toBe("/settings/about"));
		expect(screen.queryByRole("dialog")).toBeNull();
		act(() => go("/settings/about?job=aaaaaaaaaaaa"));
		expect((await screen.findByRole("dialog")).textContent).toContain(
			"Log · Deploy stack",
		);
		// one that is not kept any more is said to be gone
		act(() => go("/settings/about?job=cccccccccccc"));
		expect(await screen.findByText("This job is no longer kept.")).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("View log opens the job's log from line 0", async () => {
		const user = userEvent.setup();
		mocks.jobsList.mockResolvedValue([
			job("aaaaaaaaaaaa", "stack.deploy", "succeeded"),
		]);
		let tail: Handlers | undefined;
		mocks.logTail.mockImplementation((_input: unknown, handlers: Handlers) => {
			tail = handlers;
			return { unsubscribe: () => {} };
		});
		renderWith(<JobsHistory />);
		await screen.findByText("Deploy stack");
		const [rowMenu] = await screen.findAllByRole("button", {
			name: "More actions",
		});
		await user.click(rowMenu as HTMLElement);
		await user.click(await screen.findByRole("menuitem", { name: "View log" }));
		await waitFor(() =>
			expect(mocks.logTail).toHaveBeenCalledWith(
				{ id: "aaaaaaaaaaaa", fromLine: 0 },
				expect.anything(),
			),
		);
		tail?.onData({ lines: ["pulling image"], nextLine: 1, final: true });
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("pulling image")).toBeTruthy();
	});
});
