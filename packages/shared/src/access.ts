// What the panel lets a session do depends on the network it comes from (docs/superpowers/specs/2026-12-01-network-access-policy-design.md).
// The data the server enforces and the web shows lives here once: the networks, the apps, the levels, the preset and the sentences.

/** Where a request comes from, as far as the panel's policy is concerned. */
export type Network = "lan" | "tailscale" | "internet";

export const NETWORKS: readonly Network[] = ["lan", "tailscale", "internet"];

/** The apps a policy speaks about. Fixed in code; `auth`, `totp.status`, `health`, desktop layout and `access.mine` are always open. */
export const APP_IDS = [
	"hostTerminal",
	"shells",
	"files",
	"docker",
	"machines",
	"publishing",
	"settings",
	"activity",
	"network",
	"notes",
	"drop",
	"media",
	"assistant",
	"serviceApps",
	"memory",
] as const;
export type AppId = (typeof APP_IDS)[number];

export const LEVELS = ["hidden", "view", "full"] as const;
export type Level = (typeof LEVELS)[number];

/**
 * What lets in a browser the panel does not know yet, per network: the owner's approved devices and the power button or the
 * command (`device-button`), the button or the command (`button`), the devices or the command (`device-cli`), the command only
 * (`cli`), or nothing (`none`). It is the setting of the network the new browser is on.
 */
export const NEW_DEVICES = [
	"device-button",
	"button",
	"device-cli",
	"cli",
	"none",
] as const;
export type NewDevices = (typeof NEW_DEVICES)[number];

/** Whether the owner's approved devices may approve a new browser under this choice. */
export const offersDevices = (choice: NewDevices): boolean =>
	choice === "device-button" || choice === "device-cli";

/** What answers at the server under a choice that lets browsers in: the power button and the command, or the command only. */
export const atServer = (
	choice: Exclude<NewDevices, "none">,
): "button" | "cli" =>
	choice === "button" || choice === "device-button" ? "button" : "cli";

/**
 * The one rule for where an approved device may approve a new browser: the home network and Tailscale, also while Settings is
 * view only there, so this call is left out of "Changes need your LAN". From the internet, and from a network on which Settings
 * is hidden, one can only refuse. `settings` is the level of Settings and system on the network the device is on.
 */
export const mayApproveFrom = (network: Network, settings: Level): boolean =>
	(network === "lan" || network === "tailscale") && settings !== "hidden";

/** How a session on one network starts and ends (docs/superpowers/specs/2026-12-12-sign-in-per-network-design.md, section 1). */
export interface SignInRule {
	/** Signing in from this network at all. Always true on the LAN. */
	allowed: boolean;
	newDevices: NewDevices;
	/** Minutes without a request (the heartbeat counts) that end a session, 5 to 1440; null = stays open. */
	idleMinutes: number | null;
	/** Hours a session lives at most, 1 to 720. */
	maxHours: number;
	/** Password + code is refused here while a passkey works (docs/superpowers/specs/2026-12-13-passkeys-design.md, 3.1). Never true on the LAN. */
	passkeyOnly: boolean;
}
export type SignInRules = Record<Network, SignInRule>;

export const IDLE_MINUTES_MIN = 5;
export const IDLE_MINUTES_MAX = 1440;
export const MAX_HOURS_MIN = 1;
export const MAX_HOURS_MAX = 720;

/** The recommended sign-in rules: stricter the further from the LAN. */
export const SIGNIN_DEFAULTS: SignInRules = {
	lan: {
		allowed: true,
		newDevices: "device-button",
		idleMinutes: null,
		maxHours: 168,
		passkeyOnly: false,
	},
	tailscale: {
		allowed: true,
		newDevices: "cli",
		idleMinutes: 10,
		maxHours: 12,
		passkeyOnly: false,
	},
	internet: {
		allowed: false,
		newDevices: "none",
		idleMinutes: 10,
		maxHours: 12,
		passkeyOnly: false,
	},
};

export interface Policy {
	levels: Record<AppId, Record<Network, Level>>;
	/** CIDR ranges that count as the LAN besides loopback, link-local and the LAN's own network. */
	extraLan: string[];
	signin: SignInRules;
}

/** Most extra LAN ranges a policy may name. */
export const MAX_EXTRA_LAN = 16;

export const APP_LABELS: Record<AppId, string> = {
	hostTerminal: "Host terminal",
	shells: "Terminals and consoles",
	files: "Files",
	docker: "Docker",
	machines: "Virtual machines",
	publishing: "Publishing and names",
	settings: "Settings and system",
	activity: "Activity",
	network: "Network",
	notes: "Notes",
	drop: "Drop",
	media: "Media",
	assistant: "Assistant",
	serviceApps: "Desktop-only apps",
	memory: "Memory",
};

/** The network in a sentence ("… from Tailscale"). */
export const NETWORK_TEXT: Record<Network, string> = {
	lan: "your LAN",
	tailscale: "Tailscale",
	internet: "the Internet",
};

/** The network as the page's column and the "You are on" line name it. */
export const NETWORK_LABELS: Record<Network, string> = {
	lan: "LAN",
	tailscale: "Tailscale",
	internet: "Internet",
};

const row = (lan: Level, tailscale: Level, internet: Level) => ({
	lan,
	tailscale,
	internet,
});

/** The recommended preset (spec section 2). It applies until the owner saves a policy. */
export const PRESET: Policy = {
	levels: {
		hostTerminal: row("full", "full", "hidden"),
		shells: row("full", "full", "hidden"),
		files: row("full", "full", "full"),
		docker: row("full", "view", "hidden"),
		machines: row("full", "view", "hidden"),
		publishing: row("full", "view", "hidden"),
		settings: row("full", "view", "hidden"),
		activity: row("full", "full", "hidden"),
		network: row("full", "full", "hidden"),
		notes: row("full", "full", "hidden"),
		drop: row("full", "full", "full"),
		media: row("full", "full", "hidden"),
		assistant: row("full", "full", "hidden"),
		serviceApps: row("full", "full", "hidden"),
		memory: row("full", "full", "hidden"),
	},
	extraLan: [],
	signin: structuredClone(SIGNIN_DEFAULTS),
};

/** Why a save is refused that would take the policy away from the network it is made on; the page says it beforehand. */
export const lockedOutMessage = (network: Network): string =>
	`This would stop you from changing the policy from ${NETWORK_TEXT[network]}.`;

/**
 * What stands where a stored value is not given to the network that asks. It is never stored: a save that holds it is
 * turned down, so that a page cannot write the stand-in over the value it was not shown.
 */
export const WITHHELD = "(shown only with full access)";

/** Why a call is refused: the app is hidden, it is view only and this changes, or it is view only and this takes full. */
export type Reason = "hidden" | "view" | "full";

/** The sentence a refused call carries (FORBIDDEN). */
export function refusalMessage(
	app: AppId,
	network: Network,
	reason: Reason,
): string {
	const label = APP_LABELS[app];
	const where = NETWORK_TEXT[network];
	if (reason === "hidden") return `${label} is not available from ${where}.`;
	if (reason === "full")
		return `${label} is view only from ${where}. This takes full access.`;
	return `${label} is view only from ${where}. Changes need your LAN.`;
}

/** What a refusal sentence says, read back: the app, the network and why. Undefined for any other sentence. */
export function parseRefusal(
	message: string,
): { app: AppId; network: Network; reason: Reason } | undefined {
	for (const app of APP_IDS) {
		for (const network of NETWORKS) {
			for (const reason of ["hidden", "view", "full"] as const) {
				if (message === refusalMessage(app, network, reason))
					return { app, network, reason };
			}
		}
	}
	return undefined;
}
