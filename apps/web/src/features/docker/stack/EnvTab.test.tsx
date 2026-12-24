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
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { ENV_SUMMARY, JELLYFIN_DETAIL } from "../test-fixtures";
import { EnvTab } from "./EnvTab";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	set: vi.fn(),
	del: vi.fn(),
	importEnv: vi.fn(),
	exportEnv: vi.fn(),
	reveal: vi.fn(),
	confirm: vi.fn(),
	composeGet: vi.fn(),
	validate: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		totp: { status: { query: vi.fn().mockResolvedValue({ enabled: false }) } },
		auth: { confirm: { mutate: mocks.confirm } },
		stacks: {
			env: {
				list: { query: mocks.list },
				set: { mutate: mocks.set },
				delete: { mutate: mocks.del },
				import: { mutate: mocks.importEnv },
				export: { mutate: mocks.exportEnv },
				reveal: { mutate: mocks.reveal },
			},
			compose: {
				get: { query: mocks.composeGet },
				validate: { mutate: mocks.validate },
			},
		},
	},
}));

function renderTab() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<ConfirmProvider>
					<main>
						<EnvTab stack={JELLYFIN_DETAIL} />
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
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mocks.list.mockReset().mockResolvedValue(ENV_SUMMARY);
	mocks.set.mockReset().mockResolvedValue(ENV_SUMMARY);
	mocks.del.mockReset().mockResolvedValue(ENV_SUMMARY);
	mocks.importEnv
		.mockReset()
		.mockResolvedValue({ added: 2, updated: 0, skipped: [] });
	mocks.exportEnv
		.mockReset()
		.mockResolvedValue({ text: "TZ=Europe/Berlin\nDB_PASSWORD=********\n" });
	mocks.reveal.mockReset().mockResolvedValue({ value: "hunter2" });
	mocks.confirm.mockReset().mockResolvedValue({ csrfToken: "t" });
	mocks.composeGet.mockReset().mockResolvedValue({
		text: "services: {}\n",
		sha256: "a".repeat(64),
		deployedSha256: null,
		deployedText: null,
		readOnly: false,
	});
	mocks.validate.mockReset().mockResolvedValue({
		ok: true,
		issues: [],
		services: [],
		variables: [],
		risks: [],
	});
	mockViewport(true);
});

describe("EnvTab", () => {
	it("masks secrets, shows plain values and flags the unused variable", async () => {
		renderTab();
		const table = await screen.findByRole("table");
		expect(within(table).getByText("Europe/Berlin")).toBeTruthy();
		expect(within(table).getByText("••••••••••••")).toBeTruthy();
		expect(within(table).getByText("Unused")).toBeTruthy();
		expect(screen.getByText(/1 unused/)).toBeTruthy();
	});

	it("Reveal opens the confirm dialog on FORBIDDEN, then shows the value", async () => {
		mocks.reveal
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue({ value: "hunter2" });
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("table");
		await user.click(
			screen.getByRole("button", { name: "Reveal DB_PASSWORD" }),
		);
		expect(
			await screen.findByRole("heading", { name: "Confirm it's you" }),
		).toBeTruthy();
		await user.type(screen.getByLabelText(/Password/), "pw");
		await user.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign/ }),
		);
		expect(await screen.findByText("hunter2")).toBeTruthy();
		expect(mocks.reveal).toHaveBeenCalledTimes(2);
	});

	it("import sends the text and the mark-secrets choice", async () => {
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "Import / export" }));
		await user.click(await screen.findByRole("menuitem", { name: /Import/ }));
		await user.type(
			screen.getByLabelText("Contents"),
			"SMTP_PASSWORD=x{enter}TZ=UTC",
		);
		expect(
			screen.getByText(/1 will be stored as a secret|1 secret/i),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Import" }));
		await waitFor(() => expect(mocks.importEnv).toHaveBeenCalledTimes(1));
		expect(mocks.importEnv).toHaveBeenCalledWith({
			name: "jellyfin",
			id: JELLYFIN_DETAIL.id,
			text: "SMTP_PASSWORD=x\nTZ=UTC",
			secretsByName: true,
		});
	});

	it("export masks secrets, and including them asks again through a confirmation", async () => {
		mocks.exportEnv.mockImplementation(
			async (input: { includeSecrets: boolean }) => {
				if (input.includeSecrets && mocks.exportEnv.mock.calls.length === 2)
					throw confirmRequiredError();
				return {
					text: input.includeSecrets
						? "DB_PASSWORD=hunter2\n"
						: "DB_PASSWORD=********\n",
				};
			},
		);
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "Import / export" }));
		await user.click(await screen.findByRole("menuitem", { name: /Export/ }));
		await waitFor(() =>
			expect(document.querySelector("pre")?.textContent).toContain(
				"DB_PASSWORD=********",
			),
		);
		await user.click(
			screen.getByRole("checkbox", { name: /Include secret values/ }),
		);
		expect(
			await screen.findByRole("heading", { name: "Confirm it's you" }),
		).toBeTruthy();
	});

	it("adds a variable as a secret and sends it", async () => {
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "Add variable" }));
		await user.type(screen.getByLabelText("Name"), "API_TOKEN");
		// The name looks like a secret, so the switch starts on.
		await user.type(screen.getByLabelText("Value"), "abc");
		await user.click(
			screen.getByRole("button", { name: "Add variable", hidden: false }),
		);
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		expect(mocks.set).toHaveBeenCalledWith({
			name: "jellyfin",
			id: JELLYFIN_DETAIL.id,
			key: "API_TOKEN",
			kind: "secret",
			value: "abc",
		});
	});

	it("refuses a duplicate name", async () => {
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "Add variable" }));
		await user.type(screen.getByLabelText("Name"), "TZ");
		expect(await screen.findByText("TZ already exists.")).toBeTruthy();
	});

	it("Remove unused deletes only the unused names", async () => {
		const user = userEvent.setup();
		renderTab();
		await screen.findByRole("table");
		await user.click(screen.getByRole("button", { name: "Remove unused" }));
		await user.click(await screen.findByRole("button", { name: "Remove" }));
		await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(1));
		expect(mocks.del).toHaveBeenCalledWith({
			name: "jellyfin",
			id: JELLYFIN_DETAIL.id,
			key: "OLD_FLAG",
		});
	});

	it("offers the missing names and the redeploy bar when changes are pending", async () => {
		mocks.list.mockResolvedValue({
			...ENV_SUMMARY,
			missing: ["API_URL"],
			dirty: true,
		});
		renderTab();
		expect(await screen.findByText("Applies on redeploy")).toBeTruthy();
		expect(screen.getByRole("button", { name: "API_URL" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Redeploy now" })).toBeTruthy();
	});

	it("a phone shows a list, not a table", async () => {
		mockViewport(false);
		renderTab();
		expect((await screen.findAllByText("DB_PASSWORD")).length).toBeGreaterThan(
			0,
		);
		expect(screen.queryByRole("table")).toBeNull();
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});

	it("has no accessibility violations on desktop", async () => {
		renderTab();
		await screen.findByRole("table");
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});
