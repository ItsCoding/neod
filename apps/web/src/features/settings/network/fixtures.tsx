import type {
	DnsStatus,
	GatewayStatus,
	TailscaleStatus,
	VerifyResult,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type RenderResult, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";

// Test fixtures for the Network pages (not imported by the app).

export const T0 = Date.UTC(2026, 10, 4, 12);

export const gatewayStatus = (
	over: Partial<GatewayStatus> = {},
): GatewayStatus => ({
	configured: true,
	names: { base: "example.org", sub: "lab" },
	panelUrl: "https://neo.lab.example.org",
	caddy: { running: true, version: "v2.11.8", lastApply: null },
	certificate: {
		state: "valid",
		issuer: "Let's Encrypt",
		notAfter: Date.now() + 71 * 86_400_000,
		message: null,
	},
	token: {
		set: true,
		last4: "WxYz",
		zone: "example.org",
		verifiedAt: T0,
	},
	acmeCa: "production",
	issuer: "acme",
	panelOrigins: ["https://neo.lab.example.org"],
	listen: { lan: "192.168.1.20", tailscale: "100.64.0.7" },
	locked: false,
	...over,
});

export const unconfiguredGateway = (): GatewayStatus =>
	gatewayStatus({
		configured: false,
		names: null,
		panelUrl: null,
		certificate: { state: "none", issuer: null, notAfter: null, message: null },
		token: { set: false, last4: null, zone: null, verifiedAt: null },
		panelOrigins: [],
	});

export const tailscaleStatus = (
	over: Partial<TailscaleStatus> = {},
): TailscaleStatus => ({
	installed: true,
	backend: "running",
	ipv4: "100.64.0.7",
	ipv6: null,
	dnsName: "neo.example-tailnet.ts.net",
	tailnet: "example-tailnet.ts.net",
	authUrl: null,
	health: [],
	version: "1.80.0",
	acceptRoutes: null,
	advertisedByPeers: [],
	advertised: [],
	advertisedKnown: true,
	advertisedOther: [],
	advertisedExitNode: false,
	lanCidr: "192.168.1.0/24",
	peers: [],
	...over,
});

export const dnsStatus = (over: Partial<DnsStatus> = {}): DnsStatus => ({
	tailscale: {
		enabled: true,
		active: true,
		listen: "100.64.0.7",
		answer: "100.64.0.7",
		message: null,
	},
	lan: {
		enabled: false,
		active: false,
		listen: null,
		answer: null,
		message: null,
	},
	lanSettings: {
		upstreams: [],
		effective: ["192.168.1.1"],
		publicWildcard: false,
	},
	...over,
});

export const verifyResult = (): VerifyResult => ({
	mode: "tailscale",
	at: T0,
	checks: [
		{
			id: "unit",
			label: "The DNS service is running",
			state: "pass",
			detail: "neo-dns-ts is active.",
			fix: null,
		},
		{
			id: "public-dns",
			label: "Public DNS has no record for neo.lab.example.org",
			state: "warn",
			detail: "neo.lab.example.org is public at 1.2.3.4.",
			fix: "Delete the record at Cloudflare.",
		},
		{
			id: "split-dns",
			label: "Split DNS from the tailnet",
			state: "fail",
			detail: "Answer: NXDOMAIN",
			fix: "Tailscale admin console > DNS > Add nameserver > Custom: 100.64.0.7, Restrict to domain: lab.example.org",
		},
	],
});

/** Renders `ui` with the providers the Network components need (queries, toasts, re-authentication). */
export function renderNet(ui: ReactNode): RenderResult {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>{ui}</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}
