import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { run } from "./fixtures";
import {
	estimateText,
	RANGE_MESSAGE,
	SpeedtestSettings,
	splitInterval,
	toMinutes,
} from "./SpeedtestSettings";
import { makeApi, renderSpeed } from "./test-utils";

const api = vi.hoisted(() => ({}) as import("./test-utils").Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

beforeEach(() => {
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["home", "activity"]);
	api.speedtest.settings.get.query.mockResolvedValue({ intervalMinutes: 360 });
	api.speedtest.latest.query.mockResolvedValue(null);
	api.speedtest.settings.set.mutate.mockImplementation(
		async (input: { intervalMinutes: number | null }) => input,
	);
});

describe("interval units", () => {
	it("maps what is typed to minutes: 6 hours is 360, 2 days is 2880", () => {
		expect(toMinutes("6", "hours")).toBe(360);
		expect(toMinutes("2", "days")).toBe(2880);
		expect(toMinutes("15", "minutes")).toBe(15);
		expect(toMinutes("30", "days")).toBe(43_200);
	});

	it("refuses under 15 minutes, over 30 days, and anything that is not a whole number", () => {
		expect(toMinutes("10", "minutes")).toBeNull();
		expect(toMinutes("31", "days")).toBeNull();
		expect(toMinutes("0", "hours")).toBeNull();
		expect(toMinutes("1.5", "hours")).toBeNull();
		expect(toMinutes("", "hours")).toBeNull();
		expect(toMinutes("-3", "hours")).toBeNull();
	});

	it("shows a stored interval in the largest unit that divides it", () => {
		expect(splitInterval(360)).toEqual({ value: 6, unit: "hours" });
		expect(splitInterval(2880)).toEqual({ value: 2, unit: "days" });
		expect(splitInterval(90)).toEqual({ value: 90, unit: "minutes" });
		expect(splitInterval(60)).toEqual({ value: 1, unit: "hours" });
	});
});

describe("estimateText", () => {
	it("a month at 6 hours of a 200 MB test is 24 GB", () => {
		expect(estimateText(200e6, 360)).toBe(
			"About 24 GB a month (200 MB per test)",
		);
	});
	it("before the first test and with the schedule off", () => {
		expect(estimateText(null, 360)).toBe(
			"About 200 MB per test on a 150/25 Mbps line",
		);
		expect(estimateText(200e6, null)).toBe("About 200 MB per test");
	});
});

describe("SpeedtestSettings", () => {
	it("keeps an interval typed while the save ran, without a notice about that save", async () => {
		let finish: () => void = () => {};
		api.speedtest.settings.set.mutate.mockImplementationOnce(
			(next) =>
				new Promise((resolve) => {
					finish = () => {
						api.speedtest.settings.get.query.mockResolvedValue(next);
						resolve(next);
					};
				}),
		);
		renderSpeed(<SpeedtestSettings />);
		const value = (await screen.findByDisplayValue("6")) as HTMLInputElement;
		await userEvent.clear(value);
		await userEvent.type(value, "2");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await userEvent.clear(value);
		await userEvent.type(value, "3");
		await act(async () => finish());
		expect(await screen.findByText("Speed test schedule saved")).toBeTruthy();
		expect(value.value).toBe("3");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
	});

	it("on with 360 minutes shows 6 hours", async () => {
		renderSpeed(<SpeedtestSettings />);
		expect(await screen.findByDisplayValue("6")).toBeTruthy();
		expect(
			(screen.getByRole("combobox", { name: "Unit" }) as HTMLSelectElement)
				.value,
		).toBe("hours");
		expect(screen.getByText("Currently every 6 hours")).toBeTruthy();
		expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(true);
	});

	it("saves the interval in minutes", async () => {
		renderSpeed(<SpeedtestSettings />);
		const input = await screen.findByLabelText("Run a test every");
		await userEvent.clear(input);
		await userEvent.type(input, "1");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.speedtest.settings.set.mutate).toHaveBeenCalledWith({
				intervalMinutes: 60,
			}),
		);
		expect(await screen.findByText("Speed test schedule saved")).toBeTruthy();
	});

	it("switching off saves null at once, without Save", async () => {
		api.speedtest.settings.set.mutate.mockImplementation(
			async (input: { intervalMinutes: number | null }) => {
				api.speedtest.settings.get.query.mockResolvedValue(input);
				return input;
			},
		);
		renderSpeed(<SpeedtestSettings />);
		await userEvent.click(await screen.findByRole("switch"));
		await waitFor(() =>
			expect(screen.queryByLabelText("Run a test every")).toBeNull(),
		);
		await waitFor(() =>
			expect(api.speedtest.settings.set.mutate).toHaveBeenCalledWith({
				intervalMinutes: null,
			}),
		);
	});

	it("10 minutes shows the range message and does not save", async () => {
		renderSpeed(<SpeedtestSettings />);
		const input = await screen.findByLabelText("Run a test every");
		await userEvent.clear(input);
		await userEvent.type(input, "10");
		await userEvent.selectOptions(
			screen.getByRole("combobox", { name: "Unit" }),
			"minutes",
		);
		expect(screen.getAllByText(RANGE_MESSAGE).length).toBeGreaterThan(0);
		const save = screen.getByRole("button", { name: "Save" });
		expect(save.getAttribute("aria-disabled")).toBe("true");
		await userEvent.click(save);
		expect(api.speedtest.settings.set.mutate).not.toHaveBeenCalled();
	});

	it("Save waits for a change", async () => {
		renderSpeed(<SpeedtestSettings />);
		const save = await screen.findByRole("button", { name: "Save" });
		expect((save as HTMLButtonElement).disabled).toBe(true);
	});

	it("the switch is off and shows its new value at once while the server answers", async () => {
		let answer: () => void = () => {};
		api.speedtest.settings.set.mutate.mockImplementation(
			(input) =>
				new Promise((resolve) => {
					answer = () => resolve(input);
				}),
		);
		renderSpeed(<SpeedtestSettings />);
		const sw = (await screen.findByRole("switch")) as HTMLInputElement;
		await userEvent.click(sw);
		await waitFor(() => expect(sw.checked).toBe(false));
		expect(sw.disabled).toBe(true);
		answer();
		await waitFor(() => expect(sw.disabled).toBe(false));
	});

	it("estimates the month from the bytes of the latest run", async () => {
		api.speedtest.latest.query.mockResolvedValue(
			run({ bytesDown: 150e6, bytesUp: 50e6 }),
		);
		renderSpeed(<SpeedtestSettings />);
		expect(
			await screen.findByText("About 24 GB a month (200 MB per test)"),
		).toBeTruthy();
	});

	it("a partial run's bytes are not the estimate: it needs a finished one", async () => {
		api.speedtest.latest.query.mockResolvedValue(
			run({ status: "partial", error: "x", bytesDown: 5e6, bytesUp: null }),
		);
		renderSpeed(<SpeedtestSettings />);
		expect(
			await screen.findByText("About 200 MB per test on a 150/25 Mbps line"),
		).toBeTruthy();
	});

	it("before any test it says what one costs, and it says who sees the address", async () => {
		renderSpeed(<SpeedtestSettings />);
		expect(
			await screen.findByText("About 200 MB per test on a 150/25 Mbps line"),
		).toBeTruthy();
		expect(
			screen.getByText(
				"The test talks to Cloudflare (speed.cloudflare.com), which sees this host's public address.",
			),
		).toBeTruthy();
	});

	it("a refused save shows the server's line", async () => {
		api.speedtest.settings.set.mutate.mockRejectedValue(
			new Error("Not allowed"),
		);
		renderSpeed(<SpeedtestSettings />);
		const input = await screen.findByLabelText("Run a test every");
		await userEvent.clear(input);
		await userEvent.type(input, "2");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText("Not allowed")).toBeTruthy();
		expect(
			screen.getByText("Could not save the speed test schedule"),
		).toBeTruthy();
	});

	it("is not shown without the activity feature", async () => {
		api.features.list.query.mockResolvedValue(["home"]);
		const { container } = renderSpeed(<SpeedtestSettings />);
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		expect(container.textContent).toBe("");
		// the server has no speed test router without the feature: nothing is asked of it
		await new Promise((r) => setTimeout(r, 20));
		expect(api.speedtest.settings.get.query).not.toHaveBeenCalled();
		expect(api.speedtest.latest.query).not.toHaveBeenCalled();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderSpeed(<SpeedtestSettings />);
		await screen.findByLabelText("Run a test every");
		expect((await axe(container)).violations).toEqual([]);
	});
});
