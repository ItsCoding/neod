import { DEFAULT_DESKTOP_PREFS, type DesktopPrefs } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { loadPrefs } from "@/features/desktop/prefs";
import { formatDate, setRegional } from "@/lib/format";
import "@/test/locale-en-gb";
import { DateFormatCard } from "./DateFormatCard";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	desktop: {
		prefs: {
			get: { query: vi.fn() },
			set: { mutate: vi.fn() },
			reset: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// 2026-12-18 13:05 UTC
const AT = Date.UTC(2026, 11, 18, 13, 5);

let stored: DesktopPrefs;
const reload = vi.fn();

function renderCard(
	features: string[] = ["settings", "desktop"],
	zone = "Europe/Berlin",
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(["features"], features);
	return render(
		<QueryClientProvider client={client}>
			<DateFormatCard now={AT} zone={zone} reload={reload} />
		</QueryClientProvider>,
	);
}

const card = () => screen.findByRole("region", { name: "Date format" });
const group = async (name: "Date" | "Time") =>
	within(await card()).findByRole("group", { name });
const chosen = (element: HTMLElement) =>
	within(element).getByRole("button", { pressed: true }).textContent;
const choose = async (
	user: ReturnType<typeof userEvent.setup>,
	of: "Date" | "Time",
	name: string,
) => user.click(within(await group(of)).getByRole("button", { name }));
const preview = async () =>
	(await card()).querySelector(".dt-preview b")?.textContent;

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	stored = structuredClone(DEFAULT_DESKTOP_PREFS);
	api.desktop.prefs.get.query.mockImplementation(async () => stored);
	api.desktop.prefs.set.mutate.mockImplementation(async (next) => {
		stored = next;
		return next;
	});
});
afterEach(() => setRegional(undefined));

describe("the date format card", () => {
	it("writes the preview in UTC where this browser cannot use the server's zone", async () => {
		renderCard(undefined, "Factory");
		await card();
		expect(await preview()).toBe("18 Dec 2026, 13:05");
	});

	it("starts on Automatic, with the preview in the zone of the server", async () => {
		renderCard();
		expect(chosen(await group("Date"))).toBe("Automatic");
		expect(chosen(await group("Time"))).toBe("Automatic");
		expect(await preview()).toBe("18 Dec 2026, 14:05");
		const labels = within(await group("Date"))
			.getAllByRole("button")
			.map((r) => r.textContent);
		expect(labels).toEqual([
			"Automatic",
			"14 Dec 2026",
			"Dec 14, 2026",
			"2026-12-14",
		]);
		expect(screen.queryByRole("button", { name: "Reload now" })).toBeNull();
	});

	it("shows a choice at once and keeps it in the owner's preferences", async () => {
		const user = userEvent.setup();
		renderCard();
		await choose(user, "Date", "2026-12-14");
		expect(await preview()).toBe("2026-12-18, 14:05");
		await choose(user, "Time", "12-hour");
		expect((await preview())?.replace(/\s/g, " ")).toBe("2026-12-18, 2:05 PM");
		await waitFor(() =>
			expect(stored.regional).toEqual({ date: "iso", time: "12h" }),
		);
		expect(loadPrefs(localStorage).regional).toEqual(stored.regional);
		expect(formatDate(AT, "UTC")).toBe("2026-12-18");
		// nothing else of the preferences is touched
		expect({ ...stored, regional: DEFAULT_DESKTOP_PREFS.regional }).toEqual(
			DEFAULT_DESKTOP_PREFS,
		);
	});

	it("offers to reload, and has stored the choice before it does", async () => {
		const user = userEvent.setup();
		renderCard();
		await choose(user, "Date", "Dec 14, 2026");
		let kept: DesktopPrefs["regional"] | undefined;
		reload.mockImplementation(() => {
			kept = stored.regional;
		});
		await user.click(screen.getByRole("button", { name: "Reload now" }));
		await waitFor(() => expect(reload).toHaveBeenCalled());
		expect(kept).toEqual({ date: "mdy", time: "auto" });
	});

	it("does not reload when the choice could not be stored", async () => {
		const user = userEvent.setup();
		renderCard();
		api.desktop.prefs.set.mutate.mockRejectedValue(new Error("no connection"));
		await choose(user, "Date", "Dec 14, 2026");
		await user.click(screen.getByRole("button", { name: "Reload now" }));
		await waitFor(() =>
			expect(screen.getByRole("alert").textContent).toContain("no connection"),
		);
		expect(reload).not.toHaveBeenCalled();
	});

	it("keeps the choice in this browser where the desktop is off", async () => {
		const user = userEvent.setup();
		renderCard(["settings"]);
		await choose(user, "Date", "14 Dec 2026");
		expect(loadPrefs(localStorage).regional.date).toBe("dmy");
		expect((await card()).textContent).toContain("in this browser only");
		expect((await card()).textContent).not.toContain("every device");
		await user.click(screen.getByRole("button", { name: "Reload now" }));
		await waitFor(() => expect(reload).toHaveBeenCalled());
		expect(api.desktop.prefs.get.query).not.toHaveBeenCalled();
	});

	it("is axe clean", async () => {
		const { container } = renderCard();
		await card();
		expect((await axe(container)).violations).toEqual([]);
	});
});
