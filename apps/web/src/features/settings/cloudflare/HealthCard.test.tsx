import type {
	CloudflareStatus,
	HealthFinding,
	HealthReport,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { PublicUrlsDialog } from "@/features/docker/PublicUrlsDialog";
import { publicHostname } from "@/features/docker/test-fixtures";
import { formatDateTime } from "@/lib/format";
import { confirmRequiredError } from "@/test/errors";
import { HealthBadge } from "./HealthBadge";
import { HealthCard } from "./HealthCard";

const mocks = vi.hoisted(() => ({
	check: vi.fn(),
	fix: vi.fn(),
	status: vi.fn(),
	confirm: vi.fn(),
	hostnames: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: mocks.confirm } },
		totp: { status: { query: vi.fn().mockResolvedValue({ enabled: false }) } },
		cloudflare: {
			status: { query: mocks.status },
			hostnames: { query: mocks.hostnames },
			config: { query: vi.fn().mockResolvedValue({ ingress: [] }) },
			access: { providers: { query: vi.fn() } },
			health: {
				check: { mutate: mocks.check },
				fix: { mutate: mocks.fix },
			},
		},
	},
}));

const CHECKED = Date.UTC(2026, 10, 4, 12, 30);

function finding(over: Partial<HealthFinding> = {}): HealthFinding {
	return {
		id: "dns.conflict|web.example.org|",
		code: "dns.conflict",
		severity: "error",
		hostnameId: "h-web",
		hostname: "web.example.org",
		title: "The name is taken by a foreign DNS record",
		message:
			"web.example.org already has a DNS record that neod did not create (A 192.0.2.1). neod leaves it alone.",
		action: "Delete that record in Cloudflare if you do not need it.",
		fix: null,
		...over,
	};
}

function status(
	health: HealthReport | null,
	over: Partial<CloudflareStatus> = {},
): CloudflareStatus {
	return {
		configured: true,
		token: null,
		account: null,
		zones: [],
		tunnel: null,
		access: {
			teamDomain: null,
			idps: { defaultIds: [], chosen: false, known: null, checkedAt: null },
			defaultEmails: [],
			sessionDuration: "24h",
		},
		panel: {
			hostname: null,
			idpIds: null,
			label: null,
			emails: [],
			enabled: false,
			gate: { ok: true, reason: null },
		},
		hooksHostname: null,
		health,
		...over,
	};
}

async function inRouter(ui: ReactNode) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>{ui}</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	const view = render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<RouterProvider router={router} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	// The router renders its route a tick later.
	await screen.findByRole("main", { hidden: true });
	return view;
}

beforeEach(() => {
	for (const fn of Object.values(mocks)) fn.mockReset();
	mocks.check.mockResolvedValue(null);
	mocks.fix.mockResolvedValue(null);
	mocks.status.mockResolvedValue(status(null));
	mocks.hostnames.mockResolvedValue([]);
});

describe("HealthCard", () => {
	it("says so when nothing was checked yet, and Re-check asks the server", async () => {
		const user = userEvent.setup();
		await inRouter(<HealthCard status={status(null)} />);
		expect(screen.getByText(/Not checked yet/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Re-check" }));
		await waitFor(() => expect(mocks.check).toHaveBeenCalledTimes(1));
	});

	it("a clean report says everything is as expected and when it was checked", async () => {
		await inRouter(
			<HealthCard
				status={status({ checkedAt: CHECKED, findings: [] })}
				timeZone="UTC"
			/>,
		);
		expect(screen.getByText("Everything is as neod expects")).toBeTruthy();
		expect(
			screen.getByText((text) =>
				text.includes(`Last checked ${formatDateTime(CHECKED, "UTC")}`),
			),
		).toBeTruthy();
	});

	it("lists findings by name with severity words, the message and what to do", async () => {
		await inRouter(
			<HealthCard
				status={status({
					checkedAt: CHECKED,
					findings: [
						finding({
							id: "w",
							severity: "warn",
							code: "dns.orphan",
							hostnameId: null,
							hostname: "old.example.org",
							title: "A DNS record of neod has no name",
							fix: null,
						}),
						finding(),
						finding({
							id: "g",
							code: "tunnel.down",
							hostnameId: null,
							hostname: null,
							title: "The tunnel is not connected",
							message: "cloudflared has no connection to Cloudflare.",
							action: "Restart the tunnel.",
						}),
					],
				})}
			/>,
		);
		const groups = screen
			.getAllByRole("listitem")
			.filter((li) => li.className.includes("cfh-group"));
		// the general ones first
		expect(within(groups[0] as HTMLElement).getByText("General")).toBeTruthy();
		expect(
			within(groups[0] as HTMLElement).getByText("The tunnel is not connected"),
		).toBeTruthy();
		const web = groups.find((g) => within(g).queryByText("web.example.org"));
		expect(web).toBeTruthy();
		expect(within(web as HTMLElement).getByText("Error")).toBeTruthy();
		expect(
			within(web as HTMLElement).getByText(/already has a DNS record/),
		).toBeTruthy();
		expect(
			within(web as HTMLElement).getByText(/Delete that record in Cloudflare/),
		).toBeTruthy();
		expect(screen.getByText(/2 errors, 1 warning/)).toBeTruthy();
		// a note only where neo cannot repair: no Fix button without `fix`
		expect(screen.queryByRole("button", { name: /^Fix now/ })).toBeNull();
	});

	it("Fix runs the repair the finding names, for that name, and then shows the new report", async () => {
		const user = userEvent.setup();
		mocks.fix.mockResolvedValue({ checkedAt: CHECKED, findings: [] });
		await inRouter(
			<HealthCard
				status={status({
					checkedAt: CHECKED,
					findings: [
						finding({
							id: "x",
							code: "access.policy-too-open",
							title: "The Access policy lets more people in",
							fix: "repair-access",
						}),
					],
				})}
			/>,
		);
		await user.click(
			screen.getByRole("button", {
				name: /Repair Access: The Access policy lets more people in \(web.example.org\)/,
			}),
		);
		await waitFor(() =>
			expect(mocks.fix).toHaveBeenCalledWith({
				fix: "repair-access",
				hostnameId: "h-web",
			}),
		);
	});

	it("Repair Access asks for the password when the login is old, then repeats the call", async () => {
		const user = userEvent.setup();
		mocks.confirm.mockResolvedValue({ csrfToken: "t" });
		mocks.fix
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue({ checkedAt: CHECKED, findings: [] });
		await inRouter(
			<HealthCard
				status={status({
					checkedAt: CHECKED,
					findings: [finding({ id: "r", fix: "repair-access" })],
				})}
			/>,
		);
		await user.click(screen.getByRole("button", { name: /^Repair Access/ }));
		expect(
			await screen.findByRole("heading", { name: "Confirm it's you" }),
		).toBeTruthy();
		await user.type(screen.getByLabelText(/Password/), "pw");
		await user.click(
			screen.getByRole("button", { name: /Confirm|Continue|Sign/ }),
		);
		await waitFor(() => expect(mocks.fix).toHaveBeenCalledTimes(2));
	});

	it("a global repair is sent without a name", async () => {
		const user = userEvent.setup();
		await inRouter(
			<HealthCard
				status={status({
					checkedAt: CHECKED,
					findings: [
						finding({
							id: "i",
							code: "ingress.unexpected",
							severity: "warn",
							hostnameId: null,
							hostname: null,
							title: "The tunnel routes names neod does not manage",
							fix: "resync-ingress",
						}),
					],
				})}
			/>,
		);
		await user.click(screen.getByRole("button", { name: /Re-sync ingress/ }));
		await waitFor(() =>
			expect(mocks.fix).toHaveBeenCalledWith({
				fix: "resync-ingress",
				hostnameId: null,
			}),
		);
	});

	it("each name can be checked again", async () => {
		const user = userEvent.setup();
		await inRouter(
			<HealthCard
				status={status({ checkedAt: CHECKED, findings: [finding()] })}
			/>,
		);
		await user.click(
			screen.getByRole("button", { name: "Re-check web.example.org" }),
		);
		await waitFor(() => expect(mocks.check).toHaveBeenCalledTimes(1));
	});

	it("a failed repair shows the server's sentence and keeps the list", async () => {
		const user = userEvent.setup();
		mocks.fix.mockRejectedValue(
			new Error("An Access application is not neod's"),
		);
		await inRouter(
			<HealthCard
				status={status({
					checkedAt: CHECKED,
					findings: [finding({ fix: "reconcile-name" })],
				})}
			/>,
		);
		await user.click(screen.getByRole("button", { name: /^Fix now/ }));
		expect(
			await screen.findByText("An Access application is not neod's"),
		).toBeTruthy();
		expect(
			screen.getByText("The name is taken by a foreign DNS record"),
		).toBeTruthy();
	});

	it("text that comes from Cloudflare is text, never markup", async () => {
		const hostile = '<img src=x onerror="alert(1)"> and <b>bold</b>';
		const { container } = await inRouter(
			<HealthCard
				status={status({
					checkedAt: CHECKED,
					findings: [
						finding({
							message: `The application "${hostile}" guards it.`,
							hostname: hostile,
						}),
					],
				})}
			/>,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector(".cfh-msg b")).toBeNull();
		expect(screen.getByText(/The application "<img src=x/)).toBeTruthy();
	});

	it("without a token it asks for one instead of offering a check", async () => {
		await inRouter(<HealthCard status={status(null, { configured: false })} />);
		expect(screen.getByText("Add the Cloudflare token first.")).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Re-check" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("is axe clean, with findings of every severity", async () => {
		const { container } = await inRouter(
			<HealthCard
				status={status({
					checkedAt: CHECKED,
					findings: [
						finding({ fix: "reconcile-name" }),
						finding({ id: "w", severity: "warn", code: "dns.orphan" }),
						finding({
							id: "n",
							severity: "info",
							code: "access.public-guarded",
						}),
					],
				})}
			/>,
		);
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("HealthBadge", () => {
	it("shows the worst finding of the name, how many more there are, and links to Settings", async () => {
		await inRouter(
			<HealthBadge
				hostnameId="h-web"
				findings={[
					finding({ id: "a", severity: "info", title: "A note" }),
					finding({ id: "b", severity: "warn", title: "A warning" }),
					finding({ id: "c", severity: "error", title: "The real problem" }),
					finding({ id: "d", hostnameId: "other", title: "Not this one" }),
				]}
			/>,
		);
		const link = screen.getByRole("link", { name: /The real problem/ });
		expect(link.textContent).toBe("Error: The real problem (+2)");
		expect(link.getAttribute("href")).toBe("/settings/cloudflare");
		expect(link.getAttribute("title")).toContain("neod leaves it alone");
	});

	it("renders nothing for a healthy name or before the first report", async () => {
		const { container } = await inRouter(
			<>
				<HealthBadge hostnameId="h-web" findings={[]} />
				<HealthBadge hostnameId="h-web" findings={undefined} />
				<HealthBadge hostnameId="zzz" findings={[finding()]} />
			</>,
		);
		expect(container.querySelector(".cfh-badge")).toBeNull();
	});

	it("is on a name in the Public URLs list", async () => {
		mocks.hostnames.mockResolvedValue([
			publicHostname({ hostname: "web.example.org" }),
			publicHostname({ hostname: "ok.example.org" }),
		]);
		mocks.status.mockResolvedValue(
			status({ checkedAt: CHECKED, findings: [finding()] }),
		);
		await inRouter(
			<PublicUrlsDialog open onOpenChange={() => {}} stacks={[]} />,
		);
		const link = await screen.findByRole("link", {
			name: /The name is taken by a foreign DNS record/,
		});
		const row = link.closest(".lrow") as HTMLElement;
		expect(within(row).getByText("web.example.org")).toBeTruthy();
		expect(
			screen.getAllByRole("link", { name: /foreign DNS record/ }),
		).toHaveLength(1);
		expect((await axe(document.body)).violations.map((v) => v.id)).toEqual([]);
	});
});
