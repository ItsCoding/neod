import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { ThemeProvider } from "@/lib/theme";
import type { FeatureId } from "@/lib/trpc";
import { matchPage } from "@/pages";
import { mockViewport } from "@/test/media";
import { AboutPage } from "./about/AboutPage";
import { KeysPage } from "./KeysPage";
import { NamesPage } from "./network/NamesPage";
import { TailscalePage } from "./network/TailscalePage";
import { SignInPage } from "./SecurityKeysPage";
import { SETTINGS_SECTIONS } from "./sections";
import { TerminalSettingsPage } from "./terminal/TerminalSettingsPage";

// Which card sits on which page. The cards themselves have their own tests: here each one is only a name.
const card = vi.hoisted(() => (name: string) => () => (
	<p data-testid="card">{name}</p>
));
vi.mock("./TotpCard", () => ({ TotpCard: card("two-factor") }));
vi.mock("./PasskeysCard", () => ({
	PasskeysCard: card("passkeys"),
	PASSKEYS_QUERY_KEY: ["passkeys", "list"],
}));
vi.mock("./DevicesCard", () => ({
	DevicesCard: card("devices"),
	DEVICES_QUERY_KEY: ["devices", "list"],
}));
vi.mock("./EncryptionCard", () => ({ EncryptionCard: card("encryption") }));
vi.mock("./UnlockLogCard", () => ({ UnlockLogCard: card("unlock-log") }));
vi.mock("./KeyTable", () => ({
	KeyTable: card("key-vault"),
	useSshKeys: () => ({ isError: false, isPending: false }),
	SSH_VAULT_UNAVAILABLE_REASON: "no vault",
}));
vi.mock("./KnownHostsCard", () => ({
	KnownHostsCard: card("known-hosts"),
	KNOWN_HOSTS_QUERY_KEY: ["knownHosts", "list"],
}));
vi.mock("./api-tokens/ApiTokensSection", () => ({
	ApiTokensSection: card("api-tokens"),
}));
vi.mock("./ClaudePluginCard", () => ({
	ClaudePluginCard: card("claude-plugin"),
}));
vi.mock("./VsCodeCard", () => ({ VsCodeCard: card("vscode") }));
vi.mock("./network/TailscaleCard", () => ({
	TailscaleCard: card("tailscale"),
}));
vi.mock("./network/GatewayCard", () => ({ GatewayCard: card("gateway") }));
vi.mock("./network/DnsModePanel", () => ({
	DnsModePanel: card("dns-tailscale"),
}));
vi.mock("./network/LanPanel", () => ({ LanPanel: card("dns-lan") }));
vi.mock("./network/LockCard", () => ({ LockCard: card("plain-address") }));
vi.mock("./about/ServerCard", () => ({ ServerCard: card("this-server") }));
vi.mock("./about/FeaturesCard", () => ({ FeaturesCard: card("features") }));
vi.mock("./system/JobsHistory", () => ({ JobsHistory: card("jobs") }));

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	knownHosts: { list: { query: vi.fn().mockResolvedValue([]) } },
	apiTokens: { list: { query: vi.fn().mockResolvedValue([]) } },
	network: {
		tailscale: { status: { query: vi.fn() } },
		gateway: { status: { query: vi.fn() } },
		dns: { status: { query: vi.fn() } },
	},
}));
// Whatever the other pages ask for never answers: they stay as they are drawn first.
const client = vi.hoisted(() => {
	// (a subscription is unsubscribed when its page goes)
	const pending = () =>
		Object.assign(new Promise(() => {}), { unsubscribe: () => {} });
	const deep = (known: unknown): unknown =>
		new Proxy(pending, {
			get: (_, key) => {
				const value = (known as Record<PropertyKey, unknown> | undefined)?.[
					key
				];
				if (typeof value === "function") return value;
				return key === "then" ? undefined : deep(value);
			},
		});
	return { deep };
});
vi.mock("@/lib/trpc", () => ({ trpcClient: client.deep(api) }));

const ALL: FeatureId[] = [
	"settings",
	"settings.network",
	"gateway",
	"gateway.lan-dns",
	"terminal",
	"vscode",
	"desktop",
	"docker",
	"docker.tunnel",
	"updates",
	"settings.backups",
	"app-login",
	"app-login.provider",
];

const PAGES = {
	"Sign-in security": {
		component: SignInPage,
		cards: ["two-factor", "passkeys", "devices", "encryption", "unlock-log"],
	},
	"Keys & tokens": {
		component: KeysPage,
		cards: ["key-vault", "known-hosts", "api-tokens"],
	},
	"Terminal & Claude Code": {
		component: TerminalSettingsPage,
		cards: ["claude-plugin", "vscode"],
	},
	"Names & DNS": {
		component: NamesPage,
		cards: ["gateway", "dns-tailscale", "dns-lan", "plain-address"],
	},
	Tailscale: { component: TailscalePage, cards: ["tailscale"] },
	About: {
		component: AboutPage,
		cards: ["this-server", "features", "jobs"],
	},
} as const;

function renderPage(component: () => React.ReactNode, at = "/page") {
	const root = createRootRoute();
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({ getParentRoute: () => root, path: "/page", component }),
		]),
		history: createMemoryHistory({ initialEntries: [at] }),
	});
	const queries = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queries}>
			<ThemeProvider>
				<ToastProvider>
					<ConfirmProvider>
						<RouterProvider router={router} />
					</ConfirmProvider>
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
}

const cards = () => screen.queryAllByTestId("card").map((c) => c.textContent);

beforeEach(() => {
	mockViewport(true);
	api.features.list.query.mockReset().mockResolvedValue(ALL);
	api.host.info.query.mockReset().mockResolvedValue({
		hostname: "neo-host",
		os: "Debian GNU/Linux 13 (trixie)",
		kernel: "6.12.0-amd64",
		uptimeSeconds: 3_600,
		neoVersion: "1.0.0",
		timeZone: "UTC",
	});
	api.network.tailscale.status.query.mockReset().mockResolvedValue({});
	api.network.gateway.status.query.mockReset().mockResolvedValue({
		names: { base: "example.com", sub: "lab" },
		certificate: { state: "valid" },
		listen: { tailscale: "100.64.0.10", lan: "192.168.1.10" },
	});
	api.network.dns.status.query.mockReset().mockResolvedValue({
		tailscale: { enabled: true },
		lan: { enabled: true },
	});
});

describe("the cards of the pages that changed", () => {
	it("each card is on exactly one of all the pages of Settings", async () => {
		// Every row of the list that is a page, drawn by its row of the page table.
		const seen: string[] = [];
		for (const section of SETTINGS_SECTIONS.filter((s) => !s.opens)) {
			const page = matchPage(section.href)?.page;
			if (!page) throw new Error(`no page at ${section.href}`);
			const expected =
				Object.entries(PAGES).find(([t]) => t === section.label)?.[1].cards
					.length ?? 0;
			const view = renderPage(() => page.render({ params: {}, search: {} }));
			expect(
				await screen.findByRole("heading", {
					level: 1,
					name: section.label,
				}),
			).toBeTruthy();
			await waitFor(() =>
				expect(cards().length).toBeGreaterThanOrEqual(expected),
			);
			seen.push(...(cards() as string[]));
			view.unmount();
		}
		expect([...seen].sort()).toEqual(
			Object.values(PAGES)
				.flatMap((p) => [...p.cards])
				.sort(),
		);
		expect(new Set(seen).size).toBe(seen.length);
	});

	it.each(Object.entries(PAGES))(
		"%s shows its cards, in this order, under its title",
		async (title, page) => {
			renderPage(page.component);
			expect(
				await screen.findByRole("heading", { level: 1, name: title }),
			).toBeTruthy();
			await waitFor(() => expect(cards()).toEqual(page.cards));
		},
	);

	it.each(Object.entries(PAGES))(
		"%s draws with nothing switched on",
		async (title, page) => {
			api.features.list.query.mockResolvedValue([]);
			renderPage(page.component);
			expect(
				await screen.findByRole("heading", { level: 1, name: title }),
			).toBeTruthy();
		},
	);

	it.each(Object.entries(PAGES))(
		"%s draws while the features still load",
		async (title, page) => {
			api.features.list.query.mockReturnValue(new Promise(() => {}));
			renderPage(page.component);
			expect(
				await screen.findByRole("heading", { level: 1, name: title }),
			).toBeTruthy();
		},
	);
});

describe("the address of the Encryption card", () => {
	it("goes to the card and focuses it by /settings/sign-in#encryption", async () => {
		const scrolled: string[] = [];
		Element.prototype.scrollIntoView = function (this: Element) {
			scrolled.push(this.id);
		};
		try {
			renderPage(SignInPage, "/page#encryption");
			await waitFor(() => expect(scrolled).toContain("encryption"));
			const target = document.getElementById("encryption");
			await waitFor(() => expect(document.activeElement).toBe(target));
			expect(target?.textContent).toBe("encryption");
		} finally {
			Reflect.deleteProperty(Element.prototype, "scrollIntoView");
		}
	});
});
