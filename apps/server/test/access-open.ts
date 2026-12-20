import { APP_IDS, type Policy, SIGNIN_DEFAULTS } from "../src/access/policy.js";
import type { Db } from "../src/db/open.js";
import { setting } from "../src/db/schema.js";

/**
 * For tests of something else (the transport rule of a terminal socket from a LAN or Tailscale peer, a request through the tunnel):
 * stores a policy that is `full` for every app on every network, so the network access policy stays out of the way. It writes the
 * setting directly, without the audit row `writePolicy` adds. Tests of the policy itself never use it.
 */
export function openAccess(db: Db): void {
	const full: Policy = {
		levels: Object.fromEntries(
			APP_IDS.map((app) => [
				app,
				{ lan: "full", tailscale: "full", internet: "full" },
			]),
		) as Policy["levels"],
		extraLan: [],
		signin: {
			...structuredClone(SIGNIN_DEFAULTS),
			// a session may live on every network (a test moves between them), under the usual limits
			internet: {
				allowed: true,
				newDevices: "cli",
				idleMinutes: 10,
				maxHours: 12,
				passkeyOnly: false,
			},
		},
	};
	db.insert(setting)
		.values({ key: "access.policy", value: full, updatedAt: 0 })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: full, updatedAt: 0 },
		})
		.run();
}
