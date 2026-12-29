import type { BoxView, OpsServiceView, PowerStatus } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { draw, HOUR, impact, local, run, second, service } from "./fixtures";
import { resetFollowed } from "./following";
import { PowerPage } from "./PowerPage";

const access = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => access.value,
}));
const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	host: { info: { query: vi.fn() }, time: { get: { query: vi.fn() } } },
	boxes: {
		list: { query: vi.fn() },
		watch: { subscribe: vi.fn() },
		wake: { mutate: vi.fn() },
	},
	updates: { apt: { status: { query: vi.fn() } } },
	ops: {
		power: { impact: { query: vi.fn() }, status: { query: vi.fn() } },
		services: {
			list: { query: vi.fn() },
			restart: { mutate: vi.fn() },
			restartResult: { query: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const user = userEvent.setup();
const BOX = second.id;

let boxes: BoxView[];
let services: OpsServiceView[];
let status: PowerStatus;
let away: string | null;

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	resetFollowed();
	access.value = null;
	boxes = [local];
	away = null;
	status = { run: null, expected: [] };
	services = [
		service({ id: "neo", label: "neod" }),
		service({ id: "caddy", label: "HTTPS gateway (Caddy)" }),
		service({ id: "docker", label: "Docker", restart: null }),
	];
	api.features.list.query.mockResolvedValue(["settings", "updates"]);
	api.host.info.query.mockResolvedValue({
		hostname: "neo-host",
		timeZone: "Europe/Berlin",
	});
	api.boxes.list.query.mockImplementation(async () => boxes);
	api.boxes.watch.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
	api.updates.apt.status.query.mockResolvedValue({
		reboot: { required: false, packages: [] },
		kernelHold: null,
	});
	api.ops.power.impact.query.mockResolvedValue(impact());
	api.ops.power.status.query.mockImplementation(async () => status);
	api.ops.services.list.query.mockImplementation(async ({ box }) => ({
		box,
		at: Date.now(),
		away,
		startedAt: Date.now() - 76 * HOUR,
		services,
	}));
});

const open = (address = "/settings/power") =>
	draw("/settings/power", ({ box }) => <PowerPage box={box} />, address);
const row = (name: string) => screen.findByRole("listitem", { name });

describe("the power card", () => {
	it("says name, uptime and last start, and that no restart is needed", async () => {
		const { container } = open();
		expect(await screen.findByText("3 days, 4 hours")).toBeTruthy();
		expect(screen.getByText("Last start")).toBeTruthy();
		expect(await screen.findByText("No")).toBeTruthy();
		// one computer: no switch
		expect(screen.queryByRole("group", { name: "Box" })).toBeNull();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("opens at its top, however far down the page before was", async () => {
		const set = vi.spyOn(Element.prototype, "scrollTop", "set");
		draw(
			"/settings/power",
			({ box }) => (
				<div style={{ overflowY: "auto" }} data-testid="column">
					<PowerPage box={box} />
				</div>
			),
			"/settings/power",
		);
		const column = await screen.findByTestId("column");
		await waitFor(() => expect(set.mock.contexts).toContain(column));
		expect(set).toHaveBeenCalledWith(0);
		set.mockRestore();
	});

	it("says that a restart is needed, and for what", async () => {
		api.updates.apt.status.query.mockResolvedValue({
			reboot: { required: true, packages: ["linux-image-amd64"] },
			kernelHold: null,
		});
		open();
		expect(await screen.findByText("A restart is needed")).toBeTruthy();
		expect(screen.getByText(/linux-image-amd64/)).toBeTruthy();
	});

	it("warns of a kernel that would not start instead of asking for a restart", async () => {
		api.updates.apt.status.query.mockResolvedValue({
			reboot: { required: true, packages: [] },
			kernelHold: { why: "incomplete", running: "6.12.1", newest: "6.12.2" },
		});
		open();
		expect(
			await screen.findByText(/Do not reboot: kernel 6.12.2/),
		).toBeTruthy();
		expect(screen.queryByText("A restart is needed")).toBeNull();
	});

	it("says that an encrypted server waits for its password", async () => {
		api.ops.power.impact.query.mockResolvedValue(
			impact({ unlock: { page: "https://neo.example.com", node: null } }),
		);
		open();
		expect(
			await screen.findByText("Waits for the password of its system disk"),
		).toBeTruthy();
	});

	it("shows a run after a reload, and why the buttons rest meanwhile", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("{}")),
		);
		status = { run: run(), expected: [] };
		open();
		expect(await screen.findByText("Restarting neo-host")).toBeTruthy();
		expect(
			screen
				.getByRole("button", { name: "Restart…" })
				.getAttribute("aria-disabled"),
		).toBe("true");
		vi.unstubAllGlobals();
	});

	it("only shows on a network that may only look", async () => {
		access.value = { network: "tailscale", levels: { settings: "view" } };
		open();
		const restart = await screen.findByRole("button", { name: "Restart…" });
		expect(restart.getAttribute("aria-disabled")).toBe("true");
		await user.click(restart);
		expect(screen.queryByRole("dialog")).toBeNull();
		await row("neod");
		expect(screen.queryByRole("link", { name: /Show log/ })).toBeNull();
	});
});

describe("the second box", () => {
	beforeEach(() => {
		boxes = [local, second];
	});

	it("is chosen with the switch, and the address says so", async () => {
		const { router } = open();
		await user.click(await screen.findByRole("button", { name: "box-2" }));
		await waitFor(() =>
			expect(router.state.location.href).toBe(`/settings/power?box=${BOX}`),
		);
		expect(await screen.findByText("neod's services on box-2")).toBeTruthy();
		expect(api.ops.services.list.query).toHaveBeenCalledWith({ box: BOX });
	});

	it("does not claim to know whether it needs a restart", async () => {
		open(`/settings/power?box=${BOX}`);
		expect(await screen.findByText(/Not known: neod looks/)).toBeTruthy();
		expect(api.updates.apt.status.query).not.toHaveBeenCalled();
	});

	it("offline: since when, and Wake as the only thing to do", async () => {
		boxes = [local, { ...second, link: "offline" }];
		away = "box-2 does not answer, so its services are not known.";
		services = [
			service({ id: "helper", label: "Root helper", state: "unknown" }),
		];
		open(`/settings/power?box=${BOX}`);
		expect(
			await screen.findByText(/box-2 has been offline since/),
		).toBeTruthy();
		expect(
			screen
				.getByRole("button", { name: "Restart…" })
				.getAttribute("aria-disabled"),
		).toBe("true");
		await user.click(screen.getByRole("button", { name: "Wake box-2" }));
		expect(api.boxes.wake.mutate).toHaveBeenCalledWith({ id: BOX });
		expect(await screen.findByText(away)).toBeTruthy();
		expect(
			within(await row("Root helper")).getByText("Not known"),
		).toBeTruthy();
	});

	it("switched off by the owner is no fault", async () => {
		boxes = [local, { ...second, link: "offline" }];
		status = {
			run: null,
			expected: [{ box: BOX, action: "poweroff", at: Date.now() - HOUR }],
		};
		open(`/settings/power?box=${BOX}`);
		expect(await screen.findByText(/^Switched off by you/)).toBeTruthy();
		expect(screen.queryByText(/has been offline/)).toBeNull();
	});

	it("that was removed leads back to this server", async () => {
		const { router } = open("/settings/power?box=box-0000dead");
		await waitFor(() =>
			expect(router.state.location.href).toBe("/settings/power"),
		);
		expect(
			await screen.findByText("That box is not there any more"),
		).toBeTruthy();
	});
});

describe("the services", () => {
	it("says each state in words, and why", async () => {
		services = [
			service({ id: "neo", label: "neod" }),
			service({
				id: "caddy",
				label: "Caddy",
				state: "down",
				detail: "It stopped with an error (code 1).",
			}),
			service({ id: "tailscaled", label: "Tailscale", state: "degraded" }),
			service({ id: "drop", label: "Drop", state: "off" }),
			service({ id: "files", label: "Files", state: "restarting" }),
		];
		open();
		const word = async (name: string, text: string) =>
			expect(within(await row(name)).getByText(text)).toBeTruthy();
		await word("neod", "Running");
		await word("Caddy", "Not running");
		await word("Caddy", "It stopped with an error (code 1).");
		await word("Tailscale", "Has problems");
		await word("Drop", "Switched off");
		await word("Files", "Restarting");
	});

	it("is calm about a state that is not known: why, no alarm, and a restart", async () => {
		const detail = "It does not run, and neod did not set it up.";
		services = [
			service({ id: "drop", label: "Drop", state: "unknown", detail }),
		];
		open();
		const drop = within(await row("Drop"));
		expect(drop.getByText("Not known")).toBeTruthy();
		expect(drop.getByText(detail).className).not.toContain("pw-svc-bad");
		expect(
			drop
				.getByRole("button", { name: "Restart Drop" })
				.getAttribute("aria-disabled"),
		).not.toBe("true");
	});

	it("keeps Docker apart, without a restart", async () => {
		open();
		expect(await screen.findByText("Also on this server")).toBeTruthy();
		expect(
			within(await row("Docker")).queryByRole("button", { name: /Restart/ }),
		).toBeNull();
	});

	it("asks with what a restart means, then restarts", async () => {
		api.ops.services.restart.mutate.mockResolvedValue({ id: "x" });
		open();
		await user.click(
			await screen.findByRole("button", {
				name: "Restart HTTPS gateway (Caddy)",
			}),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Restart HTTPS gateway (Caddy)?",
		});
		expect(
			within(dialog).getByText("It is gone for a few seconds."),
		).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Restart" }));
		expect(api.ops.services.restart.mutate).toHaveBeenCalledWith({
			box: "local",
			service: "caddy",
		});
		expect(
			within(await row("HTTPS gateway (Caddy)")).getByText("Restarting"),
		).toBeTruthy();
	});

	it("shows in the dialog why the server refused a restart", async () => {
		api.ops.services.restart.mutate.mockRejectedValue(
			trpcError("neod is being updated.", "CONFLICT"),
		);
		open();
		await user.click(
			await screen.findByRole("button", { name: "Restart neod" }),
		);
		api.host.time.get.query.mockResolvedValue({ running: { id: "one" } });
		await user.click(await screen.findByRole("button", { name: "Restart" }));
		expect(await screen.findByText("neod is being updated.")).toBeTruthy();
	});

	it("waits for another neod after neod itself was restarted", async () => {
		api.host.time.get.query.mockResolvedValue({ running: { id: "one" } });
		api.ops.services.restart.mutate.mockResolvedValue({ id: "x" });
		api.ops.services.restartResult.query.mockResolvedValue({ state: "done" });
		open();
		await user.click(
			await screen.findByRole("button", { name: "Restart neod" }),
		);
		await user.click(await screen.findByRole("button", { name: "Restart" }));
		expect(
			await screen.findByRole("dialog", { name: "neod is restarting" }),
		).toBeTruthy();
		api.host.time.get.query.mockResolvedValue({ running: { id: "two" } });
		expect(
			await screen.findByText("neod is back", {}, { timeout: 4000 }),
		).toBeTruthy();
		expect(api.ops.services.restartResult.query).toHaveBeenCalledWith({
			id: "x",
		});
	});

	it("says why a restart is not possible now, and how the last one went", async () => {
		services = [
			service({
				id: "caddy",
				label: "Caddy",
				restart: { effect: "", blocked: "Caddy is switched off." },
				last: {
					id: "00000000-0000-4000-8000-000000000002",
					box: "local",
					service: "caddy",
					requestedAt: Date.now() - 60_000,
					finishedAt: Date.now() - 30_000,
					state: "failed",
					message: "It was not seen to start again in time.",
				},
			}),
		];
		open();
		const caddy = await row("Caddy");
		expect(within(caddy).getByText("Caddy is switched off.")).toBeTruthy();
		expect(
			within(caddy).getByText(/did not work\. It was not seen/),
		).toBeTruthy();
	});

	it("leads to the log of the service, on the computer that is shown", async () => {
		boxes = [local, second];
		services = [service({ id: "helper", label: "Root helper" })];
		open(`/settings/power?box=${BOX}`);
		const link = await screen.findByRole("link", {
			name: "Show log of Root helper",
		});
		expect(link.getAttribute("href")).toBe(
			`/settings/logs?box=${BOX}&source=helper`,
		);
	});

	it("says so when the states cannot be read", async () => {
		api.ops.services.list.query.mockRejectedValue(new Error("No answer"));
		open();
		expect(await screen.findByText("No answer")).toBeTruthy();
	});
});
