// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	type RenderOptions,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { keptApp } from "@/test/kept-app";
import { SleepCard } from "./SleepCard";

const api = vi.hoisted(() => ({
	get: { query: vi.fn() },
	save: { mutate: vi.fn() },
	command: { mutate: vi.fn() },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: { stacks: { sleep: api } } }));
vi.mock("@/lib/host", () => ({
	useHostInfo: () => ({ data: { timeZone: "UTC" } }),
}));

const settings = {
	idleMinutes: 30,
	mode: "stop",
	readyPath: "/",
	readyTimeout: 120,
	ignorePaths: ["/health"],
	policies: {},
};
const history = { days: [], tiers: {}, typicalMs: null, recent: [] };
const off = {
	reason: null,
	problem: null,
	urls: [
		{
			slot: "private:web",
			host: "demo.lab.example.org",
			kind: "private",
			open: false,
		},
		{ slot: "public:p1", host: "demo.example.org", kind: "public", open: true },
	],
	directPort: 8096,
	enabled: false,
	settings: null,
	status: null,
	history,
};
const status = {
	state: "awake",
	since: 0,
	active: false,
	keepUntil: 0,
	staysAwake: null,
	lastError: null,
	wakingTooOften: false,
};
const on = { ...off, enabled: true, settings, status };

function mount(view: unknown, wrapper?: RenderOptions["wrapper"]) {
	api.get.query.mockResolvedValue(view);
	api.save.mutate.mockResolvedValue(undefined);
	api.command.mutate.mockResolvedValue(undefined);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<SleepCard name="demo" />
		</QueryClientProvider>,
		{ wrapper },
	);
}
const saved = async (next: unknown) =>
	waitFor(() =>
		expect(api.save.mutate).toHaveBeenCalledWith({
			name: "demo",
			settings: next,
		}),
	);

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

test("switching it on saves the defaults at once", async () => {
	mount(off);
	fireEvent.click(await screen.findByRole("switch"));
	await saved({
		...settings,
		ignorePaths: ["/health", "/healthz", "/metrics"],
	});
});

test("says why it cannot be switched on", async () => {
	mount({
		...off,
		urls: [],
		directPort: null,
		reason: "Deploy the stack first.",
	});
	expect(await screen.findByText("Deploy the stack first.")).toBeTruthy();
	expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(true);
});

test("warns about an open public name, the direct port and what pause saves", async () => {
	mount({ ...on, settings: { ...settings, mode: "pause" } });
	expect(
		await screen.findByText(/bots and scanners will wake it/),
	).toBeTruthy();
	expect(screen.getByText(/Direct port :8096 won't wake it/)).toBeTruthy();
	expect(screen.getByText(/Pause keeps all memory in use/)).toBeTruthy();
});

test("the idle time, the mode and a URL's policy save at once", async () => {
	mount(on);
	fireEvent.change(await screen.findByLabelText("Sleep after"), {
		target: { value: "180" },
	});
	await saved({ ...settings, idleMinutes: 180 });
	await waitFor(() =>
		expect(
			(screen.getByRole("button", { name: "Pause" }) as HTMLButtonElement)
				.disabled,
		).toBe(false),
	);
	fireEvent.click(screen.getByRole("button", { name: "Pause" }));
	await saved({ ...settings, mode: "pause" });
	await waitFor(() =>
		expect(
			(screen.getByLabelText("demo.example.org") as HTMLSelectElement).disabled,
		).toBe(false),
	);
	fireEvent.change(screen.getByLabelText("demo.example.org"), {
		target: { value: "click" },
	});
	await saved({ ...settings, policies: { "public:p1": "click" } });
});

test("the startup fields save together, without empty lines", async () => {
	mount(on);
	fireEvent.change(await screen.findByLabelText("Ignored paths"), {
		target: { value: "/ping\n\n /up " },
	});
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	await saved({ ...settings, ignorePaths: ["/ping", "/up"] });
});

test("awake: Sleep now and Keep awake; refused while something is open", async () => {
	mount(on);
	fireEvent.click(await screen.findByRole("button", { name: "Sleep now" }));
	await waitFor(() =>
		expect(api.command.mutate).toHaveBeenCalledWith({
			name: "demo",
			command: "sleep",
		}),
	);
	cleanup();
	mount({ ...on, status: { ...status, active: true } });
	expect(await screen.findByText(/in use/)).toBeTruthy();
	expect(
		(screen.getByRole("button", { name: "Sleep now" }) as HTMLButtonElement)
			.disabled,
	).toBe(true);
});

test("asleep: Wake now, and a failed wake says what happened", async () => {
	mount({
		...on,
		status: {
			...status,
			state: "asleep",
			lastError: "The app did not answer within 120 seconds.",
		},
	});
	expect(
		await screen.findByText("The app did not answer within 120 seconds."),
	).toBeTruthy();
	fireEvent.click(screen.getByRole("button", { name: "Wake now" }));
	await waitFor(() =>
		expect(api.command.mutate).toHaveBeenCalledWith({
			name: "demo",
			command: "wake",
		}),
	);
});

test("shows the wakes per day, where they came from, the typical time and failures", async () => {
	mount({
		...on,
		status: { ...status, wakingTooOften: true },
		history: {
			days: [{ at: Date.UTC(2026, 11, 14), wakes: 3, failed: 1, refused: 2 }],
			tiers: { public: 2, lan: 1 },
			typicalMs: 7400,
			recent: [],
		},
	});
	expect(await screen.findByText(/is something polling it\?/)).toBeTruthy();
	expect(screen.getByText("3 wakes · 1 failed · 2 refused")).toBeTruthy();
	expect(screen.getByText("Public 2 · LAN 1")).toBeTruthy();
	expect(screen.getByText("7 s")).toBeTruthy();
});

test("an awake stack says why it does not fall asleep", async () => {
	mount({ ...on, status: { ...status, staysAwake: "network" } });
	expect(
		await screen.findByText(/Stays awake: Its containers moved/),
	).toBeTruthy();
	cleanup();
	mount({ ...on, status: { ...status, staysAwake: "log" } });
	expect(await screen.findByText(/access log is not reporting/)).toBeTruthy();
	cleanup();
	mount(on);
	await screen.findByRole("status", { name: "Sleep state" });
	expect(screen.queryByText(/Stays awake/)).toBeNull();
});

test("says in an error when neod has no port for the access log", async () => {
	mount({
		...on,
		problem: "neod cannot open a port for the gateway's access log.",
	});
	expect(
		await screen.findByText(/cannot open a port for the gateway's access log/),
	).toBeTruthy();
	cleanup();
	mount(on);
	await screen.findByRole("status", { name: "Sleep state" });
	expect(screen.queryByText(/cannot open a port/)).toBeNull();
});

test("keeps its phone app mounted while the text fields are changed and not saved", async () => {
	const { Kept, held } = keptApp();
	mount(on, Kept);
	const ignored = await screen.findByLabelText("Ignored paths");
	expect(held()).toBe(false);
	fireEvent.change(ignored, { target: { value: "/health\n/ping" } });
	expect(held()).toBe(true);
	fireEvent.click(screen.getByRole("button", { name: "Discard" }));
	expect(held()).toBe(false);
});

// switched off, the fields are gone from the card: nothing on screen is left to save
test("lets its phone app go once the card is switched off over changed fields", async () => {
	const { Kept, held } = keptApp();
	mount(on, Kept);
	fireEvent.change(await screen.findByLabelText("Ignored paths"), {
		target: { value: "/other" },
	});
	expect(held()).toBe(true);
	api.get.query.mockResolvedValue(off);
	fireEvent.click(screen.getByRole("switch", { name: "Sleep when idle" }));
	await waitFor(() => expect(held()).toBe(false));
});
