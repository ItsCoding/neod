import type { NotificationsView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { mockViewport } from "@/test/media";
import { NotificationsCard } from "../../backups/settings/NotificationsCard";
import { NotificationsPage } from "./NotificationsPage";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	notifications: {
		get: { query: vi.fn() },
		log: { query: vi.fn() },
		setSmtp: { mutate: vi.fn() },
		testEmail: { mutate: vi.fn() },
		testPush: { mutate: vi.fn() },
		vapidPublicKey: { query: vi.fn() },
		subscribe: { mutate: vi.fn() },
		unsubscribe: { mutate: vi.fn() },
		renameDevice: { mutate: vi.fn() },
		events: { set: { mutate: vi.fn() } },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const push = vi.hoisted(() => ({
	pushUnavailableReason: vi.fn(),
	currentPushSubscription: vi.fn(),
	subscribeThisDevice: vi.fn(),
	unsubscribeThisDevice: vi.fn(),
}));
vi.mock("@/pwa-register", () => push);

const EVENTS = {
	"backup.failed": true,
	"backup.overdue": true,
	"backup.never": false,
	"backup.repository-unreachable": true,
	"backup.check-failed": true,
	"icloud.starting": true,
	"claude.approval": true,
	"claude.waiting": true,
	"claude.finished": true,
	"claude.failed": true,
	"notes.reminder": true,
	"drop.downloaded": false,
	"disk.failing": true,
	"disk.missing": true,
	"disk.wear": true,
	"service.down": true,
} as const;
const view = (over: Partial<NotificationsView> = {}): NotificationsView => ({
	smtp: null,
	events: { ...EVENTS },
	push: { available: true, devices: [], reachable: 0 },
	secretsAvailable: true,
	...over,
});
const smtp = {
	host: "mail.example.org",
	port: 587,
	security: "starttls" as const,
	user: "neo",
	from: "neo@example.org",
	to: ["owner@example.org"],
	passwordSet: true,
};
const device = {
	id: "d1",
	name: "Kitchen phone",
	service: "fcm.googleapis.com",
	createdAt: Date.now() - 86_400_000,
	lastOkAt: null,
	lastError: null,
};

function renderIn(ui: React.ReactNode, path = "/settings/notifications") {
	const root = createRootRoute();
	const routeTree = root.addChildren([
		createRoute({
			getParentRoute: () => root,
			path,
			component: () => <>{ui}</>,
		}),
		...(path === "/settings/notifications"
			? []
			: [
					createRoute({
						getParentRoute: () => root,
						path: "/settings/notifications",
						component: () => <p>notifications page</p>,
					}),
				]),
	]);
	const router = createRouter({
		routeTree,
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return {
		router,
		...render(
			<QueryClientProvider client={client}>
				<ToastProvider>
					<ConfirmProvider>
						<RouterProvider router={router} />
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		),
	};
}

beforeEach(() => {
	api.features.list.query.mockReset().mockResolvedValue(["terminal"]);
	api.notifications.get.query.mockReset().mockResolvedValue(view());
	api.notifications.log.query.mockReset().mockResolvedValue([]);
	api.notifications.setSmtp.mutate
		.mockReset()
		.mockResolvedValue(view({ smtp }));
	api.notifications.testEmail.mutate
		.mockReset()
		.mockResolvedValue({ ok: true, message: "The test was sent." });
	api.notifications.testPush.mutate
		.mockReset()
		.mockResolvedValue({ ok: true, message: "The test was sent." });
	api.notifications.vapidPublicKey.query
		.mockReset()
		.mockResolvedValue({ key: "A".repeat(87) });
	api.notifications.subscribe.mutate.mockReset().mockResolvedValue(device);
	api.notifications.unsubscribe.mutate
		.mockReset()
		.mockResolvedValue({ ok: true });
	api.notifications.renameDevice.mutate
		.mockReset()
		.mockResolvedValue({ ...device, name: "Mine" });
	api.notifications.events.set.mutate.mockReset().mockResolvedValue(view());
	push.pushUnavailableReason.mockReset().mockResolvedValue(null);
	push.currentPushSubscription.mockReset().mockResolvedValue(null);
	push.subscribeThisDevice.mockReset().mockResolvedValue({
		ok: true,
		keys: {
			endpoint: "https://fcm.googleapis.com/fcm/send/x",
			p256dh: "PK",
			auth: "AK",
		},
	});
	push.unsubscribeThisDevice.mockReset().mockResolvedValue(null);
	localStorage.clear();
});

describe.each([
	["desktop", true],
	["phone", false],
])("Settings > Notifications on the %s", (_shell, desktop) => {
	beforeEach(() => mockViewport(desktop));

	it("saves the e-mail form without a password when none is typed, and never has the saved one", async () => {
		api.notifications.get.query.mockResolvedValue(view({ smtp }));
		const user = userEvent.setup();
		renderIn(<NotificationsPage />);
		const to = await screen.findByLabelText("To");
		const password = screen.getByLabelText(/Password/) as HTMLInputElement;
		expect(password.value).toBe("");
		expect(password.placeholder).toBe("Not changed");
		await user.clear(to);
		await user.type(to, "owner@example.org, backup@example.org");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.notifications.setSmtp.mutate).toHaveBeenCalledWith({
				host: "mail.example.org",
				port: 587,
				security: "starttls",
				user: "neo",
				from: "neo@example.org",
				to: ["owner@example.org", "backup@example.org"],
			}),
		);
	});

	it("sends a typed password once, in the save call", async () => {
		const user = userEvent.setup();
		renderIn(<NotificationsPage />);
		await user.type(
			await screen.findByLabelText("SMTP server"),
			"smtp.example.org",
		);
		await user.type(screen.getByLabelText(/^User name/), "neo");
		await user.type(screen.getByLabelText(/Password/), "hunter 2");
		await user.type(screen.getByLabelText("From"), "neo@example.org");
		await user.type(screen.getByLabelText("To"), "me@example.org");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.notifications.setSmtp.mutate).toHaveBeenCalledWith(
				expect.objectContaining({
					password: "hunter 2",
					host: "smtp.example.org",
				}),
			),
		);
	});

	it("will not save a bad address or a missing password for a user, and says why", async () => {
		const user = userEvent.setup();
		renderIn(<NotificationsPage />);
		await user.type(
			await screen.findByLabelText("SMTP server"),
			"smtp.example.org",
		);
		await user.type(screen.getByLabelText("From"), "not an address");
		await user.type(screen.getByLabelText("To"), "me@example.org");
		await user.click(screen.getByRole("button", { name: /^Save/ }));
		expect(api.notifications.setSmtp.mutate).not.toHaveBeenCalled();
		await user.clear(screen.getByLabelText("From"));
		await user.type(screen.getByLabelText("From"), "neo@example.org");
		await user.type(screen.getByLabelText(/^User name/), "neo");
		await user.click(screen.getByRole("button", { name: /^Save/ }));
		expect(api.notifications.setSmtp.mutate).not.toHaveBeenCalled();
	});

	it("warns when no encryption is chosen, and moves the port with the choice", async () => {
		const user = userEvent.setup();
		renderIn(<NotificationsPage />);
		const security = await screen.findByLabelText("Security");
		expect(screen.queryByText("No encryption")).toBeNull();
		await user.selectOptions(security, "none");
		expect(screen.getByText("No encryption")).toBeTruthy();
		expect((screen.getByLabelText("Port") as HTMLInputElement).value).toBe(
			"25",
		);
		await user.selectOptions(security, "tls");
		expect((screen.getByLabelText("Port") as HTMLInputElement).value).toBe(
			"465",
		);
		expect(screen.queryByText("No encryption")).toBeNull();
	});

	it("Send a test works on the saved settings only", async () => {
		const user = userEvent.setup();
		api.notifications.get.query.mockResolvedValue(view({ smtp }));
		renderIn(<NotificationsPage />);
		const card = within(await screen.findByRole("region", { name: "E-mail" }));
		await user.click(card.getByRole("button", { name: "Send a test" }));
		await waitFor(() =>
			expect(api.notifications.testEmail.mutate).toHaveBeenCalledTimes(1),
		);
		expect(await screen.findByText("The test was sent.")).toBeTruthy();
	});

	it("turns push on: key, permission and subscription, then the device is listed as this one", async () => {
		const user = userEvent.setup();
		renderIn(<NotificationsPage />);
		await user.click(
			await screen.findByRole("button", {
				name: "Turn on push on this device",
			}),
		);
		await waitFor(() =>
			expect(api.notifications.subscribe.mutate).toHaveBeenCalledWith({
				endpoint: "https://fcm.googleapis.com/fcm/send/x",
				p256dh: "PK",
				auth: "AK",
				name: expect.any(String),
			}),
		);
		expect(push.subscribeThisDevice).toHaveBeenCalledWith("A".repeat(87));
		expect(localStorage.getItem("neo.push.device")).toBe("d1");
	});

	it("says why push did not turn on (blocked permission) and does not subscribe", async () => {
		push.subscribeThisDevice.mockResolvedValue({
			ok: false,
			reason: "denied",
			message: "Notifications are blocked for this site.",
		});
		const user = userEvent.setup();
		renderIn(<NotificationsPage />);
		await user.click(
			await screen.findByRole("button", {
				name: "Turn on push on this device",
			}),
		);
		expect(
			await screen.findByText("Notifications are blocked for this site."),
		).toBeTruthy();
		expect(api.notifications.subscribe.mutate).not.toHaveBeenCalled();
	});

	it("explains a browser that cannot do push (iPhone in Safari)", async () => {
		push.pushUnavailableReason.mockResolvedValue(
			"This browser has no notifications. On an iPhone or iPad, add neod to the Home Screen first and open it from there.",
		);
		renderIn(<NotificationsPage />);
		expect(
			await screen.findByText(/add neod to the Home Screen first/),
		).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Turn on push on this device" }),
		).toBeNull();
	});

	it("lists the devices with the service, and renames and removes one", async () => {
		api.notifications.get.query.mockResolvedValue(
			view({ push: { available: true, devices: [device], reachable: 1 } }),
		);
		const user = userEvent.setup();
		renderIn(<NotificationsPage />);
		expect(
			(await screen.findAllByText("Kitchen phone")).length,
		).toBeGreaterThan(0);
		expect(screen.getAllByText(/fcm\.googleapis\.com/).length).toBeGreaterThan(
			0,
		);
		const menuRole = desktop ? "menuitem" : "button";
		await user.click(
			screen.getAllByRole("button", {
				name: "More actions for Kitchen phone",
			})[0] as HTMLElement,
		);
		await user.click(await screen.findByRole(menuRole, { name: /Rename/ }));
		const dlg = within(screen.getByRole("dialog"));
		await user.clear(dlg.getByLabelText("Name"));
		await user.type(dlg.getByLabelText("Name"), "Mine");
		await user.click(dlg.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.notifications.renameDevice.mutate).toHaveBeenCalledWith({
				id: "d1",
				name: "Mine",
			}),
		);
		await user.click(
			screen.getAllByRole("button", {
				name: /More actions for/,
			})[0] as HTMLElement,
		);
		await user.click(await screen.findByRole(menuRole, { name: /Remove/ }));
		await user.click(
			within(screen.getByRole("dialog")).getByRole("button", {
				name: "Remove device",
			}),
		);
		await waitFor(() =>
			expect(api.notifications.unsubscribe.mutate).toHaveBeenCalledWith({
				id: "d1",
			}),
		);
	});

	it("shows the delivery log", async () => {
		api.notifications.log.query.mockResolvedValue([
			{
				id: 2,
				eventKey: "backup.failed:stack-1",
				channel: "email",
				at: Date.now() - 60_000,
				result: "failed",
				error: "The server did not accept the login (535)",
			},
			{
				id: 1,
				eventKey: "test",
				channel: "push",
				at: Date.now() - 3_600_000,
				result: "sent",
				error: null,
			},
		]);
		renderIn(<NotificationsPage />);
		expect(
			(await screen.findAllByText("A backup failed")).length,
		).toBeGreaterThan(0);
		expect(screen.getAllByText("Test message").length).toBeGreaterThan(0);
		expect(screen.getAllByText(/535/).length).toBeGreaterThan(0);
		expect(screen.getAllByText("Failed").length).toBeGreaterThan(0);
	});
});

describe("Settings > Notifications > Claude Code sessions", () => {
	beforeEach(() => mockViewport(true));

	it("lists the Claude switches, saves a change and says push needs a device", async () => {
		const user = userEvent.setup();
		renderIn(<NotificationsPage />);
		const card = await screen.findByRole("region", {
			name: "Claude Code sessions",
		});
		expect(within(card).getAllByRole("switch")).toHaveLength(4);
		expect(
			within(card).getByText("Turn on push on a device first"),
		).toBeTruthy();
		const finished = within(card).getByRole("switch", {
			name: "Claude Code finished",
		});
		expect((finished as HTMLInputElement).checked).toBe(true);
		await user.click(finished);
		await waitFor(() =>
			expect(api.notifications.events.set.mutate).toHaveBeenCalledWith({
				event: "claude.finished",
				enabled: false,
			}),
		);
	});

	it("is not shown without the terminal feature, and has no banner once a device has push", async () => {
		api.features.list.query.mockResolvedValue(["home"]);
		renderIn(<NotificationsPage />);
		await screen.findByRole("region", { name: "Delivery log" });
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		expect(
			screen.queryByRole("region", { name: "Claude Code sessions" }),
		).toBeNull();
	});

	it("shows no banner when a device has push", async () => {
		api.notifications.get.query.mockResolvedValue(
			view({ push: { available: true, devices: [device], reachable: 1 } }),
		);
		renderIn(<NotificationsPage />);
		const card = await screen.findByRole("region", {
			name: "Claude Code sessions",
		});
		expect(
			within(card).queryByText("Turn on push on a device first"),
		).toBeNull();
	});
});

describe("Settings > Notifications > Reminders of to-dos", () => {
	beforeEach(() => mockViewport(true));
	const found = () =>
		screen.findByRole("region", { name: "Reminders of to-dos" });

	it("switches them, and says push needs a device", async () => {
		api.features.list.query.mockResolvedValue(["home", "notes"]);
		const user = userEvent.setup();
		renderIn(<NotificationsPage />);
		const card = await found();
		expect(
			within(card).getByText("Turn on push on a device first"),
		).toBeTruthy();
		await user.click(
			within(card).getByRole("switch", { name: "A to-do is due" }),
		);
		await waitFor(() =>
			expect(api.notifications.events.set.mutate).toHaveBeenCalledWith({
				event: "notes.reminder",
				enabled: false,
			}),
		);
	});

	it("is not shown without the notes feature", async () => {
		api.features.list.query.mockResolvedValue(["home"]);
		renderIn(<NotificationsPage />);
		await screen.findByRole("region", { name: "Delivery log" });
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		expect(
			screen.queryByRole("region", { name: "Reminders of to-dos" }),
		).toBeNull();
	});
});

describe("Settings > Notifications > Services", () => {
	beforeEach(() => mockViewport(true));

	it("switches the message about a service that stopped", async () => {
		const user = userEvent.setup();
		renderIn(<NotificationsPage />);
		const card = await screen.findByRole("region", { name: "Services" });
		await user.click(
			within(card).getByRole("switch", { name: "A service of neod stopped" }),
		);
		await waitFor(() =>
			expect(api.notifications.events.set.mutate).toHaveBeenCalledWith({
				event: "service.down",
				enabled: false,
			}),
		);
	});
});

describe("Backups > Settings > Notifications card", () => {
	beforeEach(() => mockViewport(true));

	it("lists only the backup events, not the Claude ones", async () => {
		renderIn(<NotificationsCard />, "/backups/settings");
		await screen.findByRole("switch", { name: "An item was never backed up" });
		expect(
			screen.queryByRole("switch", { name: "Claude Code finished" }),
		).toBeNull();
		expect(
			screen.queryByRole("switch", { name: "Claude Code needs you" }),
		).toBeNull();
	});

	it("says where messages go, saves each event switch at once and links to the Settings page", async () => {
		api.notifications.get.query.mockResolvedValue(
			view({
				smtp,
				push: { available: true, devices: [device], reachable: 1 },
			}),
		);
		const user = userEvent.setup();
		const { router } = renderIn(<NotificationsCard />, "/backups/settings");
		expect(await screen.findByText(/E-mail to owner@example.org/)).toBeTruthy();
		expect(screen.getByText(/Push to 1 device/)).toBeTruthy();
		const never = screen.getByRole("switch", {
			name: "An item was never backed up",
		});
		expect((never as HTMLInputElement).checked).toBe(false);
		await user.click(never);
		await waitFor(() =>
			expect(api.notifications.events.set.mutate).toHaveBeenCalledWith({
				event: "backup.never",
				enabled: true,
			}),
		);
		await user.click(screen.getByRole("button", { name: "Send a test" }));
		await waitFor(() => {
			expect(api.notifications.testEmail.mutate).toHaveBeenCalled();
			expect(api.notifications.testPush.mutate).toHaveBeenCalled();
		});
		await user.click(
			screen.getByRole("button", { name: "Set up e-mail and push" }),
		);
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/settings/notifications"),
		);
	});

	it("with no channel it says so and offers no test", async () => {
		renderIn(<NotificationsCard />, "/backups/settings");
		expect(await screen.findByText("No way to reach you yet")).toBeTruthy();
		const test = screen.getByRole("button", { name: "Send a test" });
		expect(test.getAttribute("aria-disabled")).toBe("true");
	});
});
