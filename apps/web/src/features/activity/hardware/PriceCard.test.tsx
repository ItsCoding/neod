import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { PriceCard, parsePrice } from "./PriceCard";

const api = vi.hoisted(() => ({
	get: vi.fn(),
	set: vi.fn(),
	confirm: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		settings: {
			activity: {
				price: { get: { query: api.get }, set: { mutate: api.set } },
			},
		},
		auth: { confirm: { mutate: api.confirm } },
	},
}));

function renderCard() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<PriceCard />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	for (const m of Object.values(api)) m.mockReset();
	api.get.mockResolvedValue(null);
	api.confirm.mockResolvedValue({ csrfToken: "fresh" });
});

const price = () =>
	screen.findByLabelText("Price per kWh") as Promise<HTMLInputElement>;
const currency = () =>
	screen.getByLabelText("Currency label") as HTMLInputElement;
const save = () =>
	screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

describe("parsePrice", () => {
	it("takes a decimal with a point or a comma and a currency label", () => {
		expect(parsePrice("0.30", "EUR")).toEqual({
			ok: true,
			perKwh: 0.3,
			currency: "EUR",
		});
		expect(parsePrice(" 0,3 ", " € ")).toEqual({
			ok: true,
			perKwh: 0.3,
			currency: "€",
		});
		expect(parsePrice("0", "ct")).toEqual({
			ok: true,
			perKwh: 0,
			currency: "ct",
		});
		expect(parsePrice("100", "CHF").ok).toBe(true);
	});

	it("names what is wrong with each field", () => {
		expect(parsePrice("100.01", "EUR")).toMatchObject({
			ok: false,
			perKwh: "Choose between 0 and 100.",
		});
		expect(parsePrice("-1", "EUR")).toMatchObject({ ok: false });
		expect(parsePrice("abc", "EUR")).toMatchObject({
			ok: false,
			perKwh: expect.stringContaining("Type a price"),
		});
		expect(parsePrice("1.23456", "EUR").ok).toBe(false);
		expect(parsePrice("0.3", "").ok).toBe(false);
		expect(parsePrice("0.3", "ABCDEF").ok).toBe(false);
		expect(parsePrice("0.3", "E R").ok).toBe(false);
	});
});

describe("Electricity price", () => {
	it("shows the stored price and currency", async () => {
		api.get.mockResolvedValue({ perKwh: 0.31, currency: "EUR" });
		renderCard();
		expect((await price()).value).toBe("0.31");
		expect(currency().value).toBe("EUR");
		expect(screen.getByRole("button", { name: "Remove price" })).toBeTruthy();
		expect(save().disabled).toBe(true);
	});

	it("shows empty fields and the explanation when no price is set", async () => {
		renderCard();
		expect((await price()).value).toBe("");
		expect(currency().value).toBe("");
		expect(
			screen.getByText(
				/It counts the CPU package only, not the machine at the wall/,
			),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Remove price" })).toBeNull();
	});

	it("says a price outside 0 to 100 and does not save", async () => {
		const user = userEvent.setup();
		renderCard();
		await user.type(await price(), "150");
		await user.type(currency(), "EUR");
		expect(screen.getByText("Choose between 0 and 100.")).toBeTruthy();
		// Save says why it waits and a click sends nothing
		expect(save().getAttribute("aria-disabled")).toBe("true");
		await user.click(save());
		expect(api.set).not.toHaveBeenCalled();
	});

	it("saves price and currency together and shows a toast", async () => {
		const user = userEvent.setup();
		api.set.mockResolvedValue({ perKwh: 0.3, currency: "EUR" });
		renderCard();
		await user.type(await price(), "0,30");
		await user.type(currency(), "EUR");
		await user.click(save());
		await waitFor(() =>
			expect(api.set).toHaveBeenCalledWith({ perKwh: 0.3, currency: "EUR" }),
		);
		expect(await screen.findByText("Price saved")).toBeTruthy();
		expect(save().disabled).toBe(true);
	});

	it("removing the price sends null", async () => {
		const user = userEvent.setup();
		api.get.mockResolvedValue({ perKwh: 0.31, currency: "EUR" });
		api.set.mockResolvedValue(null);
		renderCard();
		await price();
		await user.click(screen.getByRole("button", { name: "Remove price" }));
		await waitFor(() => expect(api.set).toHaveBeenCalledWith(null));
		expect(await screen.findByText("Price removed")).toBeTruthy();
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Remove price" })).toBeNull(),
		);
		expect((await price()).value).toBe("");
	});

	it("the confirm dialog runs and the call is repeated when the server asks for a confirmation", async () => {
		const user = userEvent.setup();
		api.set.mockRejectedValueOnce(confirmRequiredError());
		api.set.mockResolvedValue({ perKwh: 0.3, currency: "EUR" });
		renderCard();
		await user.type(await price(), "0.3");
		await user.type(currency(), "EUR");
		await user.click(save());
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		expect(await screen.findByText("Price saved")).toBeTruthy();
		expect(api.confirm).toHaveBeenCalledWith({ password: "pw" });
		expect(api.set).toHaveBeenCalledTimes(2);
	});

	it("shows the server's refusal and keeps what was typed", async () => {
		const user = userEvent.setup();
		api.set.mockRejectedValue(
			trpcError("This feature is not enabled", "UNAVAILABLE"),
		);
		renderCard();
		await user.type(await price(), "0.3");
		await user.type(currency(), "EUR");
		await user.click(save());
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect((await price()).value).toBe("0.3");
	});

	it("keeps a price typed while the save ran, without a notice about that save", async () => {
		const user = userEvent.setup();
		let finish: () => void = () => {};
		api.set.mockImplementationOnce(
			(next) =>
				new Promise((resolve) => {
					finish = () => resolve(next);
				}),
		);
		renderCard();
		const field = await price();
		await user.type(field, "0.3");
		await user.type(currency(), "EUR");
		await user.click(save());
		await user.clear(field);
		await user.type(field, "0.35");
		await act(async () => finish());
		expect(await screen.findByText("Price saved")).toBeTruthy();
		expect(field.value).toBe("0.35");
		expect(currency().value).toBe("EUR");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect(screen.getByText("1 unsaved change")).toBeTruthy();
	});

	it("Discard puts the stored price back", async () => {
		const user = userEvent.setup();
		api.get.mockResolvedValue({ perKwh: 0.31, currency: "EUR" });
		renderCard();
		const field = await price();
		await user.clear(field);
		await user.type(field, "0.5");
		expect(screen.getByText("1 unsaved change")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Discard" }));
		expect(field.value).toBe("0.31");
		expect(save().disabled).toBe(true);
	});
});
