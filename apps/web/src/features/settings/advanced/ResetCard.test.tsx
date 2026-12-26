import type { ResetPreview } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { AccessProvider } from "@/features/access/useAccess";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { ResetCard } from "./ResetCard";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	features: { list: { query: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	passkeys: { list: { query: vi.fn() } },
	access: { mine: { query: vi.fn() } },
	settings: {
		reset: { preview: { query: vi.fn() }, run: { mutate: vi.fn() } },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

type Area = ResetPreview["areas"][number];
const area = (id: Area["id"], over: Partial<Area> = {}): Area => ({
	id,
	label: id,
	goesTo: `${id} as shipped`,
	ticked: true,
	lines: [],
	refusal: null,
	...over,
});

const PREVIEW: ResetPreview = {
	areas: [
		area("appearance", {
			label: "Appearance",
			lines: [{ text: "Accent colour: teal → neo", wider: false }],
		}),
		area("price", {
			label: "Electricity price",
			lines: [{ text: "Electricity price: 0.30 → none", wider: false }],
		}),
		area("terminal", { label: "Terminal and VS Code" }),
		area("access", {
			label: "Access by network",
			ticked: false,
			lines: [{ text: "Notes from Internet: Hidden → Full", wider: true }],
		}),
	],
};

function renderCard() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(["features"], ["settings"]);
	const view = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<AccessProvider>
					<ConfirmProvider>
						<ResetCard />
					</ConfirmProvider>
				</AccessProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return Object.assign(client, { container: view.container });
}

/** The tick of an area: its accessible name is the label and then what the area goes back to. */
const named = (label: string) => new RegExp(`^${label}`);
const box = (label: string) =>
	screen.getByRole("checkbox", { name: named(label) }) as HTMLInputElement;
const listed = (label: string) =>
	screen.findByRole("checkbox", { name: named(label) });
const button = () => screen.getByRole("button", { name: "Reset settings" });
const off = () => button().getAttribute("aria-disabled") === "true";

beforeEach(() => {
	mockViewport(true);
	api.features.list.query.mockReset().mockResolvedValue(["settings"]);
	api.access.mine.query
		.mockReset()
		.mockResolvedValue({ network: "lan", levels: { settings: "full" } });
	api.totp.status.query
		.mockReset()
		.mockResolvedValue({ enabled: false, recoveryCodesRemaining: 0 });
	api.passkeys.list.query.mockReset().mockResolvedValue([]);
	api.auth.confirm.mutate.mockReset().mockResolvedValue({ csrfToken: "fresh" });
	api.settings.reset.preview.query.mockReset().mockResolvedValue(PREVIEW);
	api.settings.reset.run.mutate
		.mockReset()
		.mockResolvedValue({ changed: ["Accent colour: teal → neo"] });
});

describe("Settings > Advanced: Reset settings", () => {
	it("lists the areas with what each goes back to, Access by network not ticked", async () => {
		renderCard();
		await listed("Appearance");
		expect(box("Appearance").checked).toBe(true);
		expect(box("Access by network").checked).toBe(false);
		expect(screen.getByText("Back to: appearance as shipped")).toBeTruthy();
		// nothing to change there: the tick cannot be set, and it says why
		expect(box("Terminal and VS Code").disabled).toBe(true);
		expect(screen.getByText("Already at its defaults.")).toBeTruthy();
	});

	it("shows old → new for the ticked areas only, before anything is sent", async () => {
		const user = userEvent.setup();
		renderCard();
		expect(await screen.findByText("Accent colour: teal → neo")).toBeTruthy();
		expect(screen.queryByText("Notes from Internet: Hidden → Full")).toBeNull();
		await user.click(box("Appearance"));
		expect(screen.queryByText("Accent colour: teal → neo")).toBeNull();
		expect(api.settings.reset.run.mutate).not.toHaveBeenCalled();
	});

	it("says so before the click when a network would get more", async () => {
		const user = userEvent.setup();
		renderCard();
		await listed("Access by network");
		expect(screen.queryByText("This lets in more than before")).toBeNull();
		await user.click(box("Access by network"));
		expect(screen.getByText("This lets in more than before")).toBeTruthy();
		const line = screen
			.getByText("Notes from Internet: Hidden → Full")
			.closest("li") as HTMLElement;
		expect(within(line).getByText("lets in more")).toBeTruthy();
	});

	it("says what stays", async () => {
		renderCard();
		const note = await screen.findByText(/^What stays:/);
		for (const word of [
			"your data",
			"accounts",
			"passwords",
			"passkeys",
			"keys",
			"backups",
			"schedules",
			"shares",
			"names",
			"Cloudflare",
		])
			expect(note.textContent).toContain(word);
	});

	it("sends the ticked areas with the lines it showed, after the password, and then what changed", async () => {
		const user = userEvent.setup();
		api.settings.reset.run.mutate.mockRejectedValueOnce(confirmRequiredError());
		renderCard();
		await listed("Appearance");
		await user.click(box("Electricity price"));
		await user.click(button());
		const dialog = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		expect(within(dialog).getByText("Accent colour: teal → neo")).toBeTruthy();
		await user.type(within(dialog).getByLabelText("Password"), "pw");
		await user.click(within(dialog).getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.settings.reset.run.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.settings.reset.run.mutate).toHaveBeenLastCalledWith({
			areas: ["appearance"],
			shown: ["Accent colour: teal → neo"],
		});
		const done = await screen.findByRole("status");
		expect(done.textContent).toContain("Settings reset");
		expect(done.textContent).toContain("Accent colour: teal → neo");
		// the list is read again
		expect(api.settings.reset.preview.query.mock.calls.length).toBeGreaterThan(
			1,
		);
	});

	it("keeps the mark of a wider change in the password dialog, those first", async () => {
		const user = userEvent.setup();
		api.settings.reset.run.mutate.mockRejectedValueOnce(confirmRequiredError());
		renderCard();
		await listed("Appearance");
		await user.click(box("Access by network"));
		await user.click(button());
		const dialog = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		const list = within(dialog).getByRole("list", {
			name: "Changes to confirm",
		});
		expect(
			within(list)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual([
			"Lets in more: Notes from Internet: Hidden → Full",
			"Accent colour: teal → neo",
			"Electricity price: 0.30 → none",
		]);
		await user.type(within(dialog).getByLabelText("Password"), "pw");
		await user.click(within(dialog).getByRole("button", { name: "Confirm" }));
		// what goes to the server is the lines as they are, in the list's order
		await waitFor(() =>
			expect(api.settings.reset.run.mutate).toHaveBeenLastCalledWith({
				areas: ["appearance", "price", "access"],
				shown: [
					"Accent colour: teal → neo",
					"Electricity price: 0.30 → none",
					"Notes from Internet: Hidden → Full",
				],
			}),
		);
	});

	it("sends back what an area's lines only count", async () => {
		const user = userEvent.setup();
		api.settings.reset.preview.query.mockResolvedValue({
			areas: [
				area("dock", {
					label: "Pinned apps",
					lines: [
						{ text: "Apps in the Dock: 1 pinned → Docker", wider: false },
					],
					seen: "abc123",
				}),
			],
		});
		renderCard();
		await listed("Pinned apps");
		await user.click(button());
		await waitFor(() =>
			expect(api.settings.reset.run.mutate).toHaveBeenCalledWith({
				areas: ["dock"],
				shown: ["Apps in the Dock: 1 pinned → Docker"],
				seen: ["abc123"],
			}),
		);
	});

	it("reads the list again when the server refuses, and shows its sentence", async () => {
		const user = userEvent.setup();
		api.settings.reset.run.mutate.mockRejectedValueOnce(
			trpcError(
				"Settings changed meanwhile. Look at the list again, then reset.",
				"CONFLICT",
			),
		);
		renderCard();
		await listed("Appearance");
		await user.click(button());
		expect(
			await screen.findByText(
				"Settings changed meanwhile. Look at the list again, then reset.",
			),
		).toBeTruthy();
		expect(screen.getByText("Nothing was reset")).toBeTruthy();
		await waitFor(() =>
			expect(
				api.settings.reset.preview.query.mock.calls.length,
			).toBeGreaterThan(1),
		);
	});

	it.each([
		["the answer does not arrive", new TRPCClientError("Failed to fetch")],
		["the server fails inside", trpcError("Internal error", "INTERNAL")],
		["the server says nothing of its own", new Error("Bad gateway")],
	])(
		"does not say what happened where %s, and offers to look",
		async (_, e) => {
			const user = userEvent.setup();
			api.settings.reset.run.mutate.mockRejectedValueOnce(e);
			renderCard();
			await listed("Appearance");
			await user.click(button());
			expect(
				await screen.findByText("It is not known whether the reset was made"),
			).toBeTruthy();
			expect(screen.queryByText("Nothing was reset")).toBeNull();
			// the list is the old one: nothing is sent from it again
			expect(off()).toBe(true);
			await user.click(button());
			expect(api.settings.reset.run.mutate).toHaveBeenCalledTimes(1);
			// still offline: the question stays
			api.settings.reset.preview.query.mockRejectedValueOnce(new Error("no"));
			await user.click(screen.getByRole("button", { name: "Look again" }));
			expect(
				screen.getByText("It is not known whether the reset was made"),
			).toBeTruthy();
			expect(off()).toBe(true);
			await user.click(screen.getByRole("button", { name: "Look again" }));
			await waitFor(() =>
				expect(
					screen.queryByText("It is not known whether the reset was made"),
				).toBeNull(),
			);
			expect(off()).toBe(false);
		},
	);

	it("cannot tick an area the server refuses, and says why", async () => {
		api.settings.reset.preview.query.mockResolvedValue({
			areas: [
				area("access", {
					label: "Access by network",
					ticked: false,
					lines: [{ text: "Notes from Internet: Full → Hidden", wider: false }],
					refusal: "This would stop you from changing the policy from here.",
				}),
			],
		});
		renderCard();
		await listed("Access by network");
		expect(box("Access by network").disabled).toBe(true);
		expect(
			screen.getByText(
				"This would stop you from changing the policy from here.",
			),
		).toBeTruthy();
		expect(off()).toBe(true);
	});

	it("says why an area cannot be read from here, not that it is at its defaults", async () => {
		api.settings.reset.preview.query.mockResolvedValue({
			areas: [
				area("network-checks", {
					label: "Network checks",
					refusal: "Needs full access to Network on this network.",
				}),
			],
		});
		renderCard();
		await listed("Network checks");
		expect(box("Network checks").disabled).toBe(true);
		expect(
			screen.getByText("Needs full access to Network on this network."),
		).toBeTruthy();
		expect(screen.queryByText("Already at its defaults.")).toBeNull();
	});

	it("has nothing to do where everything is at its defaults", async () => {
		api.settings.reset.preview.query.mockResolvedValue({
			areas: [area("appearance", { label: "Appearance" })],
		});
		renderCard();
		await listed("Appearance");
		expect(off()).toBe(true);
	});

	it("needs full access to Settings", async () => {
		api.access.mine.query.mockResolvedValue({
			network: "tailscale",
			levels: { settings: "view" },
		});
		renderCard();
		await listed("Appearance");
		expect(off()).toBe(true);
		expect(screen.getByText("Needs full access to Settings.")).toBeTruthy();
	});

	it("is accessible", async () => {
		const { container } = renderCard();
		await listed("Appearance");
		expect((await axe(container)).violations).toEqual([]);
	});

	/** What another device saved in the meantime. */
	const elsewhere: ResetPreview = {
		areas: PREVIEW.areas.map((a) =>
			a.id === "appearance"
				? {
						...a,
						lines: [{ text: "Accent colour: pink → neo", wider: false }],
					}
				: a,
		),
	};

	it("says that the list changed meanwhile under a tick, and loads the new values", async () => {
		const user = userEvent.setup();
		const client = renderCard();
		await user.click(await listed("Access by network"));
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		api.settings.reset.preview.query.mockResolvedValue(elsewhere);
		await client.invalidateQueries();
		expect(await screen.findByText("Changed meanwhile")).toBeTruthy();
		expect(box("Access by network").checked).toBe(true);
		await user.click(
			screen.getByRole("button", { name: "Load the new values" }),
		);
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect(box("Access by network").checked).toBe(false);
		expect(screen.getByText("Accent colour: pink → neo")).toBeTruthy();
	});

	it("follows without a word where nothing was ticked", async () => {
		const client = renderCard();
		await listed("Appearance");
		api.settings.reset.preview.query.mockResolvedValue(elsewhere);
		await client.invalidateQueries();
		expect(await screen.findByText("Accent colour: pink → neo")).toBeTruthy();
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
	});
});
