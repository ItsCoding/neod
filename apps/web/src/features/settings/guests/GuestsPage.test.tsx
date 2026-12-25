import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { guest, invited, KIM_ID } from "./fixtures";
import { GuestsPage } from "./GuestsPage";
import { renderAt } from "./test-utils";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	apps: vi.fn(),
	undo: vi.fn(),
	signIn: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		appLogin: {
			owner: {
				get: {
					query: async () => ({
						shortName: "user",
						email: "user@example.com",
						displayName: "Example User",
					}),
				},
			},
		},
		network: { gateway: { route: { list: { query: mocks.signIn } } } },
		guests: {
			list: { query: mocks.list },
			apps: { query: mocks.apps },
			undo: { mutate: mocks.undo },
		},
	},
}));

const removed = () =>
	guest({
		id: "c".repeat(32),
		shortName: "sam2",
		email: "old@example.com",
		displayName: "Old Guest",
		state: "removed",
		apps: [],
		passkeys: [],
		sessions: [],
	});

beforeEach(() => {
	mocks.features.mockReset().mockResolvedValue(["app-login", "gateway"]);
	mocks.list.mockReset().mockResolvedValue([guest(), invited()]);
	mocks.apps.mockReset().mockResolvedValue([]);
	mocks.undo.mockReset().mockResolvedValue({ ok: true });
	mocks.signIn.mockReset().mockResolvedValue({ keysUrl: null, addresses: [] });
});

const show = () => renderAt("/settings/guests", () => <GuestsPage />);

describe("GuestsPage", () => {
	it("says there are no guests yet, with the button", async () => {
		mocks.list.mockResolvedValue([]);
		show();
		expect(await screen.findByText("No guests yet")).toBeTruthy();
		expect(screen.getAllByRole("button", { name: "Add guest" })).toHaveLength(
			1,
		);
	});

	it("lists name, short name, state, apps and last sign-in", async () => {
		show();
		const robin = await screen.findByRole("link", { name: /Robin Example/ });
		expect(robin.getAttribute("href")).toBe(
			`/settings/guests/${"a".repeat(32)}`,
		);
		for (const text of ["robin@example.com", "robin", "Active", "2"])
			expect(within(robin).getByText(text)).toBeTruthy();
		expect(within(robin).getByText(/^Today, /)).toBeTruthy();
		expect(
			within(robin).getByText("robin · 2 apps · last sign-in today"),
		).toBeTruthy();
		const kim = screen.getByRole("link", { name: /Kim Example/ });
		expect(kim.getAttribute("href")).toBe(`/settings/guests/${KIM_ID}`);
		expect(within(kim).getByText("Invited")).toBeTruthy();
		expect(within(kim).getByText("Never")).toBeTruthy();
		expect(within(kim).getByText("kim · 1 app · never signed in")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add guest" })).toBeTruthy();
		expect(
			screen.getByText(/A guest never gets into neod itself/),
		).toBeTruthy();
	});

	it("folds removed guests away and can undo a removal", async () => {
		mocks.list.mockResolvedValue([guest(), removed()]);
		const { user } = show();
		const fold = await screen.findByText("Removed (1)");
		expect(fold.closest("details")?.open).toBe(false);
		expect(screen.queryByRole("link", { name: /Old Guest/ })).toBeNull();
		await user.click(fold);
		expect(screen.getByText("old@example.com · removed")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(mocks.undo).toHaveBeenCalledWith({ id: "c".repeat(32) }),
		);
		expect(
			await screen.findByText("Old Guest is back, switched off"),
		).toBeTruthy();
		// nothing about public addresses: that is not built yet
		expect(screen.queryByText(/public address/)).toBeNull();
	});

	it("says why guests could not be read, with a way on", async () => {
		mocks.list.mockRejectedValue(new Error("The database is busy"));
		show();
		expect(await screen.findByText("The database is busy")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
	});

	it("without app-login there is no page and no query", async () => {
		mocks.features.mockResolvedValue(["gateway"]);
		const { history } = show();
		await waitFor(() => expect(history.location.pathname).toBe("/settings"));
		expect(mocks.list).not.toHaveBeenCalled();
		expect(mocks.signIn).not.toHaveBeenCalled();
	});

	it("passes axe", async () => {
		const { container } = show();
		await screen.findByRole("link", { name: /Robin Example/ });
		expect((await axe(container)).violations).toEqual([]);
	});
});
