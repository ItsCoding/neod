import type { StackDetail } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { DONE } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import { AskingRouter } from "@/test/asking-router";
import { confirmRequiredError } from "@/test/errors";
import { keptApp } from "@/test/kept-app";
import { mockViewport } from "@/test/media";
import {
	composeService,
	JELLYFIN_DETAIL,
	TRACKER_DETAIL,
} from "../test-fixtures";
import { SettingsTab } from "./SettingsTab";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	update: vi.fn(),
	testAccess: vi.fn(),
	regenerate: vi.fn(),
	detach: vi.fn(),
	action: vi.fn(),
	confirm: vi.fn(),
	del: vi.fn(),
	jobWatch: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: vi.fn().mockResolvedValue({ enabled: false }) } },
		auth: { confirm: { mutate: mocks.confirm } },
		stacks: {
			sleep: { get: { query: async () => null } },
			settings: { update: { mutate: mocks.update } },
			git: {
				testAccess: { mutate: mocks.testAccess },
				regenerateWebhookSecret: { mutate: mocks.regenerate },
				detach: { mutate: mocks.detach },
			},
			action: { mutate: mocks.action },
			delete: { mutate: mocks.del },
		},
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: vi.fn() },
		},
	},
}));

const GIT: StackDetail = {
	...TRACKER_DETAIL,
	services: [composeService({ name: "app" }), composeService({ name: "db" })],
	webhook: {
		url: "https://hooks.example.org/hooks/git/abc",
		lastDelivery: null,
	},
	poll: { lastCheck: Date.now() - 120_000, error: null },
	deployKey: { publicKey: "ssh-ed25519 AAAA", fingerprint: "SHA256:xyz" },
};

const DOCKER_WINDOW: AppHost = {
	kind: "window",
	app: "docker",
	wide: true,
	visible: true,
	setImmersive: () => {},
	setBadge: () => {},
	back: () => {},
};

function renderTab(
	stack = GIT,
	features: string[] = ["docker", "docker.tunnel", "docker.git"],
	wrapper?: (props: { children: ReactNode }) => ReactNode,
) {
	mocks.features.mockResolvedValue(features);
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<main>
						<SettingsTab stack={stack} />
					</main>
				</ConfirmProvider>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<AppHostContext.Provider value={DOCKER_WINDOW}>
				<RouterProvider router={router} />
			</AppHostContext.Provider>
		</QueryClientProvider>,
		{ wrapper },
	);
	return router;
}

beforeEach(() => {
	mocks.update.mockReset().mockResolvedValue(GIT);
	mocks.testAccess
		.mockReset()
		.mockResolvedValue({ ok: true, head: "abc1234", error: null });
	mocks.regenerate.mockReset().mockResolvedValue({
		url: "https://hooks.example.org/hooks/git/new",
		secret: "s3cr3t-value",
	});
	mocks.detach.mockReset().mockResolvedValue({ ...GIT, warnings: [] });
	mocks.action.mockReset().mockResolvedValue({ jobId: "j" });
	mocks.confirm.mockReset().mockResolvedValue({ csrfToken: "t" });
	mockViewport(true);
});

describe("SettingsTab", () => {
	it("shows the name read-only and points to Duplicate", async () => {
		renderTab();
		const name = (await screen.findByLabelText(
			"Stack name",
		)) as HTMLInputElement;
		expect(name.disabled).toBe(true);
		expect(name.value).toBe("tracker");
		expect(screen.getByText(/Duplicate/)).toBeTruthy();
	});

	it("keeps its phone app mounted while a change is unsaved", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		renderTab(GIT, undefined, Kept);
		await screen.findByRole("button", { name: "Save" });
		expect(held()).toBe(false);
		await user.type(screen.getByLabelText(/^Description/), "Chat bot");
		expect(held()).toBe(true);
	});

	it("the save bar sends only the changed keys", async () => {
		const user = userEvent.setup();
		renderTab();
		const save = await screen.findByRole("button", { name: "Save" });
		expect((save as HTMLButtonElement).disabled).toBe(true);
		await user.type(screen.getByLabelText(/^Description/), "Chat bot");
		await user.selectOptions(screen.getByLabelText("Restart policy"), "always");
		await user.click(save);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(mocks.update).toHaveBeenCalledWith({
			name: "tracker",
			id: TRACKER_DETAIL.id,
			patch: { description: "Chat bot", restartPolicy: "always" },
		});
	});

	it("a save the server refuses for an old login asks for the password, then saves", async () => {
		mocks.update.mockRejectedValueOnce(confirmRequiredError());
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("button", { name: "Save" });
		await user.type(screen.getByLabelText(/^Description/), "Chat bot");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByRole("heading", { name: "Confirm it's you" }),
		).toBeTruthy();
		await user.type(screen.getByLabelText(/Password/), "pw");
		await user.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign/ }),
		);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(2));
	});

	it("limits are sent as numbers and an empty field means no limit", async () => {
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("button", { name: "Save" });
		await user.click(screen.getByText("Advanced"));
		await user.type(screen.getByLabelText("CPU limit for app"), "1.5");
		await user.type(screen.getByLabelText("Memory limit for app"), "512");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(mocks.update.mock.calls[0]?.[0].patch.limits).toEqual({
			app: { cpus: 1.5, memoryMiB: 512 },
			db: { cpus: null, memoryMiB: null },
		});
	});

	it("refuses a limit that is not a number", async () => {
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("button", { name: "Save" });
		await user.click(screen.getByText("Advanced"));
		await user.type(screen.getByLabelText("CPU limit for app"), "lots");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(
			await screen.findByText(/CPU limit of app must be a number/),
		).toBeTruthy();
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it("webhook secret regenerate needs a confirmation, then shows the new secret once", async () => {
		mocks.regenerate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue({
				url: "https://hooks.example.org/hooks/git/new",
				secret: "s3cr3t-value",
			});
		const user = userEvent.setup();
		renderTab({ ...GIT, autoDeploy: { mode: "webhook", pollMinutes: 5 } });
		await user.click(
			await screen.findByRole("button", { name: "Regenerate secret" }),
		);
		expect(
			await screen.findByRole("heading", { name: "Confirm it's you" }),
		).toBeTruthy();
		await user.type(screen.getByLabelText(/Password/), "pw");
		await user.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign/ }),
		);
		expect(
			await screen.findByRole("heading", { name: "New webhook secret" }),
		).toBeTruthy();
		expect(mocks.regenerate).toHaveBeenCalledTimes(2);
	});

	it("Detach from git says what goes and what stays, and nothing happens on Cancel", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Detach from git…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Detach tracker from git?",
		});
		for (const text of [
			/deploy key/i,
			/webhook URL and its secret/i,
			/Polling and automatic deploys/i,
			/git history/i,
			/checked-out files/i,
			/deploy history/i,
			/Nothing is deployed, restarted or stopped/i,
			/not contacted or changed/i,
		])
			expect(within(dialog).getAllByText(text).length).toBeGreaterThan(0);
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(mocks.detach).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog", { name: /Detach/ })).toBeNull();
	});

	it("Detach from git asks the server once with a fresh operation id, then refreshes and closes", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Detach from git…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Detach tracker from git?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Detach from git" }),
		);
		await waitFor(() => expect(mocks.detach).toHaveBeenCalledTimes(1));
		expect(mocks.detach).toHaveBeenCalledWith({
			name: "tracker",
			opId: expect.stringMatching(/^[0-9a-f-]{36}$/),
		});
		await waitFor(() =>
			expect(screen.queryByRole("dialog", { name: /Detach/ })).toBeNull(),
		);
		expect(await screen.findByText(/is detached from git/)).toBeTruthy();
	});

	it("Detach from git needs a confirmation: the confirm dialog opens, then the call runs again", async () => {
		mocks.detach
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue({ ...GIT, warnings: [] });
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Detach from git…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Detach tracker from git?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Detach from git" }),
		);
		expect(
			await screen.findByRole("heading", { name: "Confirm it's you" }),
		).toBeTruthy();
		await user.type(screen.getByLabelText(/Password/), "pw");
		await user.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign/ }),
		);
		await waitFor(() => expect(mocks.detach).toHaveBeenCalledTimes(2));
	});

	it("Detach from git tells what could not be removed instead of closing as if all went", async () => {
		mocks.detach.mockResolvedValue({
			...GIT,
			warnings: [
				"The deploy key was not deleted from neod's secret store; it is still stored (sealed) and no longer used.",
			],
		});
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Detach from git…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Detach tracker from git?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Detach from git" }),
		);
		const after = await screen.findByRole("dialog", {
			name: /tracker is detached, with a warning/,
		});
		expect(within(after).getByText(/deploy key was not deleted/)).toBeTruthy();
		expect(within(after).queryByText("Removed")).toBeNull();
		// no success toast that would claim everything went
		expect(screen.queryByText(/is detached from git/)).toBeNull();
		await user.click(within(after).getByRole("button", { name: "Done" }));
		expect(screen.queryByRole("dialog", { name: /detached/ })).toBeNull();
	});

	it("Detach from git shows the server's refusal and stays open", async () => {
		mocks.detach.mockRejectedValue(
			new Error(
				"There is no checkout to keep yet. Deploy the stack once, then detach it.",
			),
		);
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Detach from git…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Detach tracker from git?",
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Detach from git" }),
		);
		expect(await within(dialog).findByRole("alert")).toBeTruthy();
		expect(within(dialog).getByText(/no checkout to keep yet/)).toBeTruthy();
	});

	it("a directory stack has no Detach button", async () => {
		renderTab({
			...GIT,
			sourceSpec: {
				kind: "directory",
				path: "/srv/stacks/tracker",
				composeFile: "compose.yaml",
			},
			webhook: null,
			poll: null,
			deployKey: null,
		});
		await screen.findByRole("button", { name: "Save" });
		expect(
			screen.queryByRole("button", { name: "Detach from git…" }),
		).toBeNull();
	});

	it("webhook mode is absent without docker.tunnel", async () => {
		renderTab(GIT, ["docker", "docker.git"]);
		await screen.findByRole("button", { name: "Save" });
		expect(screen.queryByLabelText("Trigger")).toBeNull();
		expect(screen.getByLabelText("Check every")).toBeTruthy();
	});

	it("Test access asks the host", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(
			await screen.findByRole("button", { name: "Test access" }),
		);
		await waitFor(() => expect(mocks.testAccess).toHaveBeenCalledTimes(1));
		expect(mocks.testAccess.mock.calls[0]?.[0]).toMatchObject({
			branch: "main",
			auth: "deployKey",
			name: "tracker",
		});
	});

	it("the deploy key row shows the public key to copy, the fingerprint and the read-only badge", async () => {
		renderTab();
		const key = (await screen.findByLabelText(
			"Public key",
		)) as HTMLInputElement;
		expect(key.value).toBe("ssh-ed25519 AAAA");
		expect(
			screen.getByRole("button", { name: "Copy Public key" }),
		).toBeTruthy();
		expect(screen.getByText("SHA256:xyz")).toBeTruthy();
		expect(screen.getByText("read-only")).toBeTruthy();
	});

	it("a git stack whose deploy key is not created yet shows no public key", async () => {
		renderTab({ ...GIT, deployKey: null });
		await screen.findByRole("button", { name: "Save" });
		expect(screen.queryByLabelText("Public key")).toBeNull();
		expect(screen.getByText("not created yet")).toBeTruthy();
	});

	describe("host key confirmation", () => {
		const FP_A = "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s";
		const FP_B = "SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM";
		const UNKNOWN = {
			ok: false,
			head: null,
			error: `Confirm the host key of git.example.org: ${FP_A}, ${FP_B}`,
			hostKey: {
				fingerprint: FP_A,
				known: false,
				host: "git.example.org",
				fingerprints: [FP_A, FP_B],
			},
		};
		const TRUST = { name: "Trust this host key and test again" };

		it("shows the host and the fingerprints, trusts nothing by itself, and the button re-sends the test with trustHost", async () => {
			mocks.testAccess.mockResolvedValue(UNKNOWN);
			const user = userEvent.setup();
			renderTab();
			await user.click(
				await screen.findByRole("button", { name: "Test access" }),
			);
			expect(await screen.findByRole("button", TRUST)).toBeTruthy();
			expect(
				screen.getByText(/Confirm the host key of git\.example\.org/),
			).toBeTruthy();
			expect(screen.getByText(FP_A)).toBeTruthy();
			expect(screen.getByText(FP_B)).toBeTruthy();
			expect(mocks.testAccess).toHaveBeenCalledTimes(1);
			expect(mocks.testAccess.mock.calls[0]?.[0]).not.toHaveProperty(
				"trustHost",
			);
			const results = await axe(document.body);
			expect(results.violations.map((v) => v.id)).toEqual([]);

			mocks.testAccess.mockResolvedValue({
				ok: true,
				head: "abc1234",
				error: null,
				hostKey: { fingerprint: FP_A, known: true },
			});
			await user.click(screen.getByRole("button", TRUST));
			await waitFor(() => expect(mocks.testAccess).toHaveBeenCalledTimes(2));
			expect(mocks.testAccess.mock.calls[1]?.[0]).toMatchObject({
				name: "tracker",
				trustHost: true,
				// exactly what was on screen
				trustFingerprints: [FP_A, FP_B],
			});
			expect(await screen.findByText("Repository reachable")).toBeTruthy();
			expect(screen.queryByRole("button", TRUST)).toBeNull();
		});

		it("a key that changed between the scans has no trust button; Test again scans without trusting", async () => {
			const FP_C = "SHA256:9Zy8Xw7Vu6Ts5Rq4Po3Nm2Lk1Jh0Gf9Ed8Cb7Ba6Zz";
			mocks.testAccess.mockResolvedValue(UNKNOWN);
			const user = userEvent.setup();
			renderTab();
			await user.click(
				await screen.findByRole("button", { name: "Test access" }),
			);
			mocks.testAccess.mockResolvedValue({
				ok: false,
				head: null,
				error: "The host key changed since you looked; test again",
				hostKey: {
					fingerprint: FP_C,
					known: false,
					host: "git.example.org",
					fingerprints: [FP_C],
					changedSinceSeen: true,
				},
			});
			await user.click(await screen.findByRole("button", TRUST));
			expect(await screen.findByText(FP_C)).toBeTruthy();
			expect(screen.getByText(/changed since you looked/)).toBeTruthy();
			expect(screen.queryByRole("button", TRUST)).toBeNull();
			mocks.testAccess.mockClear();
			mocks.testAccess.mockResolvedValue({
				...UNKNOWN,
				hostKey: {
					...UNKNOWN.hostKey,
					fingerprint: FP_C,
					fingerprints: [FP_C],
				},
			});
			await user.click(screen.getByRole("button", { name: "Test again" }));
			await waitFor(() => expect(mocks.testAccess).toHaveBeenCalledTimes(1));
			expect(mocks.testAccess.mock.calls[0]?.[0]).not.toHaveProperty(
				"trustHost",
			);
			expect(await screen.findByRole("button", TRUST)).toBeTruthy();
		});

		it("a changed host key shows the error and no confirm button", async () => {
			mocks.testAccess.mockResolvedValue({
				ok: false,
				head: null,
				error:
					"Host key verification failed: the key of git.example.org changed",
				hostKey: { fingerprint: FP_A, known: true },
			});
			const user = userEvent.setup();
			renderTab();
			await user.click(
				await screen.findByRole("button", { name: "Test access" }),
			);
			expect(await screen.findByText("Repository not reachable")).toBeTruthy();
			expect(screen.queryByRole("button", TRUST)).toBeNull();
			expect(mocks.testAccess).toHaveBeenCalledTimes(1);
		});
	});

	it("an inline stack has no auto-deploy, only a note", async () => {
		renderTab(JELLYFIN_DETAIL, ["docker"]);
		expect(await screen.findByText("Needs a git source")).toBeTruthy();
		expect(screen.queryByText("Test access")).toBeNull();
	});

	it("take down asks first and stops the stack", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(await screen.findByRole("button", { name: "Take down" }));
		expect(mocks.action).not.toHaveBeenCalled();
		const dialog = await screen.findByRole("dialog");
		await user.click(
			Array.from(dialog.querySelectorAll("button")).find(
				(b) => b.textContent === "Take down",
			) as HTMLElement,
		);
		expect(mocks.action).toHaveBeenCalledWith(
			expect.objectContaining({ name: "tracker", action: "down" }),
		);
	});

	it("a deleted stack gives its screen to the list: nothing steps back to it", async () => {
		const user = userEvent.setup();
		mocks.del.mockResolvedValue({ jobId: "job-1" });
		mocks.jobWatch.mockImplementation(
			(_input: unknown, handlers: { onData(view: unknown): void }) => {
				handlers.onData({
					id: "job-1",
					kind: "stack.delete",
					state: "succeeded",
					progress: 100,
					message: "",
					steps: [],
					target: "tracker",
					createdAt: 1,
					updatedAt: 2,
					result: null,
				});
				return { unsubscribe: () => {} };
			},
		);
		const router = renderTab();
		const replace = vi.spyOn(router.history, "replace");
		await user.click(
			await screen.findByRole("button", { name: "Delete stack…" }),
		);
		await user.type(screen.getByLabelText(/Type/), "tracker");
		await user.click(screen.getByRole("button", { name: "Delete stack" }));
		await waitFor(() => expect(replace).toHaveBeenCalledWith("/docker", DONE));
	});

	// the changed field goes with the stack: there is nothing left to keep it for
	it("a stack deleted with a changed form is left without the leave question", async () => {
		const user = userEvent.setup();
		mocks.features.mockResolvedValue(["docker"]);
		mocks.del.mockResolvedValue({ jobId: "job-1" });
		mocks.jobWatch.mockImplementation(
			(_input: unknown, handlers: { onData(view: unknown): void }) => {
				handlers.onData({
					id: "job-1",
					kind: "stack.delete",
					state: "succeeded",
					progress: 100,
					message: "",
					steps: [],
					target: "tracker",
					createdAt: 1,
					updatedAt: 2,
					result: null,
				});
				return { unsubscribe: () => {} };
			},
		);
		let at = () => "";
		render(
			<QueryClientProvider
				client={
					new QueryClient({ defaultOptions: { queries: { retry: false } } })
				}
			>
				<AppHostContext.Provider value={DOCKER_WINDOW}>
					<ToastProvider>
						<ConfirmProvider>
							<AskingRouter
								at="/docker/tracker"
								page={<SettingsTab stack={GIT} />}
								onRouter={(href) => {
									at = href;
								}}
							/>
						</ConfirmProvider>
					</ToastProvider>
				</AppHostContext.Provider>
			</QueryClientProvider>,
		);
		await user.type(await screen.findByLabelText(/Description/), " changed");
		await user.click(screen.getByRole("button", { name: "Delete stack…" }));
		await user.type(screen.getByLabelText(/Type/), "tracker");
		await user.click(screen.getByRole("button", { name: "Delete stack" }));
		await waitFor(() => expect(at()).toBe("/docker"));
		expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
	});

	it("has no accessibility violations", async () => {
		renderTab();
		await screen.findByRole("button", { name: "Save" });
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("has no accessibility violations on a phone", async () => {
		mockViewport(false);
		renderTab();
		await screen.findByRole("button", { name: "Save" });
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});
