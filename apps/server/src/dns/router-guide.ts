import type { GuideStep, RouterKind } from "@neo/shared";

// The router guides of LAN mode (D7). Plain text only: every value is data, the browser renders it as text. The UniFi
// menu paths come from Ubiquiti's help pages (DNS records moved between Network releases) and are marked as such in the
// text: names can differ between releases.

export interface GuideContext {
	/** `<sub>.<base>`. */
	zone: string;
	/** This host's LAN address (what the zone answers). */
	lanIp: string;
	/** The default gateway, when it is known. */
	routerIp: string | null;
}

const CHECK_RELEASE =
	"Names of menus differ between UniFi Network versions; check on your release.";

// neo's LAN instance runs with stop-dns-rebind (S5): it drops every private answer except the zone's own, also the ones
// that come from the router for its own local names.
const REBIND_CAUTION =
	"When devices ask neod, names that your router answers with a private address (for example a NAS or client name under the router's own domain) no longer resolve, because neod drops private answers outside the zone.";

const router = (ctx: GuideContext) => ctx.routerIp ?? "your router's address";

function unifi(ctx: GuideContext): GuideStep[] {
	const values = [
		{ label: "Domain", value: ctx.zone },
		{ label: "Server (this host)", value: ctx.lanIp },
		...(ctx.routerIp ? [{ label: "Router", value: ctx.routerIp }] : []),
	];
	return [
		{
			title: "Forward the zone to neod (preferred)",
			body: `The router stays every device's resolver and sends only ${ctx.zone} to this host. In UniFi Network open the DNS records of your gateway (Network 9.4 and later: Policy Table > DNS; 9.3: Settings > Policy Engine > DNS; older: Settings > Routing > DNS). Create a record of type Forward Domain with the domain ${ctx.zone} and the server ${ctx.lanIp}. Enter only the zone, no host names. The gateway must be able to reach ${ctx.lanIp}. ${CHECK_RELEASE}`,
			values,
			caution: null,
		},
		{
			title:
				"Only if your firmware has no Forward Domain: hand out neod as a DNS server",
			body: `Open Settings > Networks, choose the network, then DHCP Service Management > DNS Server and set it to manual: first ${ctx.lanIp}, second ${router(ctx)}. Devices then ask neod first and fall back to the router when neod is off. ${CHECK_RELEASE}`,
			values: [
				{ label: "First DNS server", value: ctx.lanIp },
				...(ctx.routerIp
					? [{ label: "Second DNS server", value: ctx.routerIp }]
					: []),
			],
			caution: `Devices may use the second server at random, so a private name can fail now and then. ${REBIND_CAUTION} The Forward Domain record above avoids both.`,
		},
		{
			title: "Keep the network's domain name out of the way",
			body: `The Domain Name field of the network (Settings > Networks > the network) must not be ${ctx.zone} or the domain above it: UniFi would answer those names itself.`,
			values: [{ label: "Do not use as network domain", value: ctx.zone }],
			caution: null,
		},
		{
			title: "Check what can get in the way",
			body: `Ad Blocking and Content Filtering on the network send every DNS query through the gateway's own filter: turn them off for this network, or check that forwarded domains still work. Encrypted DNS (DNS Shield) on the internet connection is fine for other names, but the Forward Domain record must still win; Verify shows it. If the firmware has a DNS rebind or "block private answers" option, add ${ctx.zone} as an exception. ${CHECK_RELEASE}`,
			values: [{ label: "Rebind exception", value: ctx.zone }],
			caution:
				"If this host is off, names under the zone stop resolving for devices that use the Forward Domain record. Everything else keeps working.",
		},
		{
			title: "Verify",
			body: "Press Verify under LAN mode. The router path check should pass, then open a private name from a device on this network.",
			values: [],
			caution: null,
		},
	];
}

function generic(ctx: GuideContext): GuideStep[] {
	return [
		{
			title: "Conditional forwarding (preferred)",
			body: `In your router's DNS settings look for "DNS server for a domain", "local DNS rule", "conditional forwarding" or "forward zone". Forward ${ctx.zone} to ${ctx.lanIp}. Other names keep using the router's normal resolver.`,
			values: [
				{ label: "Domain", value: ctx.zone },
				{ label: "Server (this host)", value: ctx.lanIp },
			],
			caution: null,
		},
		{
			title: "Or hand out neod as the first DNS server",
			body: `In the router's DHCP settings set ${ctx.lanIp} as the first DNS server and ${router(ctx)} as the second, so names still resolve when this host is off.`,
			values: [
				{ label: "First DNS server", value: ctx.lanIp },
				...(ctx.routerIp
					? [{ label: "Second DNS server", value: ctx.routerIp }]
					: []),
			],
			caution: `This host becomes a single point of failure for private names, and devices may use the second server at random. ${REBIND_CAUTION} Prefer conditional forwarding above.`,
		},
		{
			title: "Allow private answers for the zone (DNS rebind protection)",
			body: `Many routers drop DNS answers that point to a private address. If Verify says so, add ${ctx.zone} to the router's rebind protection exceptions (sometimes called "DNS rebind protection", "Stop DNS rebind" or "domain whitelist").`,
			values: [{ label: "Exception", value: ctx.zone }],
			caution: null,
		},
		{
			title: "Verify",
			body: "Press Verify under LAN mode. The router path check should pass.",
			values: [],
			caution: null,
		},
	];
}

/** The steps for a router, filled with this host's zone, LAN address and the router's address. */
export function routerGuide(kind: RouterKind, ctx: GuideContext): GuideStep[] {
	return kind === "unifi" ? unifi(ctx) : generic(ctx);
}
