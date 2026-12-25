import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	address as signInAddress,
	list as signInList,
} from "@/features/app-access/fixtures";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { APPS, guest, SPOTIFY } from "./fixtures";
import { GuestsPage } from "./GuestsPage";
import { renderAt } from "./test-utils";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	apps: vi.fn(),
	add: vi.fn(),
	signIn: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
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
		totp: { status: { query: mocks.totp } },
		auth: { confirm: { mutate: mocks.confirm } },
		network: { gateway: { route: { list: { query: mocks.signIn } } } },
		guests: {
			list: { query: mocks.list },
			apps: { query: mocks.apps },
			add: { mutate: mocks.add },
		},
	},
}));

const URL_ONCE = "https://login.lab.example.com/invite#7KQ4M2XD9fTaLw3P";

beforeEach(() => {
	mocks.features.mockReset().mockResolvedValue(["app-login", "gateway"]);
	mocks.list.mockReset().mockResolvedValue([guest()]);
	mocks.apps.mockReset().mockResolvedValue(APPS);
	mocks.signIn
		.mockReset()
		.mockResolvedValue(signInList(signInAddress({ id: SPOTIFY })));
	mocks.confirm.mockReset().mockResolvedValue({ csrfToken: "c" });
	mocks.totp.mockReset().mockResolvedValue({ enabled: false });
	mocks.add.mockReset().mockImplementation(async () => {
		if (mocks.confirm.mock.calls.length === 0) throw confirmRequiredError();
		return { id: "d".repeat(32), url: URL_ONCE, expiresAt: Date.now() };
	});
});

async function openDialog() {
	const view = renderAt("/settings/guests", () => <GuestsPage />);
	await view.user.click(
		await screen.findByRole("button", { name: "Add guest" }),
	);
	const dialog = await screen.findByRole("dialog", { name: "Add guest" });
	await within(dialog).findByRole("checkbox", { name: /^spotify/ });
	return { ...view, dialog };
}

const field = (dialog: HTMLElement, label: string) =>
	within(dialog).getByLabelText(label) as HTMLInputElement;
const add = (dialog: HTMLElement) =>
	within(dialog).getByRole("button", { name: "Add and make link" });

describe("AddGuestDialog", () => {
	it("ticks nothing, offers no VS Code and says which address asks for no sign-in", async () => {
		const { dialog } = await openDialog();
		const boxes = within(dialog).getAllByRole("checkbox") as HTMLInputElement[];
		expect(boxes.map((b) => b.checked)).toEqual([false, false]);
		expect(
			within(dialog).queryByRole("checkbox", { name: /VS Code/i }),
		).toBeNull();
		expect(within(dialog).getByText("spotify.lab.example.com")).toBeTruthy();
		expect(within(dialog).getByText("no “Sign in with neod” yet")).toBeTruthy();
		expect(within(dialog).getByText(/Nothing is ticked/)).toBeTruthy();
	});

	it("says there is no app only once the list is read: not while it loads, not when it fails", async () => {
		const none = "No app has an address of its own yet.";
		mocks.apps.mockReturnValue(new Promise(() => {}));
		const view = renderAt("/settings/guests", () => <GuestsPage />);
		await view.user.click(
			await screen.findByRole("button", { name: "Add guest" }),
		);
		expect(await screen.findByText("Loading the apps…")).toBeTruthy();
		expect(screen.queryByText(none)).toBeNull();
		view.unmount();

		mocks.apps.mockRejectedValue(trpcError("No answer", "X"));
		const again = renderAt("/settings/guests", () => <GuestsPage />);
		await again.user.click(
			await screen.findByRole("button", { name: "Add guest" }),
		);
		expect(await screen.findByText("The apps could not be read.")).toBeTruthy();
		expect(screen.queryByText(none)).toBeNull();
	});

	it("says to a screen reader that the link is copied", async () => {
		const { dialog, user } = await openDialog();
		await user.type(field(dialog, "Name"), "Robin Example");
		await user.type(field(dialog, "E-mail"), "robin@example.com");
		await user.click(add(dialog));
		const confirm = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		await user.type(within(confirm).getByLabelText("Password"), "pw");
		await user.click(within(confirm).getByRole("button", { name: "Confirm" }));
		const link = await screen.findByRole("dialog", { name: "Link for Robin" });
		await user.click(
			within(link).getByRole("button", { name: "Copy the link" }),
		);
		await waitFor(() =>
			expect(
				within(link)
					.getAllByRole("status")
					.map((e) => e.textContent),
			).toContain("Copied"),
		);
	});

	it("suggests the short name from the name until it is typed", async () => {
		const { dialog, user } = await openDialog();
		await user.type(field(dialog, "Name"), "Kim Example");
		expect(field(dialog, "Short name").value).toBe("kim");
		await user.clear(field(dialog, "Short name"));
		await user.type(field(dialog, "Short name"), "kimmy");
		await user.type(field(dialog, "Name"), " Junior");
		expect(field(dialog, "Short name").value).toBe("kimmy");
	});

	it("says what is missing and sends nothing", async () => {
		const { dialog, user } = await openDialog();
		await user.click(add(dialog));
		expect(within(dialog).getByText("Enter a name.")).toBeTruthy();
		expect(within(dialog).getByText("Enter an e-mail address.")).toBeTruthy();
		expect(mocks.add).not.toHaveBeenCalled();
	});

	it("shows a taken e-mail or short name under its field, in the server's words", async () => {
		mocks.add
			.mockReset()
			.mockRejectedValueOnce(trpcError("This e-mail is taken.", "CONFLICT"));
		mocks.add.mockRejectedValueOnce(
			trpcError("This short name is taken.", "CONFLICT"),
		);
		const { dialog, user } = await openDialog();
		await user.type(field(dialog, "Name"), "Kim Example");
		await user.type(field(dialog, "E-mail"), "kim@example.com");
		await user.click(add(dialog));
		expect(
			await within(dialog).findByText("This e-mail is taken."),
		).toBeTruthy();
		await user.click(add(dialog));
		expect(
			await within(dialog).findByText("This short name is taken."),
		).toBeTruthy();
	});

	it("asks for the password, then shows the link once and keeps it nowhere", async () => {
		const { dialog, user, client } = await openDialog();
		await user.type(field(dialog, "Name"), "Kim Example");
		await user.type(field(dialog, "E-mail"), "kim@example.com");
		await user.click(
			within(dialog).getByRole("checkbox", { name: /^spotify/ }),
		);
		await user.click(add(dialog));
		const confirm = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		expect(
			within(confirm)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual([
			"A new guest, Kim Example, gets a link to set up a passkey.",
			"Kim Example can open spotify.",
		]);
		await user.type(within(confirm).getByLabelText("Password"), "pw");
		await user.click(within(confirm).getByRole("button", { name: "Confirm" }));
		const link = await screen.findByRole("dialog", { name: "Link for Kim" });
		expect(within(link).getByText(URL_ONCE)).toBeTruthy();
		expect(mocks.add).toHaveBeenLastCalledWith({
			name: "Kim Example",
			email: "kim@example.com",
			shortName: "kim",
			apps: [SPOTIFY],
		});

		// nowhere but in this dialog: no query, no mutation, no address, and gone once it is closed
		const kept = JSON.stringify([
			client
				.getQueryCache()
				.getAll()
				.map((q) => q.state.data),
			client
				.getMutationCache()
				.getAll()
				.map((m) => m.state.data),
		]);
		expect(kept).not.toContain("invite#");
		expect(window.location.href).not.toContain("invite#");
		await user.click(within(link).getByRole("button", { name: "Done" }));
		await waitFor(() => expect(screen.queryByText(URL_ONCE)).toBeNull());
		await user.click(screen.getByRole("button", { name: "Add guest" }));
		await screen.findByRole("dialog", { name: "Add guest" });
		expect(screen.queryByText(URL_ONCE)).toBeNull();
	});

	it("cancelling the password adds nobody and keeps what was typed", async () => {
		const { dialog, user } = await openDialog();
		await user.type(field(dialog, "Name"), "Kim Example");
		await user.type(field(dialog, "E-mail"), "kim@example.com");
		await user.click(add(dialog));
		const confirm = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(confirm.isConnected).toBe(false));
		expect(mocks.add).toHaveBeenCalledTimes(1);
		expect(field(dialog, "Name").value).toBe("Kim Example");
	});
});
