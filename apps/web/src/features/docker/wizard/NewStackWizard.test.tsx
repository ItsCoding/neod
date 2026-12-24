import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { DONE } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { type WindowApi, WindowContext } from "@/lib/window";
import { AskingRouter } from "@/test/asking-router";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { composeCheck, JELLYFIN_DETAIL, SEED_STACKS } from "../test-fixtures";
import { NewStackWizard } from "./NewStackWizard";
import { offerPrefill, takePrefill } from "./prefill";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	watch: vi.fn(),
	features: vi.fn(),
	validate: vi.fn(),
	create: vi.fn(),
	settings: vi.fn(),
	tunnel: vi.fn(),
	hostnames: vi.fn(),
	jobWatch: vi.fn(),
	logTail: vi.fn(),
	get: vi.fn(),
	approve: vi.fn(),
	deployKey: vi.fn(),
	dropDraftKey: vi.fn(),
	keepDraftKey: vi.fn(),
	testAccess: vi.fn(),
	browse: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		stacks: {
			list: { query: mocks.list },
			watch: { subscribe: mocks.watch },
			create: { mutate: mocks.create },
			settings: { update: { mutate: mocks.settings } },
			compose: { validate: { mutate: mocks.validate } },
			get: { query: mocks.get },
			approve: { mutate: mocks.approve },
			paths: { browse: { query: mocks.browse } },
			git: {
				deployKey: { mutate: mocks.deployKey },
				dropDraftKey: { mutate: mocks.dropDraftKey },
				keepDraftKey: { mutate: mocks.keepDraftKey },
				testAccess: { mutate: mocks.testAccess },
			},
		},
		cloudflare: {
			status: { query: mocks.tunnel },
			hostnames: { query: mocks.hostnames },
		},
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: mocks.logTail },
		},
	},
}));

function renderWizard(win?: WindowApi, host: AppHost | null = null) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const wizard = <NewStackWizard />;
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					{win ? (
						<WindowContext.Provider value={{ window: win, visible: true }}>
							{wizard}
						</WindowContext.Provider>
					) : (
						wizard
					)}
				</main>
			</ToastProvider>
		),
	});
	const stackRoute = createRoute({
		getParentRoute: () => root,
		path: "/docker/$name",
		component: () => <p>opened stack</p>,
	});
	const deploymentRoute = createRoute({
		getParentRoute: () => root,
		path: "/docker/$name/deployments/$jobId",
		component: () => <p>opened deployment</p>,
	});
	const router = createRouter({
		routeTree: root.addChildren([stackRoute, deploymentRoute]),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<AppHostContext.Provider value={host}>
				<ConfirmProvider>
					<RouterProvider router={router} />
				</ConfirmProvider>
			</AppHostContext.Provider>
		</QueryClientProvider>,
	);
	return router;
}

const next = async (
	user: ReturnType<typeof userEvent.setup>,
	label = /Continue|Skip/,
) => user.click(await screen.findByRole("button", { name: label }));

beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue(SEED_STACKS);
	mocks.watch.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.features
		.mockReset()
		.mockResolvedValue(["docker", "docker.git", "docker.tunnel"]);
	mocks.validate.mockReset().mockResolvedValue(composeCheck());
	mocks.create
		.mockReset()
		.mockResolvedValue({ name: "paperless", jobId: null });
	mocks.settings.mockReset().mockResolvedValue({});
	mocks.tunnel.mockReset().mockResolvedValue({
		tunnel: { state: "healthy" },
		zones: ["example.org"],
	});
	mocks.hostnames.mockReset().mockResolvedValue([]);
	mocks.jobWatch.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.logTail.mockReset().mockReturnValue({ unsubscribe: () => {} });
	// one key per draft id, as the server does it
	mocks.deployKey
		.mockReset()
		.mockImplementation(({ draftId = "server-made" }) =>
			Promise.resolve({
				publicKey: `ssh-ed25519 key-of-${draftId}`,
				fingerprint: `SHA256:${draftId}`,
				draftId,
			}),
		);
	mocks.dropDraftKey.mockReset().mockResolvedValue(undefined);
	mocks.keepDraftKey.mockReset().mockResolvedValue(undefined);
	mocks.get.mockReset();
	mocks.approve.mockReset();
	mocks.testAccess
		.mockReset()
		.mockResolvedValue({ ok: true, head: "abc1234", error: null });
	mockViewport(true);
});

describe("NewStackWizard in a desktop window", () => {
	const fakeWindow = (): WindowApi => ({
		id: "w1",
		key: "docker/new",
		focused: true,
		close: vi.fn(),
		setTitle: vi.fn(),
		setBadge: vi.fn(),
		setChromeless: vi.fn(),
		setKeyboardCapture: vi.fn(),
		setCloseGuard: vi.fn(),
		toggleFullscreen: vi.fn(),
	});

	it("closing asks first once the wizard has input, and not before", async () => {
		const user = userEvent.setup();
		const win = fakeWindow();
		renderWizard(win);
		await screen.findByRole("heading", { name: "New stack" });
		expect(win.setCloseGuard).toHaveBeenLastCalledWith(null);
		await user.type(await screen.findByRole("textbox"), " ");
		await waitFor(() =>
			expect(win.setCloseGuard).toHaveBeenLastCalledWith(
				expect.stringContaining("has not been created yet"),
			),
		);
	});
});

describe("NewStackWizard as a screen of the Docker app", () => {
	const HOST: AppHost = {
		kind: "window",
		app: "docker",
		wide: true,
		visible: true,
		setImmersive: () => {},
		setBadge: () => {},
		back: () => {},
	};

	async function toReview(user: ReturnType<typeof userEvent.setup>) {
		await screen.findByRole("list", { name: "Progress" });
		await next(user);
		await user.type(await screen.findByLabelText("Stack name"), "paperless");
		await next(user);
		await next(user);
		await next(user, /Skip/);
		await user.click(
			await screen.findByRole("button", { name: "Deploy stack" }),
		);
	}

	it("draws no page header: the title bar has the title", async () => {
		renderWizard(undefined, HOST);
		await screen.findByRole("list", { name: "Progress" });
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
	});

	it("Cancel gives the screen to the stacks: nothing steps back into the wizard", async () => {
		const user = userEvent.setup();
		const router = renderWizard(undefined, HOST);
		const replace = vi.spyOn(router.history, "replace");
		await user.click(await screen.findByRole("link", { name: "Cancel" }));
		await waitFor(() => expect(replace).toHaveBeenCalledWith("/docker"));
	});

	it("a stack created without a deploy replaces the wizard with the stack", async () => {
		const user = userEvent.setup();
		const router = renderWizard(undefined, HOST);
		const replace = vi.spyOn(router.history, "replace");
		await toReview(user);
		await waitFor(() =>
			expect(replace).toHaveBeenCalledWith("/docker/paperless", DONE),
		);
	});

	// the wizard still holds its input at that moment: the stack is made, so nothing is lost with it
	it("a stack created without a deploy is opened without the leave question", async () => {
		const user = userEvent.setup();
		let at = () => "";
		render(
			<QueryClientProvider
				client={
					new QueryClient({ defaultOptions: { queries: { retry: false } } })
				}
			>
				<AppHostContext.Provider value={HOST}>
					<ToastProvider>
						<ConfirmProvider>
							<AskingRouter
								at="/docker/new"
								page={<NewStackWizard />}
								onRouter={(href) => {
									at = href;
								}}
							/>
						</ConfirmProvider>
					</ToastProvider>
				</AppHostContext.Provider>
			</QueryClientProvider>,
		);
		await toReview(user);
		await waitFor(() => expect(at()).toBe("/docker/paperless"));
		expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
	});

	it("a deploy that succeeded replaces the wizard with the stack", async () => {
		mocks.create.mockResolvedValue({ name: "paperless", jobId: "job-1" });
		mocks.jobWatch.mockImplementation(
			(_i: unknown, o: { onData: (v: unknown) => void }) => {
				o.onData({ id: "job-1", state: "succeeded", steps: [], message: "" });
				return { unsubscribe: () => {} };
			},
		);
		const user = userEvent.setup();
		const router = renderWizard(undefined, HOST);
		const replace = vi.spyOn(router.history, "replace");
		await toReview(user);
		await waitFor(() =>
			expect(replace).toHaveBeenCalledWith("/docker/paperless"),
		);
	});

	it("Open in Deployments replaces the wizard with the deployment", async () => {
		mocks.create.mockResolvedValue({ name: "paperless", jobId: "job-1" });
		mocks.jobWatch.mockImplementation(
			(_i: unknown, o: { onData: (v: unknown) => void }) => {
				o.onData({ id: "job-1", state: "running", steps: [], message: "" });
				return { unsubscribe: () => {} };
			},
		);
		const user = userEvent.setup();
		const router = renderWizard(undefined, HOST);
		const replace = vi.spyOn(router.history, "replace");
		await toReview(user);
		await user.click(
			await screen.findByRole("button", { name: "Open in Deployments" }),
		);
		await waitFor(() =>
			expect(replace).toHaveBeenCalledWith(
				"/docker/paperless/deployments/job-1",
			),
		);
	});
});

describe("NewStackWizard", () => {
	it("starts on the source step with the starter file and the five steps", async () => {
		renderWizard();
		expect(
			await screen.findByRole("heading", { name: "New stack" }),
		).toBeTruthy();
		const steps = screen.getByRole("list", { name: "Progress" });
		expect(steps.querySelectorAll("li:not(.bar)")).toHaveLength(5);
		expect(steps.querySelector("[aria-current=step]")?.textContent).toContain(
			"Source",
		);
	});

	it("refuses an empty name and a taken name, then creates the stack", async () => {
		const user = userEvent.setup();
		renderWizard();
		await screen.findByRole("heading", { name: "New stack" });
		await next(user);
		// Details: nothing typed yet.
		await next(user);
		expect(await screen.findByRole("alert")).toHaveProperty(
			"textContent",
			expect.stringContaining("Give the stack a name"),
		);
		const name = screen.getByLabelText("Stack name");
		await user.type(name, "jellyfin");
		expect(await screen.findByText(/already exists/)).toBeTruthy();
		await user.clear(name);
		await user.type(name, "paperless");
		await next(user);
		// Environment, Publishing (private by default), Review.
		await next(user);
		await next(user, /Skip/);
		expect(await screen.findByText("Review and deploy")).toBeTruthy();
		await waitFor(() => expect(mocks.validate).toHaveBeenCalled());
		await user.click(screen.getByRole("button", { name: "Deploy stack" }));
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "paperless",
				source: { kind: "inline" },
				deploy: true,
				publicHostname: null,
				internal: { service: "web", port: 8080 },
			}),
		);
		expect(typeof mocks.create.mock.calls[0]?.[0].opId).toBe("string");
	});

	describe("the ticks of Review", () => {
		type User = ReturnType<typeof userEvent.setup>;
		const tick = () => screen.findByRole("checkbox", { name: /host network/ });
		const toReview = async (user: User) => {
			await next(user);
			const name = await screen.findByLabelText("Stack name");
			await user.clear(name);
			await user.type(name, "paperless");
			await next(user);
			await next(user);
			await next(user, /Skip/);
		};

		beforeEach(() => {
			mocks.validate.mockResolvedValue(
				composeCheck({
					risks: ["network_mode_host"],
					riskKeys: ["network_mode_host|web|"],
				}),
			);
		});

		it("go with create, with what was shown when they were given", async () => {
			const user = userEvent.setup();
			renderWizard();
			await screen.findByRole("heading", { name: "New stack" });
			await waitFor(() => expect(mocks.validate).toHaveBeenCalled());
			await toReview(user);
			await user.click(await tick());
			await user.click(screen.getByRole("button", { name: "Deploy stack" }));
			await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
			expect(mocks.create.mock.calls[0]?.[0].review).toEqual({
				acknowledge: ["network_mode_host"],
				riskKeys: ["network_mode_host|web|"],
			});
		});

		// the server takes no ticks for a folder: the approval on the stack's page is the one that counts
		it("are not asked for a folder, which is allowed on the stack's page", async () => {
			mocks.browse.mockResolvedValue([
				{ name: "compose.yaml", dir: false, composeFile: "compose.yaml" },
			]);
			const user = userEvent.setup();
			renderWizard();
			await user.click(
				await screen.findByRole("radio", { name: /Directory on host/ }),
			);
			await user.click(screen.getByPlaceholderText("/srv/stacks/my-project"));
			await user.paste("/srv/stacks/old-app");
			await screen.findByText("compose.yaml detected");
			await waitFor(() => expect(mocks.validate).toHaveBeenCalled());
			await toReview(user);
			expect(screen.queryByRole("checkbox", { name: /host network/ })).toBe(
				null,
			);
			expect(screen.getByText(/allow these on its page/)).toBeTruthy();
			expect(
				screen.getByText("Extra powers are asked for on the stack's page"),
			).toBeTruthy();
			await user.click(screen.getByRole("button", { name: "Deploy stack" }));
			await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
			expect(mocks.create.mock.calls[0]?.[0].review).toBeUndefined();
		});

		it("are gone when the compose text changed after they were given", async () => {
			const user = userEvent.setup();
			renderWizard();
			await screen.findByRole("heading", { name: "New stack" });
			await waitFor(() => expect(mocks.validate).toHaveBeenCalled());
			await toReview(user);
			await user.click(await tick());
			expect(((await tick()) as HTMLInputElement).checked).toBe(true);
			// back to the file, change it, and forward again
			await user.click(screen.getByRole("button", { name: "Edit" }));
			await user.type(await screen.findByRole("textbox"), "# more\n");
			await toReview(user);
			expect(((await tick()) as HTMLInputElement).checked).toBe(false);
		});
	});

	it("follows the deploy job after create and opens the stack when it succeeds", async () => {
		mocks.create.mockResolvedValue({ name: "paperless", jobId: "job-1" });
		mocks.jobWatch.mockImplementation(
			(_i: unknown, o: { onData: (v: unknown) => void }) => {
				o.onData({
					id: "job-1",
					state: "succeeded",
					steps: [{ label: "Pull images", state: "done" }],
					message: "",
				});
				return { unsubscribe: () => {} };
			},
		);
		const user = userEvent.setup();
		const router = renderWizard();
		await screen.findByRole("heading", { name: "New stack" });
		await next(user);
		await user.type(await screen.findByLabelText("Stack name"), "paperless");
		await next(user);
		await next(user);
		await next(user, /Skip/);
		await user.click(
			await screen.findByRole("button", { name: "Deploy stack" }),
		);
		expect(await screen.findByTestId("deploy-progress")).toBeTruthy();
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/docker/paperless"),
		);
		expect(mocks.logTail).toHaveBeenCalledWith(
			{ id: "job-1", fromLine: 0 },
			expect.anything(),
		);
	});

	it("the progress screen links to the deployment of the create job in the Deployments tab", async () => {
		mocks.create.mockResolvedValue({ name: "paperless", jobId: "job-1" });
		mocks.jobWatch.mockImplementation(
			(_i: unknown, o: { onData: (v: unknown) => void }) => {
				o.onData({
					id: "job-1",
					state: "running",
					steps: [{ label: "Pull images", state: "running" }],
					message: "",
				});
				return { unsubscribe: () => {} };
			},
		);
		const user = userEvent.setup();
		const router = renderWizard();
		await screen.findByRole("heading", { name: "New stack" });
		await next(user);
		await user.type(await screen.findByLabelText("Stack name"), "paperless");
		await next(user);
		await next(user);
		await next(user, /Skip/);
		await user.click(
			await screen.findByRole("button", { name: "Deploy stack" }),
		);
		expect(await screen.findByTestId("deploy-progress")).toBeTruthy();
		await user.click(
			await screen.findByRole("button", { name: "Open in Deployments" }),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(
				"/docker/paperless/deployments/job-1",
			),
		);
	});

	describe("compose templates", () => {
		const checked = (needle: string) =>
			mocks.validate.mock.calls.some((c) =>
				String((c[0] as { text: string }).text).includes(needle),
			);

		it("lists a short bundled set, and choosing one fills the file, runs the check on it and suggests its name", async () => {
			const user = userEvent.setup();
			renderWizard();
			const picker = await screen.findByLabelText(/Start from a template/);
			const titles = within(picker)
				.getAllByRole("option")
				.map((o) => o.textContent);
			expect(titles.length - 1).toBeGreaterThanOrEqual(6);
			expect(titles.length - 1).toBeLessThanOrEqual(8);
			expect(titles).toContain("PostgreSQL");
			await user.selectOptions(picker, "postgres");
			await waitFor(() => expect(checked("postgres:17.5-alpine")).toBe(true));
			// the picker follows the file, and the variable the file needs is named
			expect((picker as HTMLSelectElement).value).toBe("postgres");
			expect(screen.getAllByText(/POSTGRES_PASSWORD/).length).toBeGreaterThan(
				0,
			);
			await next(user);
			expect(
				((await screen.findByLabelText("Stack name")) as HTMLInputElement)
					.value,
			).toBe("postgres");
		});

		it("a name the owner typed is kept; a name a template suggested is replaced by the next template's", async () => {
			const user = userEvent.setup();
			renderWizard();
			const picker = await screen.findByLabelText(/Start from a template/);
			await user.selectOptions(picker, "redis");
			await user.selectOptions(picker, "whoami");
			await next(user);
			const name = (await screen.findByLabelText(
				"Stack name",
			)) as HTMLInputElement;
			expect(name.value).toBe("whoami");
			await user.clear(name);
			await user.type(name, "mine");
			await user.click(screen.getByRole("button", { name: /Back/ }));
			await user.selectOptions(
				await screen.findByLabelText(/Start from a template/),
				"redis",
			);
			await next(user);
			expect(
				((await screen.findByLabelText("Stack name")) as HTMLInputElement)
					.value,
			).toBe("mine");
		});

		it("a file the owner edited is replaced only after the question, and Cancel keeps it", async () => {
			const user = userEvent.setup();
			renderWizard();
			const picker = await screen.findByLabelText(/Start from a template/);
			await user.type(await screen.findByRole("textbox"), "# my notes\n");
			await user.selectOptions(picker, "redis");
			const dialog = await screen.findByRole("dialog", {
				name: "Replace your compose file?",
			});
			await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
			await new Promise((r) => setTimeout(r, 600));
			expect(checked("redis:7.4.3-alpine")).toBe(false);
			expect((picker as HTMLSelectElement).value).toBe("");
			await user.selectOptions(picker, "redis");
			await user.click(
				await screen.findByRole("button", { name: "Replace file" }),
			);
			await waitFor(() => expect(checked("redis:7.4.3-alpine")).toBe(true));
			expect((picker as HTMLSelectElement).value).toBe("redis");
		});

		it("a template can be replaced by another without a question", async () => {
			const user = userEvent.setup();
			renderWizard();
			const picker = await screen.findByLabelText(/Start from a template/);
			await user.selectOptions(picker, "redis");
			await user.selectOptions(picker, "nginx");
			expect(screen.queryByRole("dialog")).toBeNull();
			await waitFor(() => expect(checked("nginx:1.28.0-alpine")).toBe(true));
		});
	});

	it("goes back to Details when the server says the name exists", async () => {
		mocks.create.mockRejectedValue(
			trpcError("A stack named paperless already exists.", "CONFLICT"),
		);
		const user = userEvent.setup();
		renderWizard();
		await screen.findByRole("heading", { name: "New stack" });
		await next(user);
		await user.type(await screen.findByLabelText("Stack name"), "paperless");
		await next(user);
		await next(user);
		await next(user, /Skip/);
		await user.click(
			await screen.findByRole("button", { name: "Deploy stack" }),
		);
		expect(await screen.findByLabelText("Stack name")).toBeTruthy();
		expect(await screen.findByText(/already exists/)).toBeTruthy();
	});

	it("hides the tunnel choice without docker.tunnel and the git source without docker.git", async () => {
		mocks.features.mockResolvedValue(["docker"]);
		const user = userEvent.setup();
		renderWizard();
		await screen.findByRole("heading", { name: "New stack" });
		expect(screen.queryByText("Git repository")).toBeNull();
		await next(user);
		await user.type(await screen.findByLabelText("Stack name"), "paperless");
		await next(user);
		await next(user);
		expect(await screen.findByText("Keep it private")).toBeTruthy();
		expect(screen.queryByText("Publish via Cloudflare Tunnel")).toBeNull();
		expect(mocks.tunnel).not.toHaveBeenCalled();
	});

	it("publishes through the tunnel with a hostname and an access policy", async () => {
		const user = userEvent.setup();
		renderWizard();
		await screen.findByRole("heading", { name: "New stack" });
		await next(user);
		await user.type(await screen.findByLabelText("Stack name"), "paperless");
		await next(user);
		await next(user);
		await user.click(await screen.findByText("Publish via Cloudflare Tunnel"));
		const mail = await screen.findByLabelText("E-mail address");
		await user.type(mail, "me@example.org{Enter}");
		await next(user);
		await user.click(
			await screen.findByRole("button", { name: "Deploy stack" }),
		);
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create.mock.calls[0]?.[0].publicHostname).toEqual({
			label: "paperless",
			zone: "example.org",
			service: "web",
			port: 8080,
			access: { mode: "access", emails: ["me@example.org"] },
		});
	});

	it("has no accessibility violations on the first step", async () => {
		renderWizard();
		await screen.findByRole("heading", { name: "New stack" });
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});

	it("renders on a phone", async () => {
		mockViewport(false);
		renderWizard();
		expect(
			await screen.findByRole("heading", { name: "New stack" }),
		).toBeTruthy();
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

describe("NewStackWizard with a file handed over by the App Store", () => {
	it("puts name and file into the editor, says why, and creates nothing", async () => {
		const user = userEvent.setup();
		offerPrefill({
			name: "paperless",
			text: "services:\n  handed:\n    image: nginx\n",
			note: "It builds from files.",
		});
		renderWizard();
		await screen.findByRole("heading", { name: "New stack" });
		expect(await screen.findByText("It builds from files.")).toBeTruthy();
		expect(
			((await screen.findByRole("textbox")) as HTMLTextAreaElement).value,
		).toContain("handed:");
		await next(user);
		expect(
			((await screen.findByLabelText("Stack name")) as HTMLInputElement).value,
		).toBe("paperless");
		expect(mocks.create).not.toHaveBeenCalled();
		expect(takePrefill()).toBeNull();
	});
});

// five steps and back again: more clicks than the default time allows on a busy machine
describe("NewStackWizard with a Git source", { timeout: 20_000 }, () => {
	const URL = "git@example.com:user/app.git";
	type User = ReturnType<typeof userEvent.setup>;

	async function chooseGit(user: User) {
		await user.click(
			await screen.findByRole("radio", { name: /Git repository/ }),
		);
		await user.click(screen.getByLabelText("Repository URL"));
		await user.paste(URL);
	}

	/** The public key on screen. */
	const shownKey = async () =>
		(
			(await screen.findByDisplayValue(
				/^ssh-ed25519 key-of-/,
			)) as HTMLInputElement
		).value;

	/** "Continue" on the Source step needs a successful test of the access. */
	async function testAccess(user: User) {
		await user.click(screen.getByRole("button", { name: "Test access" }));
		await screen.findByText("Connected");
	}

	const draftIds = () =>
		new Set(mocks.deployKey.mock.calls.map((c) => c[0].draftId));

	async function onToReview(user: User) {
		await next(user);
		const name = await screen.findByLabelText("Stack name");
		await user.clear(name);
		await user.click(name);
		await user.paste("app-one");
		await next(user);
		await next(user);
		await next(user, /Skip/);
		await screen.findByRole("button", { name: "Deploy stack" });
	}

	it("keeps one deploy key for the setup, whatever is changed on the way, and creates with its id", async () => {
		const user = userEvent.setup();
		renderWizard();
		await chooseGit(user);
		const key = await shownKey();
		await testAccess(user);
		// on and back: the same key, and the test of it still counts
		await next(user);
		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(await shownKey()).toBe(key);
		expect(screen.getByText("Connected")).toBeTruthy();
		// another URL, another kind of access and back, another source and back
		await user.type(screen.getByLabelText("Repository URL"), "x");
		await user.click(screen.getByText("Public repo"));
		await user.click(screen.getByText("Deploy key"));
		expect(await shownKey()).toBe(key);
		await user.click(screen.getByRole("radio", { name: /Compose file/ }));
		await user.click(screen.getByRole("radio", { name: /Git repository/ }));
		expect(await shownKey()).toBe(key);
		await testAccess(user);
		expect(draftIds().size).toBe(1);
		const [draftId] = draftIds();
		expect(mocks.testAccess).toHaveBeenLastCalledWith(
			expect.objectContaining({ draftId }),
		);

		await onToReview(user);
		await user.click(screen.getByRole("button", { name: "Deploy stack" }));
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create.mock.calls[0]?.[0].gitDraftId).toBe(draftId);
		expect(mocks.dropDraftKey.mock.calls.length).toBeLessThanOrEqual(1);
	});

	it("drops the draft key when the setup is left, and the next setup has another one", async () => {
		const user = userEvent.setup();
		renderWizard();
		await chooseGit(user);
		const key = await shownKey();
		const [draftId] = draftIds();
		// a step on and back is not leaving
		await testAccess(user);
		await next(user);
		await user.click(screen.getByRole("button", { name: "Back" }));
		expect(mocks.dropDraftKey).not.toHaveBeenCalled();
		// Cancel, a closed window and any other way out take the wizard off the screen
		cleanup();
		expect(mocks.dropDraftKey).toHaveBeenCalledWith({ draftId });
		renderWizard();
		await chooseGit(user);
		expect(await shownKey()).not.toBe(key);
	});

	it("a key that was made again under the same id is not the one that was tested", async () => {
		const user = userEvent.setup();
		renderWizard();
		await chooseGit(user);
		await shownKey();
		await testAccess(user);
		await next(user);
		// the server no longer has the draft: the same id now gets another key, and the answer takes a moment
		let answer = () => {};
		mocks.deployKey.mockImplementation(
			({ draftId }: { draftId: string }) =>
				new Promise((resolve) => {
					answer = () =>
						resolve({
							publicKey: "ssh-ed25519 key-of-a-new-one",
							fingerprint: "SHA256:another",
							draftId,
						});
				}),
		);
		await user.click(screen.getByRole("button", { name: "Back" }));
		// what is typed while the answer is on its way stays
		await user.type(screen.getByLabelText("Compose file path"), "x");
		await testAccess(user);
		await act(async () => answer());
		expect(await shownKey()).toBe("ssh-ed25519 key-of-a-new-one");
		expect(screen.queryByText("Connected")).toBeNull();
		expect(screen.getByText(/Not tested yet/)).toBeTruthy();
		expect(
			(screen.getByLabelText("Compose file path") as HTMLInputElement).value,
		).toBe("compose.yamlx");
	});

	it("keeps the key of a setup that stays open, from any step, and stops when it is left", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
			renderWizard();
			await chooseGit(user);
			const key = await shownKey();
			await testAccess(user);
			// a later step: the panel that shows the key is not on screen
			await next(user);
			const [draftId] = draftIds();
			await vi.advanceTimersByTimeAsync(26 * 3_600_000);
			expect(mocks.keepDraftKey.mock.calls.length).toBeGreaterThanOrEqual(25);
			expect(mocks.keepDraftKey).toHaveBeenLastCalledWith({ draftId });
			// keeping asks for no key, so none can be made unseen
			expect(mocks.deployKey).toHaveBeenCalledTimes(1);
			await user.click(screen.getByRole("button", { name: "Back" }));
			expect(await shownKey()).toBe(key);
			cleanup();
			mocks.keepDraftKey.mockClear();
			await vi.advanceTimersByTimeAsync(3 * 3_600_000);
			expect(mocks.keepDraftKey).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("asks for no key and drops none when the setup never used one", async () => {
		renderWizard();
		await screen.findByRole("heading", { name: "New stack" });
		cleanup();
		expect(mocks.deployKey).not.toHaveBeenCalled();
		expect(mocks.dropDraftKey).not.toHaveBeenCalled();
	});

	it("Regenerate makes a new key and gives up the old one", async () => {
		const user = userEvent.setup();
		renderWizard();
		await chooseGit(user);
		const key = await shownKey();
		const [old] = draftIds();
		await user.click(screen.getByRole("button", { name: "Regenerate" }));
		await waitFor(async () => expect(await shownKey()).not.toBe(key));
		expect(mocks.dropDraftKey).toHaveBeenCalledWith({ draftId: old });
	});

	it("a deploy that waits for approval is not opened as deployed; it is reviewed and approved right there", async () => {
		const steps = (done: number) =>
			["Validate", "Write files", "Start"].map((label, i) => ({
				label,
				state: i < done ? "done" : "pending",
			}));
		mocks.create.mockResolvedValue({ name: "app-one", jobId: "job-1" });
		mocks.jobWatch.mockImplementation(
			(input: { id: string }, o: { onData: (v: unknown) => void }) => {
				o.onData({
					id: input.id,
					state: "succeeded",
					steps: steps(input.id === "job-1" ? 1 : 3),
					message: "",
					result: {
						result: input.id === "job-1" ? "needs-approval" : "succeeded",
					},
				});
				return { unsubscribe: () => {} };
			},
		);
		mocks.get.mockResolvedValue({
			...JELLYFIN_DETAIL,
			name: "app-one",
			approval: {
				commit: "e81b7c4",
				risks: ["network_mode_host"],
				details: ["network_mode_host|recorder|"],
				token: "tok-1",
				at: 1,
			},
		});
		mocks.approve.mockResolvedValue({ jobId: "job-2", rev: 2 });
		const user = userEvent.setup();
		const router = renderWizard();
		await chooseGit(user);
		await shownKey();
		await testAccess(user);
		await onToReview(user);
		await user.click(screen.getByRole("button", { name: "Deploy stack" }));

		expect(await screen.findByText("Needs your approval")).toBeTruthy();
		expect(
			screen.getByRole("heading", { name: "app-one waits for your approval" }),
		).toBeTruthy();
		expect(screen.getByText("Waiting for approval")).toBeTruthy();
		expect(screen.queryByText("Succeeded")).toBeNull();
		expect(
			screen.getByRole("list", { name: "Steps" }).querySelectorAll("li.is-ok"),
		).toHaveLength(1);
		expect(router.state.location.pathname).toBe("/");

		await user.click(screen.getByRole("button", { name: "Review and deploy" }));
		const dialog = await screen.findByRole("dialog");
		const approve = within(dialog).getByRole("button", {
			name: "Approve and deploy",
		});
		expect((approve as HTMLButtonElement).disabled).toBe(true);
		expect(mocks.approve).not.toHaveBeenCalled();
		await user.click(within(dialog).getByRole("checkbox"));
		await user.click(approve);
		await waitFor(() =>
			expect(mocks.approve).toHaveBeenCalledWith(
				expect.objectContaining({
					name: "app-one",
					acknowledge: ["network_mode_host"],
					token: "tok-1",
				}),
			),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/docker/app-one"),
		);
	});
});
