import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { formatShortDateTime } from "@/lib/format";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { guest } from "./fixtures";
import { GuestsPage } from "./GuestsPage";
import { renderAt } from "./test-utils";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	list: vi.fn(),
	guests: vi.fn(),
	apps: vi.fn(),
	owner: vi.fn(),
	setOwner: vi.fn(),
	rotate: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
	status: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		guests: {
			list: { query: mocks.guests },
			apps: { query: mocks.apps },
		},
		appLogin: {
			owner: {
				get: { query: mocks.owner },
				set: { mutate: mocks.setOwner },
			},
			key: { rotate: { mutate: mocks.rotate } },
		},
		network: { gateway: { route: { list: { query: mocks.list } } } },
		auth: {
			confirm: { mutate: mocks.confirm },
			totpStatus: { query: mocks.totp },
			status: { query: mocks.status },
		},
	},
}));

const OWNER = {
	shortName: "user",
	email: "user@example.com" as string | null,
	displayName: "Example User",
};
let stored = OWNER;

/** A server that asks for the password once before a change. */
const asksPassword = () => {
	if (mocks.confirm.mock.calls.length === 0) throw confirmRequiredError();
};

beforeEach(() => {
	stored = OWNER;
	mocks.features.mockReset().mockResolvedValue(["app-login", "gateway"]);
	mocks.list.mockReset().mockResolvedValue({ keysUrl: null, addresses: [] });
	mocks.guests.mockReset().mockResolvedValue([guest()]);
	mocks.apps.mockReset().mockResolvedValue([]);
	mocks.owner.mockReset().mockImplementation(async () => stored);
	mocks.setOwner.mockReset().mockImplementation(async (body) => {
		asksPassword();
		stored = body;
		return body;
	});
	mocks.rotate.mockReset().mockImplementation(async (body) => {
		asksPassword();
		const signsFrom = new Date(2026, 11, 24, 16, 30).getTime();
		return body.immediately
			? { signsFrom }
			: { signsFrom, oldLeaves: signsFrom + 6 * 60_000 };
	});
	mocks.confirm.mockReset().mockResolvedValue({ csrfToken: "c" });
	mocks.totp.mockReset().mockResolvedValue({ enabled: false });
	mocks.status.mockReset().mockResolvedValue({ network: "lan" });
});

const open = () => renderAt("/settings/guests", () => <GuestsPage />);
const field = (name: string) =>
	screen.findByRole("textbox", { name }) as Promise<HTMLInputElement>;
const save = () =>
	screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

async function confirmWithPassword(user: ReturnType<typeof open>["user"]) {
	await user.type(await screen.findByLabelText("Password"), "pw");
	await user.click(screen.getByRole("button", { name: "Confirm" }));
}

describe("your details for apps", () => {
	it("without an e-mail the page says set it first and Add is off", async () => {
		stored = { ...OWNER, email: null };
		open();
		expect(await screen.findByText(/Set your e-mail first\./)).toBeTruthy();
		const add = await screen.findByRole("button", { name: "Add guest" });
		expect((add as HTMLButtonElement).disabled).toBe(true);
	});

	it("saving asks for the password", async () => {
		const { user } = open();
		const name = await field("Name");
		expect(name.value).toBe("Example User");
		expect(save().disabled).toBe(true);
		await user.clear(name);
		await user.type(name, "A User");
		await user.click(save());
		await confirmWithPassword(user);
		await waitFor(() =>
			expect(mocks.setOwner).toHaveBeenLastCalledWith({
				...OWNER,
				displayName: "A User",
			}),
		);
		await waitFor(() => expect(save().disabled).toBe(true));
	});

	it("a short name a guest has shows the error under the field", async () => {
		mocks.setOwner.mockRejectedValue(
			trpcError("A guest already has that short name.", "CONFLICT"),
		);
		const { user } = open();
		const short = await field("Short name");
		await user.clear(short);
		await user.type(short, "robin");
		await user.click(save());
		expect(
			await screen.findByText("A guest already has that short name."),
		).toBeTruthy();
		expect(short.getAttribute("aria-invalid")).toBe("true");
	});

	it("sends no e-mail as null, and refuses a wrong one before anything is sent", async () => {
		const { user } = open();
		const email = await field("E-mail");
		await user.clear(email);
		await user.type(email, "nobody");
		await user.click(save());
		expect(screen.getByText("Enter an e-mail address.")).toBeTruthy();
		expect(mocks.setOwner).not.toHaveBeenCalled();
		await user.clear(email);
		await user.click(save());
		await confirmWithPassword(user);
		await waitFor(() =>
			expect(mocks.setOwner).toHaveBeenLastCalledWith({
				...OWNER,
				email: null,
			}),
		);
	});
});

describe("the pass key", () => {
	const ask = async (user: ReturnType<typeof open>["user"]) => {
		await user.click(await screen.findByRole("button", { name: "Change key" }));
		return screen.findByRole("dialog", { name: "Change key" });
	};

	it("changing the key asks, and says from when it signs", async () => {
		const { user } = open();
		const dialog = await ask(user);
		expect(mocks.rotate).not.toHaveBeenCalled();
		expect(
			within(dialog).getByText(
				"Change the pass key? An app that fetches the list gets the new key by itself; it starts to sign in an hour. A list you copied to an app by hand has to be copied twice: within that hour, and once more after the old key has left. Until an app has the new list it still accepts the old key.",
			),
		).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Change key" }),
		);
		await confirmWithPassword(user);
		const signsFrom = new Date(2026, 11, 24, 16, 30).getTime();
		expect(
			await screen.findByText(
				`New key made. It signs from ${formatShortDateTime(signsFrom)}. A copied list has to be copied twice: now, and once more after ${formatShortDateTime(signsFrom + 6 * 60_000)}.`,
			),
		).toBeTruthy();
		expect(mocks.rotate).toHaveBeenLastCalledWith({ immediately: false });
	});

	it("change at once is off until ticked", async () => {
		const { user } = open();
		const dialog = await ask(user);
		const tick = within(dialog).getByRole("checkbox", {
			name: /Change at once/,
		}) as HTMLInputElement;
		expect(tick.checked).toBe(false);
		// at once too: a copied list goes on holding the old key
		expect(
			within(dialog).getByText(
				"Use this if the old key may have leaked. An app with a copied list still accepts the old key until you give it the new one. An app may refuse you for a few minutes.",
			),
		).toBeTruthy();
		await user.click(tick);
		// nothing about an hour stays on the screen beside the tick
		expect(dialog.textContent).not.toContain("an hour");
		expect(
			within(dialog).getByText(
				"Change the pass key? The new key signs at once. An app that fetches the list gets it when it next fetches. If you gave an app a copy of the list, give it the new one.",
			),
		).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Change key" }),
		);
		await confirmWithPassword(user);
		expect(
			await screen.findByText(
				"New key made. It signs now. If you gave an app a copy of the list, give it the new one now.",
			),
		).toBeTruthy();
		expect(mocks.rotate).toHaveBeenLastCalledWith({ immediately: true });
	});
});
