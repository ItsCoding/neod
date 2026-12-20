import type { JobLogTail, JobView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { deployment, revision, WEB_DETAIL } from "../test-fixtures";
import { DeploymentsTab } from "./DeploymentsTab";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	revisions: vi.fn(),
	jobWatch: vi.fn(),
	logTail: vi.fn(),
	hostInfo: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		stacks: {
			deployments: { list: { query: mocks.list } },
			revisions: { query: mocks.revisions },
		},
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: mocks.logTail },
		},
	},
}));

type TailHandlers = {
	onData(tail: JobLogTail): void;
	onError(error: unknown): void;
};
let tail: TailHandlers | null = null;
let views: Record<string, JobView> = {};

const view = (id: string, over: Partial<JobView> = {}): JobView => ({
	id,
	kind: "stack.deploy",
	state: "succeeded",
	progress: 100,
	message: "",
	steps: [],
	target: "webapp",
	createdAt: 1,
	updatedAt: 2,
	result: null,
	...over,
});

const NEWEST = deployment({
	jobId: "aaaaaaaaaaa3",
	rev: 3,
	trigger: "webhook",
	commit: "0123456789abcdef0123456789abcdef01234567",
});
const MIDDLE = deployment({
	jobId: "aaaaaaaaaaa2",
	kind: "action",
	rev: null,
	trigger: null,
	action: "restart",
});
const OLDEST = deployment({
	jobId: "aaaaaaaaaaa1",
	rev: 1,
	trigger: "create",
	state: "failed",
	message: "port is already allocated",
});

function renderTab(opts: { jobId?: string; busyJob?: string } = {}) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const detail = {
		...WEB_DETAIL,
		busy: opts.busyJob
			? { op: "deploy" as const, jobId: opts.busyJob, since: 1 }
			: null,
	};
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<DeploymentsTab stack={detail} jobId={opts.jobId} />
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

const logBody = () => screen.getByRole("log", { name: "Deployment log" });

/** jsdom has no layout: give the log element a scroll geometry. */
function geometry(el: HTMLElement) {
	Object.defineProperty(el, "scrollHeight", {
		configurable: true,
		value: 1000,
	});
	Object.defineProperty(el, "clientHeight", { configurable: true, value: 200 });
}

beforeEach(() => {
	tail = null;
	views = {};
	mocks.list.mockReset().mockResolvedValue([NEWEST, MIDDLE, OLDEST]);
	mocks.revisions.mockReset().mockResolvedValue([]);
	mocks.hostInfo.mockReset().mockResolvedValue({ timeZone: "Europe/Berlin" });
	mocks.jobWatch
		.mockReset()
		.mockImplementation(
			(input: { id: string }, handlers: { onData(v: JobView): void }) => {
				handlers.onData(views[input.id] ?? view(input.id));
				return { unsubscribe: () => {} };
			},
		);
	mocks.logTail
		.mockReset()
		.mockImplementation((_input: unknown, handlers: TailHandlers) => {
			tail = handlers;
			return { unsubscribe: () => {} };
		});
	mockViewport(true);
});
afterEach(() => {
	vi.restoreAllMocks();
});

const push = (lines: string[], nextLine: number, final = false) =>
	act(() => tail?.onData({ lines, nextLine, final }));

describe("DeploymentsTab", () => {
	it("says so when the stack has no history yet", async () => {
		mocks.list.mockResolvedValue([]);
		renderTab();
		expect(await screen.findByText("No deployments yet")).toBeTruthy();
		expect(mocks.logTail).not.toHaveBeenCalled();
	});

	it("lists the entries newest first with revision, kind, state, commit and a link each", async () => {
		renderTab();
		const nav = await screen.findByRole("navigation", { name: "Deployments" });
		const rows = within(nav).getAllByRole("link");
		expect(rows).toHaveLength(3);
		expect(rows[0]?.textContent).toMatch(/r3.*Webhook.*01234567.*Succeeded/);
		expect(rows[0]?.getAttribute("href")).toBe(
			"/docker/webapp/deployments/aaaaaaaaaaa3",
		);
		expect(rows[1]?.textContent).toMatch(/Restart.*Succeeded/);
		expect(rows[2]?.textContent).toMatch(/r1.*Initial deploy.*Failed/);
		expect(mocks.list).toHaveBeenCalledWith({ name: "webapp", limit: 200 });
	});

	it("shows what the selected deploy changed in the stack's files, from its revision", async () => {
		mocks.revisions.mockResolvedValue([
			revision({
				rev: 3,
				filesVersioned: true,
				filesChanged: {
					entries: [
						{ path: "Dockerfile", change: "A", bytes: 5 },
						{ path: "app.txt", change: "A", bytes: 7 },
					],
					total: 2,
				},
			}),
		]);
		renderTab();
		expect(
			await screen.findByRole("button", { name: "Files: 2 changed" }),
		).toBeTruthy();
		expect(mocks.revisions).toHaveBeenCalledWith({ name: "webapp", limit: 50 });
	});

	it("shows no file line for an action, which has no revision", async () => {
		mocks.list.mockResolvedValue([MIDDLE]);
		mocks.revisions.mockResolvedValue([
			revision({
				rev: 3,
				filesVersioned: true,
				filesChanged: { entries: [], total: 2 },
			}),
		]);
		renderTab();
		await screen.findByRole("navigation", { name: "Deployments" });
		await waitFor(() => expect(mocks.revisions).toHaveBeenCalled());
		expect(screen.queryByRole("button", { name: /^Files:/ })).toBeNull();
	});

	it("opens the newest entry's log by default and marks it selected", async () => {
		renderTab();
		const nav = await screen.findByRole("navigation", { name: "Deployments" });
		await waitFor(() =>
			expect(mocks.logTail).toHaveBeenCalledWith(
				{ id: "aaaaaaaaaaa3", fromLine: 0 },
				expect.anything(),
			),
		);
		expect(
			within(nav).getAllByRole("link")[0]?.getAttribute("aria-current"),
		).toBe("true");
		expect(screen.getByRole("heading", { name: "r3 · Webhook" })).toBeTruthy();
		push(["$ docker compose up", "web Started"], 2, true);
		expect(await screen.findByText("web Started")).toBeTruthy();
	});

	it("opens the entry named in the address, not the newest", async () => {
		renderTab({ jobId: "aaaaaaaaaaa1" });
		expect(
			await screen.findByRole("heading", { name: "r1 · Initial deploy" }),
		).toBeTruthy();
		expect(mocks.logTail).toHaveBeenCalledWith(
			{ id: "aaaaaaaaaaa1", fromLine: 0 },
			expect.anything(),
		);
	});

	it("follows a deploy that runs now: the live entry is open and its lines stream in", async () => {
		const live = deployment({
			jobId: "aaaaaaaaaaa4",
			rev: 4,
			state: "running",
			finishedAt: null,
			durationMs: null,
		});
		mocks.list.mockResolvedValue([live, NEWEST]);
		views.aaaaaaaaaaa4 = view("aaaaaaaaaaa4", {
			state: "running",
			steps: [
				{ label: "Prepare source", state: "done" },
				{ label: "Pull images", state: "running" },
			],
		});
		renderTab({ busyJob: "aaaaaaaaaaa4" });
		expect(await screen.findByText("Waiting for output…")).toBeTruthy();
		expect(screen.getByRole("list", { name: "Steps" }).textContent).toContain(
			"Pull images",
		);
		push(["$ docker compose pull"], 1);
		expect(await screen.findByText("$ docker compose pull")).toBeTruthy();
		push(["web Pulled"], 2);
		expect(await screen.findByText("web Pulled")).toBeTruthy();
		expect(screen.getByText("2 lines")).toBeTruthy();
		// the viewer says it runs, and the follow control is on
		expect(screen.getAllByText("Running").length).toBeGreaterThan(0);
		expect(
			screen
				.getByRole("button", { name: "Follow" })
				.getAttribute("aria-pressed"),
		).toBe("true");
	});

	it("keeps the reader's place after a scroll up and follows again on request", async () => {
		views.aaaaaaaaaaa3 = view("aaaaaaaaaaa3", { state: "running" });
		mocks.list.mockResolvedValue([
			{ ...NEWEST, state: "running", finishedAt: null, durationMs: null },
		]);
		renderTab();
		await screen.findByRole("heading", { name: "r3 · Webhook" });
		const body = logBody();
		geometry(body);
		push(["one", "two"], 2);
		await screen.findByText("two");
		expect(body.scrollTop).toBe(1000);
		// the reader scrolls up: follow pauses
		body.scrollTop = 0;
		fireEvent.scroll(body);
		expect((await screen.findByRole("status")).textContent).toBe("Paused");
		expect(
			screen
				.getByRole("button", { name: "Follow" })
				.getAttribute("aria-pressed"),
		).toBe("false");
		push(["three"], 3);
		await screen.findByText("three");
		expect(body.scrollTop).toBe(0);
		// back at the bottom the log follows again by itself
		body.scrollTop = 800;
		fireEvent.scroll(body);
		await waitFor(() =>
			expect(
				screen
					.getByRole("button", { name: "Follow" })
					.getAttribute("aria-pressed"),
			).toBe("true"),
		);
		// or on the button
		body.scrollTop = 0;
		fireEvent.scroll(body);
		await userEvent.click(
			await screen.findByRole("button", { name: "Follow" }),
		);
		await waitFor(() => expect(body.scrollTop).toBe(1000));
	});

	it("shows why a deploy failed and which step", async () => {
		views.aaaaaaaaaaa1 = view("aaaaaaaaaaa1", {
			state: "failed",
			message: "port is already allocated",
			steps: [
				{ label: "Prepare source", state: "done" },
				{ label: "Start", state: "failed" },
			],
		});
		renderTab({ jobId: "aaaaaaaaaaa1" });
		expect(await screen.findByText("It did not finish")).toBeTruthy();
		expect(
			screen.getAllByText("port is already allocated").length,
		).toBeGreaterThan(0);
		const steps = screen.getByRole("list", { name: "Steps" });
		expect(within(steps).getByText("Start").closest("li")?.className).toContain(
			"is-bad",
		);
		push(["$ docker compose up", "Error: port is already allocated"], 2, true);
		expect(
			(await screen.findAllByText("Error: port is already allocated")).length,
		).toBeGreaterThan(0);
	});

	it("draws only a window of a very long log: the end while it follows, the place the reader scrolls to otherwise", async () => {
		renderTab();
		await screen.findByRole("heading", { name: "r3 · Webhook" });
		const body = logBody();
		geometry(body);
		const many = Array.from({ length: 20_000 }, (_, i) => `line ${i}`);
		push(many, many.length, true);
		expect(await screen.findByText("line 19999")).toBeTruthy();
		expect(screen.getByText("20000 lines")).toBeTruthy();
		expect(screen.queryByText("line 0")).toBeNull();
		expect(body.querySelectorAll(".dkr-dl-l").length).toBeLessThan(300);
		// the rest is a spacer of the right height, so the scroll bar is the log's
		const spacers = [
			...body.querySelectorAll<HTMLElement>("[aria-hidden=true]"),
		];
		const heights = spacers.reduce(
			(n, s) => n + Number.parseInt(s.style.height, 10),
			0,
		);
		expect(heights + body.querySelectorAll(".dkr-dl-l").length * 19).toBe(
			20_000 * 19,
		);
		// the reader scrolls to the top: the first lines are drawn, the last ones are not
		body.scrollTop = 0;
		fireEvent.scroll(body);
		expect(await screen.findByText("line 0")).toBeTruthy();
		expect(screen.queryByText("line 19999")).toBeNull();
		expect(body.querySelectorAll(".dkr-dl-l").length).toBeLessThan(300);
	});

	it("copy and download carry every line of a very long log, not just the drawn window", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});
		renderTab();
		await screen.findByRole("heading", { name: "r3 · Webhook" });
		const many = Array.from({ length: 6000 }, (_, i) => `line ${i}`);
		push(many, many.length, true);
		await screen.findByText("line 5999");
		await userEvent.click(screen.getByRole("button", { name: "Copy" }));
		expect(writeText.mock.calls[0]?.[0]).toBe(`${many.join("\n")}\n`);
	});

	describe("search and level filter", () => {
		const LOG = [
			"$ docker compose up -d",
			"Pulling web",
			"web Pulled",
			"warning: the attribute version is obsolete",
			"db Started",
			"Error response from daemon: web failed to start",
			"WEB done",
		];
		const status = () =>
			within(
				screen
					.getByRole("heading", { name: "r3 · Webhook" })
					.closest("section") as HTMLElement,
			);
		const openLog = async (lines = LOG) => {
			renderTab();
			await screen.findByRole("heading", { name: "r3 · Webhook" });
			push(lines, lines.length, true);
			await screen.findByText(lines.at(-1) as string);
		};
		const search = () =>
			screen.getByRole("searchbox", { name: "Search this log" });
		const rows = () =>
			[...logBody().querySelectorAll(".dkr-dl-l")].map((r) => r.textContent);

		it("marks the matches, counts them and steps through them with the buttons, wrapping at both ends", async () => {
			const user = userEvent.setup();
			await openLog();
			await user.type(search(), "web");
			expect(await screen.findByText("1 of 4")).toBeTruthy();
			expect(logBody().querySelectorAll("mark")).toHaveLength(4);
			expect(logBody().querySelector(".is-hit")?.textContent).toBe(
				"Pulling web",
			);
			await user.click(screen.getByRole("button", { name: "Next match" }));
			expect(await screen.findByText("2 of 4")).toBeTruthy();
			expect(logBody().querySelector(".is-hit")?.textContent).toBe(
				"web Pulled",
			);
			await user.click(screen.getByRole("button", { name: "Previous match" }));
			await user.click(screen.getByRole("button", { name: "Previous match" }));
			expect(await screen.findByText("4 of 4")).toBeTruthy();
			expect(logBody().querySelector(".is-hit")?.textContent).toBe("WEB done");
			await user.click(screen.getByRole("button", { name: "Next match" }));
			expect(await screen.findByText("1 of 4")).toBeTruthy();
		});

		it("Enter goes to the next match and Shift+Enter to the previous one", async () => {
			const user = userEvent.setup();
			await openLog();
			await user.type(search(), "web");
			await user.keyboard("{Enter}");
			expect(await screen.findByText("2 of 4")).toBeTruthy();
			await user.keyboard("{Shift>}{Enter}{/Shift}");
			expect(await screen.findByText("1 of 4")).toBeTruthy();
		});

		it("says when nothing matches, and the buttons rest", async () => {
			const user = userEvent.setup();
			await openLog();
			await user.type(search(), "zzz");
			expect(await screen.findByText("No matches")).toBeTruthy();
			expect(
				(
					screen.getByRole("button", {
						name: "Next match",
					}) as HTMLButtonElement
				).disabled,
			).toBe(true);
			expect(logBody().querySelectorAll("mark")).toHaveLength(0);
		});

		it("takes the search for plain text: no markup, no pattern", async () => {
			const user = userEvent.setup();
			await openLog(["a.b", "axb", "<b>bold</b>", "(x)"]);
			await user.type(search(), "a.b");
			expect(await screen.findByText("1 of 1")).toBeTruthy();
			await user.clear(search());
			await user.type(search(), "<b>");
			expect(await screen.findByText("1 of 1")).toBeTruthy();
			expect(logBody().querySelector("b")).toBeNull();
		});

		it("scrolls a match that is far from the end into the drawn window", async () => {
			const user = userEvent.setup();
			renderTab();
			await screen.findByRole("heading", { name: "r3 · Webhook" });
			geometry(logBody());
			const many = Array.from({ length: 10_000 }, (_, i) =>
				i === 2500 ? "the needle is here" : `line ${i}`,
			);
			push(many, many.length, true);
			await screen.findByText("line 9999");
			expect(screen.queryByText("the needle is here")).toBeNull();
			await user.type(search(), "needle");
			expect(await screen.findByText("1 of 1")).toBeTruthy();
			expect(
				(await screen.findByText("needle", { selector: "mark" })).closest(
					".dkr-dl-l",
				)?.textContent,
			).toBe("the needle is here");
			// the log stopped following the end: the reader is somewhere else now
			expect(
				screen
					.getByRole("button", { name: "Follow" })
					.getAttribute("aria-pressed"),
			).toBe("false");
		});

		it("the level filter narrows the log to warnings and errors, or to errors", async () => {
			const user = userEvent.setup();
			await openLog();
			expect(rows()).toHaveLength(LOG.length);
			await user.click(screen.getByRole("button", { name: "Warn+" }));
			expect(rows()).toEqual([
				"warning: the attribute version is obsolete",
				"Error response from daemon: web failed to start",
			]);
			expect(screen.getByText("2 of 7 lines")).toBeTruthy();
			await user.click(screen.getByRole("button", { name: "Errors" }));
			expect(rows()).toEqual([
				"Error response from daemon: web failed to start",
			]);
			expect(screen.getByText(/judged by their words/)).toBeTruthy();
			await user.click(screen.getByRole("button", { name: "All" }));
			expect(rows()).toHaveLength(LOG.length);
			expect(screen.getByText("7 lines")).toBeTruthy();
		});

		it("colours a line by its level, and never a command", async () => {
			await openLog();
			const byText = (t: string) => screen.getByText(t).className;
			expect(
				byText("Error response from daemon: web failed to start"),
			).toContain("is-err");
			expect(byText("warning: the attribute version is obsolete")).toContain(
				"is-warn",
			);
			expect(byText("$ docker compose up -d")).toContain("is-cmd");
			expect(byText("db Started")).not.toMatch(/is-err|is-warn/);
		});

		it("the search runs among the lines the filter shows", async () => {
			const user = userEvent.setup();
			await openLog();
			await user.click(screen.getByRole("button", { name: "Errors" }));
			await user.type(search(), "web");
			expect(await screen.findByText("1 of 1")).toBeTruthy();
			await user.clear(search());
			await user.type(search(), "Started");
			expect(await screen.findByText("No matches")).toBeTruthy();
		});

		it("Copy and Download carry the lines that are shown, and the file name says which", async () => {
			// `setup()` installs its own clipboard: replace it afterwards
			const user = userEvent.setup();
			const writeText = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, "clipboard", {
				configurable: true,
				value: { writeText },
			});
			const created: Blob[] = [];
			URL.createObjectURL = vi.fn((blob: Blob) => {
				created.push(blob);
				return "blob:x";
			});
			URL.revokeObjectURL = vi.fn();
			const names: string[] = [];
			vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
				function (this: HTMLAnchorElement) {
					names.push(this.download);
				},
			);
			await openLog();
			await user.click(screen.getByRole("button", { name: "Errors" }));
			await user.click(screen.getByRole("button", { name: "Copy" }));
			expect(writeText).toHaveBeenCalledWith(
				"Error response from daemon: web failed to start\n",
			);
			expect(await screen.findByText("1 line copied")).toBeTruthy();
			await user.click(screen.getByRole("button", { name: "Download" }));
			expect(names).toEqual(["webapp-r3-aaaaaaaaaaa3-errors.log"]);
			expect(await created[0]?.text()).toBe(
				"Error response from daemon: web failed to start\n",
			);
		});

		it("says so when no line has the level, and offers the whole log", async () => {
			const user = userEvent.setup();
			await openLog(["alpha", "beta"]);
			await user.click(screen.getByRole("button", { name: "Errors" }));
			expect(await screen.findByText(/No line reads as an error/)).toBeTruthy();
			expect(status().getByText("0 of 2 lines")).toBeTruthy();
			expect(
				(screen.getByRole("button", { name: "Copy" }) as HTMLButtonElement)
					.disabled,
			).toBe(true);
		});
	});

	it("copies the whole log and downloads it as a file", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText },
		});
		const created: Blob[] = [];
		URL.createObjectURL = vi.fn((blob: Blob) => {
			created.push(blob);
			return "blob:x";
		});
		URL.revokeObjectURL = vi.fn();
		const names: string[] = [];
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			names.push(this.download);
		});
		renderTab();
		await screen.findByRole("heading", { name: "r3 · Webhook" });
		push(["alpha", "beta"], 2, true);
		await screen.findByText("beta");
		await userEvent.click(screen.getByRole("button", { name: "Copy" }));
		expect(writeText).toHaveBeenCalledWith("alpha\nbeta\n");
		await userEvent.click(screen.getByRole("button", { name: "Download" }));
		expect(names).toEqual(["webapp-r3-aaaaaaaaaaa3.log"]);
		expect(await created[0]?.text()).toBe("alpha\nbeta\n");
	});

	it("draws log lines as plain text, never as markup", async () => {
		renderTab();
		await screen.findByRole("heading", { name: "r3 · Webhook" });
		push(['<img src=x onerror="window.pwned=1">', "<b>bold</b>"], 2, true);
		expect(
			await screen.findByText('<img src=x onerror="window.pwned=1">'),
		).toBeTruthy();
		expect(logBody().querySelector("img, b")).toBeNull();
	});

	it("says when the log of an old entry is gone from the host", async () => {
		renderTab();
		await screen.findByRole("heading", { name: "r3 · Webhook" });
		// a dropped link is retried and claims nothing
		act(() => tail?.onError(new Error("socket closed")));
		expect(
			screen.queryByText("This log is no longer kept on the host."),
		).toBeNull();
		act(() => tail?.onError(trpcError("No such job", "NOT_FOUND")));
		expect(
			await screen.findByText("This log is no longer kept on the host."),
		).toBeTruthy();
	});

	it("an address that names an entry outside the history gets a notice and the list", async () => {
		renderTab({ jobId: "zzzzzzzzzzzz" });
		expect(
			await screen.findByText("This deployment is not in the history"),
		).toBeTruthy();
		expect(
			screen.getByRole("navigation", { name: "Deployments" }),
		).toBeTruthy();
		expect(mocks.logTail).not.toHaveBeenCalled();
	});

	it("reads further back when the first page is full: on request, and for an address that is not in it", {
		timeout: 20000,
	}, async () => {
		const page = Array.from({ length: 200 }, (_, i) =>
			deployment({ jobId: `p${String(i).padStart(11, "0")}`, rev: 300 - i }),
		);
		const old = deployment({ jobId: "oldoldoldold", rev: 5 });
		mocks.list.mockImplementation(async ({ limit }: { limit: number }) =>
			limit > 200 ? [...page, old] : page,
		);
		const first = renderTab();
		const more = await screen.findByRole("button", {
			name: "Show older deployments",
		});
		await userEvent.click(more);
		await waitFor(() =>
			expect(mocks.list).toHaveBeenCalledWith({ name: "webapp", limit: 1000 }),
		);
		expect((await screen.findAllByRole("link")).length).toBe(201);
		expect(
			screen.queryByRole("button", { name: "Show older deployments" }),
		).toBeNull();
		first.unmount();
		// an address beyond the first page opens by itself
		renderTab({ jobId: "oldoldoldold" });
		expect(
			await screen.findByRole(
				"heading",
				{ name: "r5 · Deploy" },
				{ timeout: 8000 },
			),
		).toBeTruthy();
		expect(
			screen.queryByText("This deployment is not in the history"),
		).toBeNull();
	});

	it("shows the error when the history cannot be read, with a retry", async () => {
		mocks.list.mockRejectedValueOnce(new Error("boom"));
		renderTab();
		expect(
			await screen.findByText("Could not load the deployments"),
		).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(
			await screen.findByRole("navigation", { name: "Deployments" }),
		).toBeTruthy();
	});

	it("on a phone shows the list first and one log with a way back", async () => {
		mockViewport(false);
		const first = renderTab();
		expect(
			await screen.findByRole("navigation", { name: "Deployments" }),
		).toBeTruthy();
		expect(screen.queryByRole("log")).toBeNull();
		first.unmount();
		renderTab({ jobId: "aaaaaaaaaaa3" });
		expect(await screen.findByRole("log")).toBeTruthy();
		expect(
			screen
				.getByRole("link", { name: "All deployments" })
				.getAttribute("href"),
		).toBe("/docker/webapp/deployments");
		expect(
			screen.queryByRole("navigation", { name: "Deployments" }),
		).toBeNull();
	});

	it("has no accessibility violations, on a phone too", async () => {
		views.aaaaaaaaaaa3 = view("aaaaaaaaaaa3", {
			steps: [{ label: "Start", state: "done" }],
		});
		const wide = renderTab();
		await screen.findByRole("heading", { name: "r3 · Webhook" });
		push(["a line"], 1, true);
		await screen.findByText("a line");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
		wide.unmount();
		mockViewport(false);
		renderTab({ jobId: "aaaaaaaaaaa3" });
		await screen.findByRole("log");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});
