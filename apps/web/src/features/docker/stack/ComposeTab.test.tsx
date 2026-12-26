import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import {
	COMPOSE_TEXT,
	composeCheck,
	JELLYFIN_DETAIL,
	REVISIONS,
	TRACKER_DETAIL,
} from "../test-fixtures";
import { ComposeTab } from "./ComposeTab";

const mocks = vi.hoisted(() => ({
	composeGet: vi.fn(),
	save: vi.fn(),
	validate: vi.fn(),
	revisions: vi.fn(),
	revisionCompose: vi.fn(),
	deploy: vi.fn(),
	pullNow: vi.fn(),
	jobWatch: vi.fn(),
	logTail: vi.fn(),
	hostInfo: vi.fn(),
	deployedView: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		stacks: {
			compose: {
				get: { query: mocks.composeGet },
				save: { mutate: mocks.save },
				validate: { mutate: mocks.validate },
			},
			revisions: { query: mocks.revisions },
			revisionCompose: { query: mocks.revisionCompose },
			deployedView: { query: mocks.deployedView },
			deploy: { mutate: mocks.deploy },
			rollback: { mutate: vi.fn() },
			git: { pullNow: { mutate: mocks.pullNow } },
		},
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: mocks.logTail },
		},
	},
}));

/** What the access policy says Docker allows from here; a test changes it under the open tab. */
const level = vi.hoisted(() => {
	let view = false;
	const listeners = new Set<() => void>();
	return {
		get: () => view,
		set: (next: boolean) => {
			view = next;
			for (const listener of listeners) listener();
		},
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
});
vi.mock("@/features/access/FullAccessOnly", async (importOriginal) => {
	const { useSyncExternalStore } = await import("react");
	return {
		...(await importOriginal<object>()),
		useViewLevel: () => useSyncExternalStore(level.subscribe, level.get),
	};
});

const SHA = "b".repeat(64);
const serverFile = (over: Record<string, unknown> = {}) => ({
	text: COMPOSE_TEXT,
	sha256: SHA,
	deployedSha256: SHA,
	deployedText: COMPOSE_TEXT,
	readOnly: false,
	...over,
});

function renderTab(stack = JELLYFIN_DETAIL) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<ComposeTab stack={stack} />
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return queryClient;
}

const editor = () => screen.findByRole("textbox", { name: /compose/i });

beforeEach(() => {
	mocks.composeGet.mockReset().mockResolvedValue(serverFile());
	mocks.save.mockReset().mockResolvedValue({ sha256: "c".repeat(64) });
	mocks.validate.mockReset().mockResolvedValue(composeCheck());
	mocks.revisions.mockReset().mockResolvedValue(REVISIONS);
	mocks.revisionCompose
		.mockReset()
		.mockResolvedValue({ text: `${COMPOSE_TEXT}# old\n` });
	mocks.deploy.mockReset().mockResolvedValue({ jobId: "job-1", rev: 4 });
	mocks.pullNow.mockReset().mockResolvedValue({ jobId: null, head: "abc1234" });
	mocks.jobWatch.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.logTail.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.hostInfo.mockReset().mockResolvedValue({ timeZone: "Europe/Berlin" });
	mocks.deployedView.mockReset().mockResolvedValue({
		override: "services:\n  web:\n    labels:\n      dev.neo.stack: abc\n",
		merged: "name: jellyfin-merged\n",
	});
	mockViewport(true);
	level.set(false);
});

describe("ComposeTab", () => {
	it("keeps typed text when the file is read again changed, and does not save over it", async () => {
		const user = userEvent.setup();
		const client = renderTab();
		const box = (await editor()) as HTMLTextAreaElement;
		await user.click(box);
		await user.type(box, "# mine{enter}");
		mocks.composeGet.mockResolvedValue(
			serverFile({ text: "services: {}\n", sha256: "d".repeat(64) }),
		);
		await act(() => client.invalidateQueries());
		expect(
			await screen.findByText("The file changed on the host"),
		).toBeTruthy();
		expect(box.value).toContain("# mine");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		await waitFor(() => expect(mocks.save).toHaveBeenCalled());
		expect(mocks.save.mock.calls[0]?.[0]).toMatchObject({ baseSha256: SHA });
	});

	it("keeps typed text when the level drops to view under it", async () => {
		const user = userEvent.setup();
		const client = renderTab();
		const box = (await editor()) as HTMLTextAreaElement;
		await user.click(box);
		await user.type(box, "# mine{enter}");
		mocks.composeGet.mockRejectedValue(
			trpcError("Only full access shows this", "FORBIDDEN"),
		);
		act(() => level.set(true));
		await act(() => client.invalidateQueries());
		expect(((await editor()) as HTMLTextAreaElement).value).toContain("# mine");
	});

	it("shows the withheld tab where nothing was typed and the level drops", async () => {
		renderTab();
		await editor();
		act(() => level.set(true));
		expect(
			await screen.findByText(/are shown only with\s+full access/),
		).toBeTruthy();
		expect(screen.queryByRole("textbox", { name: /compose/i })).toBeNull();
	});

	it("shows the services outline and the file for an inline stack", async () => {
		renderTab();
		expect(await editor()).toBeTruthy();
		const outline = screen.getByLabelText("Services outline");
		expect(outline.textContent).toContain("web");
		expect(outline.textContent).toContain("nginx:1.27");
	});

	it("the editor is read-only for a git stack, with Pull latest", async () => {
		mocks.composeGet.mockResolvedValue(serverFile({ readOnly: true }));
		const user = userEvent.setup();
		renderTab(TRACKER_DETAIL);
		const box = (await editor()) as HTMLTextAreaElement;
		expect(box.readOnly).toBe(true);
		expect(screen.getByText(/Read-only/)).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Format" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		await user.click(screen.getByRole("button", { name: "Pull latest" }));
		expect(mocks.pullNow).toHaveBeenCalledWith({ name: "tracker" });
	});

	it("a pull that waits for approval does not say the latest was taken", async () => {
		mocks.composeGet.mockResolvedValue(serverFile({ readOnly: true }));
		mocks.pullNow.mockResolvedValue({ jobId: "job-pull", head: "abc1234" });
		mocks.jobWatch.mockImplementation(
			(_i: unknown, o: { onData: (v: unknown) => void }) => {
				o.onData({
					id: "job-pull",
					state: "succeeded",
					steps: [],
					message: "",
					result: { result: "needs-approval" },
				});
				return { unsubscribe: () => {} };
			},
		);
		const user = userEvent.setup();
		renderTab(TRACKER_DETAIL);
		await editor();
		await user.click(screen.getByRole("button", { name: "Pull latest" }));
		expect(
			await screen.findByText("tracker waits for your approval"),
		).toBeTruthy();
		expect(screen.queryByText("tracker pulled the latest from git")).toBeNull();
	});

	it("an edit shows up under Changes with the line counts", async () => {
		const user = userEvent.setup();
		renderTab();
		const box = await editor();
		await user.click(box);
		await user.type(box, "# note{enter}");
		await user.click(screen.getByRole("button", { name: /^Changes/ }));
		expect(await screen.findByText("Changes vs deployed")).toBeTruthy();
		expect(screen.getByText("Not deployed yet")).toBeTruthy();
	});

	it("saves then deploys, and sends the saved file's hash as the base", async () => {
		const user = userEvent.setup();
		renderTab();
		const box = await editor();
		await user.click(box);
		await user.type(box, "# note{enter}");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
		expect(mocks.save).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "jellyfin",
				id: JELLYFIN_DETAIL.id,
				baseSha256: SHA,
			}),
		);
		expect(
			await screen.findByRole("heading", {
				name: /Deploy changes to jellyfin/,
			}),
		).toBeTruthy();
	});

	/** A save that stays under way until it is finished; the host then holds what was sent. */
	function heldSave() {
		let finish: () => void = () => {};
		mocks.save.mockImplementationOnce(
			({ text }: { text: string }) =>
				new Promise((resolve) => {
					finish = () => {
						const sha256 = "c".repeat(64);
						mocks.composeGet.mockResolvedValue(serverFile({ text, sha256 }));
						resolve({ sha256 });
					};
				}),
		);
		return () => act(async () => finish());
	}

	it("takes what was saved as the new start, and keeps what was typed while the save ran", async () => {
		const finishSave = heldSave();
		const user = userEvent.setup();
		renderTab();
		const box = (await editor()) as HTMLTextAreaElement;
		await user.click(box);
		await user.type(box, "# one{enter}");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
		await user.type(box, "# two{enter}");
		await finishSave();
		await screen.findByRole("heading", { name: /Deploy changes to jellyfin/ });
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByText("The file changed on the host")).toBeNull();
		expect(box.value).toContain("# two");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2));
		expect(mocks.save.mock.calls[1]?.[0]).toMatchObject({
			baseSha256: "c".repeat(64),
			text: expect.stringContaining("# two"),
		});
	});

	it("keeps what was typed while the file of a box that is away was saved", async () => {
		const finishSave = heldSave();
		const user = userEvent.setup();
		renderTab({ ...JELLYFIN_DETAIL, box: "box-2", offlineSince: 1 });
		const box = (await editor()) as HTMLTextAreaElement;
		await user.click(box);
		await user.type(box, "# one{enter}");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(1));
		await user.type(box, "# two{enter}");
		await finishSave();
		expect(await screen.findByText(/^Compose file of .* saved$/)).toBeTruthy();
		expect(((await editor()) as HTMLTextAreaElement).value).toContain("# two");
		expect(screen.queryByText("The file changed on the host")).toBeNull();
	});

	it("a stale save shows the conflict and Reload fetches the file again", async () => {
		mocks.save.mockRejectedValue(trpcError("The file changed", "CONFLICT"));
		const user = userEvent.setup();
		renderTab();
		const box = await editor();
		await user.click(box);
		await user.type(box, "# note{enter}");
		await user.click(screen.getByRole("button", { name: "Deploy" }));
		expect(
			await screen.findByText("The file changed on the host"),
		).toBeTruthy();
		expect(mocks.deploy).not.toHaveBeenCalled();
		mocks.composeGet.mockResolvedValue(
			serverFile({ text: `${COMPOSE_TEXT}# theirs\n`, sha256: "d".repeat(64) }),
		);
		await user.click(screen.getByRole("button", { name: "Reload" }));
		await waitFor(() => expect(mocks.composeGet).toHaveBeenCalledTimes(2));
		await waitFor(() =>
			expect(screen.queryByText("The file changed on the host")).toBeNull(),
		);
		expect(((await editor()) as HTMLTextAreaElement).value).toContain(
			"# theirs",
		);
	});

	it("deploy confirm requires acknowledging privileged", async () => {
		mocks.validate.mockResolvedValue(composeCheck({ risks: ["privileged"] }));
		const user = userEvent.setup();
		renderTab();
		await editor();
		await user.click(screen.getByRole("button", { name: "Redeploy" }));
		const go = await screen.findAllByRole("button", { name: "Redeploy" });
		const confirm = go[go.length - 1] as HTMLButtonElement;
		await waitFor(() => expect(screen.getByRole("checkbox")).toBeTruthy());
		expect(confirm.disabled).toBe(true);
		await user.click(screen.getByRole("checkbox"));
		expect(confirm.disabled).toBe(false);
		await user.click(confirm);
		await waitFor(() => expect(mocks.deploy).toHaveBeenCalledTimes(1));
		expect(mocks.deploy).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "jellyfin",
				acknowledge: ["privileged"],
			}),
		);
	});

	it.each([
		["succeeded", "Deployed as r4"],
		["failed", "The deploy did not finish"],
	])(
		"a deploy that %s offers a link to its log in Deployments",
		async (state, headline) => {
			mocks.jobWatch.mockImplementation(
				(_input: unknown, handlers: { onData(view: unknown): void }) => {
					handlers.onData({
						id: "job-1",
						kind: "stack.deploy",
						state,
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
			const user = userEvent.setup();
			renderTab();
			await editor();
			await user.click(screen.getByRole("button", { name: "Redeploy" }));
			const go = await screen.findAllByRole("button", { name: "Redeploy" });
			await waitFor(() =>
				expect((go[go.length - 1] as HTMLButtonElement).disabled).toBe(false),
			);
			await user.click(go[go.length - 1] as HTMLElement);
			expect(await screen.findByText(headline)).toBeTruthy();
			expect(
				screen
					.getByRole("link", { name: "Open in Deployments" })
					.getAttribute("href"),
			).toBe("/docker/jellyfin/deployments/job-1");
		},
	);

	it("Validate puts the server's issues on their lines", async () => {
		mocks.validate.mockResolvedValue(
			composeCheck({
				ok: false,
				issues: [
					{
						severity: "error",
						code: "variable",
						service: "web",
						message: "unknown key",
						line: 3,
					},
				],
			}),
		);
		const user = userEvent.setup();
		renderTab();
		await editor();
		await user.click(screen.getByRole("button", { name: "Validate" }));
		expect(await screen.findByText("Line 3")).toBeTruthy();
		expect(screen.getByText("unknown key")).toBeTruthy();
	});

	it("History lists the revisions and Compare opens a diff", async () => {
		const user = userEvent.setup();
		renderTab();
		await editor();
		await user.click(screen.getByRole("button", { name: /^History/ }));
		expect(await screen.findByText("Revision history")).toBeTruthy();
		await user.click(
			screen.getAllByRole("button", { name: "Compare" })[0] as HTMLElement,
		);
		expect(
			await screen.findByRole("heading", { name: "r2 → current" }),
		).toBeTruthy();
	});

	it("has no accessibility violations", async () => {
		renderTab();
		await editor();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});

describe("What gets deployed", () => {
	const open = async (user: ReturnType<typeof userEvent.setup>) => {
		await editor();
		await user.click(
			screen.getByRole("button", { name: "What gets deployed" }),
		);
		return screen.findByRole("dialog");
	};

	it("asks for the stack and shows neod's additions, then the merged text", async () => {
		const user = userEvent.setup();
		renderTab();
		await editor();
		expect(mocks.deployedView).not.toHaveBeenCalled();
		const dialog = await open(user);
		expect(mocks.deployedView).toHaveBeenCalledWith({ name: "jellyfin" });
		await waitFor(() => expect(dialog.textContent).toContain("dev.neo.stack"));
		expect(dialog.textContent).not.toContain("jellyfin-merged");
		expect(dialog.textContent).toMatch(/last successful deploy/);
		expect(dialog.textContent).toMatch(/since then are not shown/);
		await user.click(within(dialog).getByRole("button", { name: "Merged" }));
		expect(dialog.textContent).toContain("jellyfin-merged");
		expect(within(dialog).queryByRole("textbox")).toBeNull();
		expect(within(dialog).queryByRole("button", { name: /Save/ })).toBeNull();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("says to deploy once when there is no merged text", async () => {
		mocks.deployedView.mockResolvedValue({
			override: "services: {}\n",
			merged: null,
		});
		const user = userEvent.setup();
		renderTab();
		const dialog = await open(user);
		await user.click(
			await within(dialog).findByRole("button", { name: "Merged" }),
		);
		expect(
			within(dialog).getByText("Deploy once to see the merged result."),
		).toBeTruthy();
	});

	it("names the Compose version when the last deploy could not merge", async () => {
		mocks.deployedView.mockResolvedValue({
			override: "services: {}\n",
			merged: null,
			mergeFailed: true,
		});
		const user = userEvent.setup();
		renderTab();
		const dialog = await open(user);
		await user.click(
			await within(dialog).findByRole("button", { name: "Merged" }),
		);
		expect(dialog.textContent).toMatch(/Docker Compose 2\.35 or newer/);
		expect(dialog.textContent).not.toContain("Deploy once");
	});

	it("says Not deployed yet when nothing was deployed", async () => {
		mocks.deployedView.mockResolvedValue({ override: null, merged: null });
		const user = userEvent.setup();
		renderTab();
		const dialog = await open(user);
		expect(await within(dialog).findByText("Not deployed yet")).toBeTruthy();
		expect(within(dialog).queryByRole("button", { name: "Merged" })).toBeNull();
	});

	it("offers a retry when reading fails, and is there in every view", async () => {
		mocks.deployedView.mockRejectedValueOnce(new Error("disk says no"));
		const user = userEvent.setup();
		renderTab();
		await editor();
		await user.click(screen.getByRole("button", { name: /^History/ }));
		await user.click(
			screen.getByRole("button", { name: "What gets deployed" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(await within(dialog).findByText("disk says no")).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(dialog.textContent).toContain("dev.neo.stack"));
	});
});
