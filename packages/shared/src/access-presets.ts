// The presets of Access by network: two starting points for the whole table. A preset writes the level of every app and the
// sign-in rules of Tailscale and the Internet. It never writes the home network's sign-in rule or the extra LAN ranges: both
// are read live, so writing them could end the owner's own session or loosen a stricter rule.

import {
	APP_IDS,
	type AppId,
	type Level,
	NETWORKS,
	type Network,
	type Policy,
	PRESET,
	SIGNIN_DEFAULTS,
	type SignInRule,
} from "./access.js";

export const PRESET_IDS = ["home", "home-tailscale"] as const;
export type PresetId = (typeof PRESET_IDS)[number];

export interface AccessPreset {
	label: string;
	tagline: string;
	levels: Policy["levels"];
	signin: { tailscale: SignInRule; internet: SignInRule };
}

const off = (rule: SignInRule): SignInRule => ({ ...rule, allowed: false });

const levelsOf = (
	cells: (app: AppId) => Record<Network, Level>,
): Policy["levels"] =>
	Object.fromEntries(
		APP_IDS.map((app) => [app, cells(app)]),
	) as Policy["levels"];

export const ACCESS_PRESETS: Record<PresetId, AccessPreset> = {
	home: {
		label: "Home only",
		tagline: "Only devices on your home network.",
		levels: levelsOf(() => ({
			lan: "full",
			tailscale: "hidden",
			internet: "hidden",
		})),
		signin: {
			tailscale: off(SIGNIN_DEFAULTS.tailscale),
			internet: SIGNIN_DEFAULTS.internet,
		},
	},
	"home-tailscale": {
		label: "Home + Tailscale",
		tagline:
			"At home, and on your own devices through Tailscale. Settings can only be changed at home.",
		levels: PRESET.levels,
		signin: {
			tailscale: SIGNIN_DEFAULTS.tailscale,
			internet: SIGNIN_DEFAULTS.internet,
		},
	},
};

/** The policy with a preset in it: the home network's sign-in rule and the extra ranges are the policy's own. */
export function applyPreset(policy: Policy, id: PresetId): Policy {
	const preset = ACCESS_PRESETS[id];
	return {
		levels: structuredClone(preset.levels),
		extraLan: [...policy.extraLan],
		signin: {
			lan: { ...policy.signin.lan },
			tailscale: { ...preset.signin.tailscale },
			internet: { ...preset.signin.internet },
		},
	};
}

/** Of a rule that is switched off nothing else counts. */
const sameRule = (rule: SignInRule, preset: SignInRule): boolean =>
	preset.allowed
		? rule.allowed &&
			rule.newDevices === preset.newDevices &&
			rule.idleMinutes === preset.idleMinutes &&
			rule.maxHours === preset.maxHours &&
			rule.passkeyOnly === preset.passkeyOnly
		: !rule.allowed;

/** The preset a policy is, or "custom". The home network's sign-in rule and the extra ranges do not count. */
export function presetOf(policy: Policy): PresetId | "custom" {
	const found = PRESET_IDS.find((id) => {
		const preset = ACCESS_PRESETS[id];
		return (
			APP_IDS.every((app) =>
				NETWORKS.every(
					(network) =>
						policy.levels[app][network] === preset.levels[app][network],
				),
			) &&
			sameRule(policy.signin.tailscale, preset.signin.tailscale) &&
			sameRule(policy.signin.internet, preset.signin.internet)
		);
	});
	return found ?? "custom";
}

/** What one network gets under a policy, in a sentence or three. */
export function summarize(
	policy: Policy,
	network: Network,
	options: { passkeyWorks?: boolean } = {},
): string {
	const rule = policy.signin[network];
	const count = (level: Level) =>
		APP_IDS.filter((app) => policy.levels[app][network] === level).length;
	const full = count("full");
	const view = count("view");
	const hidden = count("hidden");
	// (the home network always signs in) An API token does not sign in: the levels are all that holds for it.
	if (network !== "lan" && !rule.allowed)
		return hidden === APP_IDS.length
			? "Sign-in is off and every app is hidden."
			: "Sign-in is off for browsers; API tokens still follow the app levels.";
	const apps = (n: number) => (n === 1 ? "1 app" : `${n} apps`);
	const parts: string[] = [];
	if (full === APP_IDS.length) parts.push(`All ${full} apps in full`);
	else {
		if (full > 0) parts.push(`${apps(full)} in full`);
		if (view > 0)
			parts.push(`${parts.length === 0 ? apps(view) : view} view only`);
		if (hidden > 0)
			parts.push(`${parts.length === 0 ? apps(hidden) : hidden} hidden`);
	}
	const sentences = [`${parts.join(", ")}.`];
	if (network !== "lan" && rule.passkeyOnly && options.passkeyWorks !== false)
		sentences.unshift(
			"Passkey only, or password and code while no passkey works.",
		);
	const settings = policy.levels.settings[network];
	if (settings === "view") sentences.push("Settings can only be viewed.");
	if (settings === "hidden") sentences.push("Settings are not available.");
	return sentences.join(" ");
}
