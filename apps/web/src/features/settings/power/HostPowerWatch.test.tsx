import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { draw, impact, RUN_ID, run } from "./fixtures";
import { type Followed, follow, resetFollowed } from "./following";
import {
	HEALTH_POLL_MS,
	HINT_AFTER_MS,
	HostPowerOverlay,
	HostPowerWatch,
	OFF_POLL_MS,
} from "./HostPowerWatch";

const access = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => access.value,
}));
const api = vi.hoisted(() => ({
	ops: { power: { status: { query: vi.fn() }, impact: { query: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const health = vi.fn();
const answer = (status: number, body: unknown = {}) =>
	new Response(JSON.stringify(body), { status });
const neod = (instance: string) => answer(200, { ok: true, instance });
const gone = () => Promise.reject(new TypeError("Failed to fetch"));

beforeEach(() => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	vi.stubGlobal("fetch", health);
	health.mockReset();
	access.value = null;
	api.ops.power.status.query.mockReset();
	api.ops.power.impact.query.mockReset().mockResolvedValue(impact());
	resetFollowed();
});
afterEach(() => {
	resetFollowed();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const followed = (more: Partial<Followed> = {}): Followed => ({
	id: RUN_ID,
	name: "neo-host",
	action: "reboot",
	instance: "aaaaaaaa",
	where: "To switch it on again, press the power button at this server.",
	unlock: null,
	...more,
});
const cover = async (more: Partial<Followed> = {}) => {
	const reload = vi.fn();
	draw("/", () => (
		<HostPowerOverlay followed={followed(more)} reload={reload} />
	));
	await screen.findByRole("alertdialog");
	return reload;
};
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("the cover while this server restarts", () => {
	it("waits while the same neod answers, and reloads when another one does", async () => {
		health.mockImplementation(async () => neod("aaaaaaaa"));
		const reload = await cover();
		await pass(3 * HEALTH_POLL_MS);
		expect(reload).not.toHaveBeenCalled();
		health.mockImplementation(gone);
		await pass(3 * HEALTH_POLL_MS);
		expect(reload).not.toHaveBeenCalled();
		health.mockImplementation(async () => neod("bbbbbbbb"));
		await pass(HEALTH_POLL_MS);
		expect(reload).toHaveBeenCalledTimes(1);
		// once is enough
		await pass(5 * HEALTH_POLL_MS);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("reloads too when the restart was so quick that no silence was seen", async () => {
		health.mockImplementation(async () => neod("bbbbbbbb"));
		const reload = await cover();
		await pass(HEALTH_POLL_MS);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it.each([404, 405])(
		"makes way for the unlock page, which answers %i to the question for neod",
		async (status) => {
			health.mockImplementation(gone);
			const reload = await cover({ unlock: { page: null, node: null } });
			await pass(2 * HEALTH_POLL_MS);
			expect(reload).not.toHaveBeenCalled();
			health.mockImplementation(async () => answer(status, "not found"));
			await pass(HEALTH_POLL_MS);
			expect(reload).toHaveBeenCalledTimes(1);
			// it knows no other address: anywhere else the owner would read "not found"
			expect(reload).toHaveBeenCalledWith("/");
		},
	);

	it("takes a gateway with nothing behind it for a server that is away", async () => {
		health.mockImplementation(async () => answer(502));
		const reload = await cover();
		await pass(5 * HEALTH_POLL_MS);
		expect(reload).not.toHaveBeenCalled();
	});

	it("without the name of the old neod counts only an answer after a silence", async () => {
		health.mockImplementation(async () => neod("bbbbbbbb"));
		const reload = await cover({ instance: null });
		await pass(3 * HEALTH_POLL_MS);
		expect(reload).not.toHaveBeenCalled();
		health.mockImplementation(gone);
		await pass(HEALTH_POLL_MS);
		health.mockImplementation(async () => neod("bbbbbbbb"));
		await pass(HEALTH_POLL_MS);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	it("says where the password is typed once an encrypted server is away", async () => {
		health.mockImplementation(gone);
		await cover({
			unlock: { page: "https://neo.example.com", node: "neo-host-unlock" },
		});
		expect(screen.queryByText(/waits for the password/)).toBeNull();
		await pass(HEALTH_POLL_MS);
		expect(
			screen.getByText("It waits for the password of its system disk"),
		).toBeTruthy();
		// not "opens again by itself": at a plain address nothing answers before the password is typed
		expect(
			screen.getByText(
				"It does not answer for a few minutes, and then waits for its password.",
			),
		).toBeTruthy();
		expect(
			screen
				.getByRole("link", { name: "Open the unlock page" })
				.getAttribute("href"),
		).toBe("https://neo.example.com");
	});

	it("offers no unlock page where there is none, but the device for who only seems to be at home", async () => {
		health.mockImplementation(gone);
		await cover({ unlock: { page: null, node: "neo-host-unlock" } });
		await pass(HEALTH_POLL_MS);
		expect(screen.queryByRole("link")).toBeNull();
		expect(screen.getByText(/server's own screen, or over ssh/)).toBeTruthy();
		expect(screen.getByText("neo-host-unlock")).toBeTruthy();
	});

	it("names the unlock environment's own device to who is on Tailscale", async () => {
		access.value = { network: "tailscale" };
		health.mockImplementation(gone);
		await cover({
			unlock: { page: "https://neo.example.com", node: "neo-host-unlock" },
		});
		await pass(HEALTH_POLL_MS);
		expect(screen.getByText("neo-host-unlock")).toBeTruthy();
		expect(screen.queryByRole("link")).toBeNull();
	});

	it("says what to check after five minutes, has the focus and no fault for a screen reader", async () => {
		health.mockImplementation(gone);
		await cover();
		const dialog = screen.getByRole("alertdialog", {
			name: "neo-host is restarting",
		});
		expect(document.activeElement).toBe(dialog);
		await pass(HINT_AFTER_MS);
		expect(screen.getByText("This is taking longer than usual")).toBeTruthy();
		vi.useRealTimers();
		expect((await axe(dialog)).violations).toEqual([]);
	});
});

describe("the cover after a switch-off", () => {
	it("says that it is off and how it comes back, and opens again when somebody switches it on", async () => {
		health.mockImplementation(async () => neod("aaaaaaaa"));
		const reload = await cover({ action: "poweroff" });
		expect(screen.getByText("neo-host is switching off")).toBeTruthy();
		health.mockImplementation(gone);
		await pass(HEALTH_POLL_MS);
		expect(screen.getByText("neo-host is off")).toBeTruthy();
		expect(screen.getByText(/press the power button/)).toBeTruthy();
		health.mockImplementation(async () => neod("bbbbbbbb"));
		await pass(OFF_POLL_MS);
		expect(reload).toHaveBeenCalledTimes(1);
	});
});

describe("following a run", () => {
	const status = (r: ReturnType<typeof run>) =>
		api.ops.power.status.query.mockResolvedValue({ run: r, expected: [] });
	const watch = async () => {
		const reload = vi.fn();
		draw("/", () => (
			<>
				<p>The page</p>
				<HostPowerWatch reload={reload} />
			</>
		));
		await screen.findByText("The page");
		return reload;
	};

	it("covers the page only when the host is told, and lets go with the reason when it stays on", async () => {
		health.mockImplementation(async () => neod("aaaaaaaa"));
		status(run());
		await watch();
		act(() => follow(run()));
		await pass(1500);
		expect(screen.queryByRole("alertdialog")).toBeNull();
		status(run({ phase: "host", canCancel: false }));
		await pass(1500);
		expect(screen.getByRole("alertdialog")).toBeTruthy();
		status(run({ phase: "host", state: "failed", text: "It is still on." }));
		await pass(1500);
		await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
		expect(screen.getByText("It is still on.")).toBeTruthy();
	});

	it("covers it as well when the server falls silent before the page heard of that step", async () => {
		health.mockImplementation(async () => neod("aaaaaaaa"));
		status(run());
		await watch();
		act(() => follow(run()));
		await pass(1500);
		api.ops.power.status.query.mockRejectedValue(new Error("Failed to fetch"));
		await pass(1500);
		expect(screen.getByRole("alertdialog")).toBeTruthy();
	});

	it("reloads when the new neod says that it is done before the cover has asked who answers", async () => {
		health.mockImplementation(gone);
		status(run({ phase: "host" }));
		const reload = await watch();
		act(() => follow(run()));
		await pass(1500);
		expect(reload).not.toHaveBeenCalled();
		status(run({ phase: "host", state: "done", text: "It was restarted." }));
		await pass(1500);
		expect(reload).toHaveBeenCalled();
	});

	it("does nothing for a run of another computer: this server stays", async () => {
		await watch();
		act(() => follow(run({ box: "box-00000b02", phase: "host" })));
		await pass(3000);
		expect(api.ops.power.status.query).not.toHaveBeenCalled();
		expect(screen.queryByRole("alertdialog")).toBeNull();
	});
});
