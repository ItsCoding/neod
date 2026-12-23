import { readFileSync } from "node:fs";
import { hostname, release, uptime } from "node:os";
import { LookStore } from "../look/store.js";
import { authedProcedure, router } from "../trpc.js";

function osName(): string {
	try {
		const line = readFileSync("/etc/os-release", "utf8")
			.split("\n")
			.find((l) => l.startsWith("PRETTY_NAME="));
		const name = line?.slice("PRETTY_NAME=".length).replace(/^"|"$/g, "");
		if (name) return name;
	} catch {
		// Not Linux, or not readable.
	}
	return process.platform;
}

export const hostRouter = router({
	/**
	 * Who this server is, the zone its times are shown in, and what is running: the kernel release, the uptime in
	 * seconds and the neo version. Plain facts only; nothing here is a secret.
	 */
	info: authedProcedure.query(({ ctx }) => {
		// what the owner named this server (Settings > Boxes); the network name stays `hostname`
		const { name } = new LookStore(ctx.deps.db).local();
		return {
			hostname: hostname(),
			...(name ? { name } : {}),
			os: osName(),
			kernel: release(),
			uptimeSeconds: Math.floor(uptime()),
			neoVersion: ctx.deps.config.version,
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		};
	}),
});
