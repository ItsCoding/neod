import { describe, expect, it } from "vitest";
import {
	ACCESS_PRESETS,
	APP_IDS,
	type AppId,
	applyPreset,
	NETWORKS,
	type Network,
	type Policy,
	PRESET,
	PRESET_IDS,
	type PresetId,
	presetOf,
	SIGNIN_DEFAULTS,
	summarize,
} from "./index.js";

/** A policy of the owner's own: a stricter home network, an extra range, and nothing like any preset elsewhere. */
function own(): Policy {
	const policy = structuredClone(PRESET);
	policy.extraLan = ["10.9.0.0/16"];
	policy.signin.lan = {
		allowed: true,
		newDevices: "cli",
		idleMinutes: 5,
		maxHours: 1,
		passkeyOnly: false,
	};
	for (const app of APP_IDS) policy.levels[app].tailscale = "hidden";
	return policy;
}

const column = (policy: Policy, network: Network) =>
	Object.fromEntries(
		APP_IDS.map((app) => [app, policy.levels[app][network][0]]),
	) as Record<AppId, "f" | "v" | "h">;

const all = (level: "f" | "v" | "h") =>
	Object.fromEntries(APP_IDS.map((app) => [app, level]));

/** The recommended columns, spelled out: a change of either is a change of what a card does. */
const TAILSCALE = {
	...all("f"),
	docker: "v",
	machines: "v",
	publishing: "v",
	settings: "v",
};
const INTERNET_OFF = { ...all("h"), files: "f", drop: "f" };

describe("the access presets", () => {
	it("are two", () => {
		expect(PRESET_IDS).toEqual(["home", "home-tailscale"]);
		expect(Object.keys(ACCESS_PRESETS)).toEqual([...PRESET_IDS]);
	});

	it.each([
		["home", all("h"), all("h"), false, false],
		["home-tailscale", TAILSCALE, INTERNET_OFF, true, false],
	] as const)(
		"%s writes exactly its table",
		(id, tailscale, internet, ts, out) => {
			const policy = applyPreset(own(), id);
			expect(column(policy, "lan")).toEqual(all("f"));
			expect(column(policy, "tailscale")).toEqual(tailscale);
			expect(column(policy, "internet")).toEqual(internet);
			expect(policy.signin.tailscale.allowed).toBe(ts);
			expect(policy.signin.internet.allowed).toBe(out);
		},
	);

	it("keeps the recommended sign-in rules on Tailscale", () => {
		expect(applyPreset(own(), "home-tailscale").signin.tailscale).toEqual(
			SIGNIN_DEFAULTS.tailscale,
		);
	});

	it.each(PRESET_IDS)(
		"%s never touches the home network's sign-in rule or the extra ranges",
		(id) => {
			const before = own();
			const after = applyPreset(before, id);
			expect(after.signin.lan).toEqual(before.signin.lan);
			expect(after.extraLan).toEqual(before.extraLan);
			// and what it was given is not changed
			expect(before).toEqual(own());
		},
	);

	// The recommended policy keeps these two at full in its Internet column, where no browser may sign in.
	const KNOWN_FULL: Partial<Record<PresetId, readonly AppId[]>> = {
		"home-tailscale": ["files", "drop"],
	};

	it.each(PRESET_IDS)(
		"%s has no app at full from the Internet but the known ones, and lets no browser in from there",
		(id) => {
			const policy = applyPreset(own(), id);
			expect(
				APP_IDS.filter((app) => policy.levels[app].internet === "full"),
			).toEqual(KNOWN_FULL[id] ?? []);
			expect(policy.signin.internet.allowed).toBe(false);
		},
	);

	it.each(PRESET_IDS)(
		"%s names a level for every app on every network",
		(id) => {
			const { levels } = ACCESS_PRESETS[id];
			expect(Object.keys(levels).sort()).toEqual([...APP_IDS].sort());
			for (const app of APP_IDS)
				for (const network of NETWORKS)
					expect(["hidden", "view", "full"]).toContain(levels[app][network]);
		},
	);

	it("is known again from the policy it made, whatever the home network's rule and the ranges are", () => {
		for (const id of PRESET_IDS)
			expect(presetOf(applyPreset(own(), id))).toBe(id);
		expect(presetOf(PRESET)).toBe("home-tailscale");
		expect(presetOf(own())).toBe("custom");
	});

	it("does not mind what a rule says that is switched off", () => {
		const policy = applyPreset(own(), "home-tailscale");
		policy.signin.internet = { ...policy.signin.internet, maxHours: 3 };
		expect(presetOf(policy)).toBe("home-tailscale");
		policy.signin.internet.allowed = true;
		expect(presetOf(policy)).toBe("custom");
	});

	it.each<[PresetId, (policy: Policy) => void]>([
		[
			"home-tailscale",
			(p) => {
				p.levels.files.internet = "view";
			},
		],
		[
			"home",
			(p) => {
				p.signin.tailscale.allowed = true;
			},
		],
		[
			"home-tailscale",
			(p) => {
				p.signin.tailscale.idleMinutes = null;
			},
		],
	])("reads as custom once %s is edited", (id, edit) => {
		const policy = applyPreset(own(), id);
		edit(policy);
		expect(presetOf(policy)).toBe("custom");
	});
});

describe("summarize", () => {
	it("counts the cells of one network", () => {
		const policy = applyPreset(own(), "home-tailscale");
		expect(summarize(policy, "lan")).toBe(
			`All ${APP_IDS.length} apps in full.`,
		);
		expect(summarize(policy, "tailscale")).toBe(
			`${APP_IDS.length - 4} apps in full, 4 view only. Settings can only be viewed.`,
		);
	});

	it("says that sign-in is off, and that API tokens go by the levels all the same", () => {
		// the recommended policy: Files and Drop are full from the Internet, where no browser may sign in
		expect(summarize(PRESET, "internet")).toBe(
			"Sign-in is off for browsers; API tokens still follow the app levels.",
		);
	});

	it("says that sign-in is off and every app is hidden", () => {
		const policy = applyPreset(own(), "home");
		for (const network of ["tailscale", "internet"] as const)
			expect(summarize(policy, network)).toBe(
				"Sign-in is off and every app is hidden.",
			);
		// the home network always signs in
		policy.signin.lan.allowed = false;
		expect(summarize(policy, "lan")).toBe(
			`All ${APP_IDS.length} apps in full.`,
		);
	});

	it("names a passkey only rule only while a passkey works", () => {
		const policy = applyPreset(own(), "home-tailscale");
		policy.signin.tailscale.passkeyOnly = true;
		const counts = `${APP_IDS.length - 4} apps in full, 4 view only. Settings can only be viewed.`;
		expect(summarize(policy, "tailscale")).toBe(
			`Passkey only, or password and code while no passkey works. ${counts}`,
		);
		expect(summarize(policy, "tailscale", { passkeyWorks: false })).toBe(
			counts,
		);
	});

	it("counts hidden apps, one app in the singular, and says when Settings are not there", () => {
		const policy = applyPreset(own(), "home-tailscale");
		for (const app of APP_IDS) policy.levels[app].tailscale = "hidden";
		policy.levels.files.tailscale = "full";
		expect(summarize(policy, "tailscale")).toBe(
			`1 app in full, ${APP_IDS.length - 1} hidden. Settings are not available.`,
		);
	});
});
