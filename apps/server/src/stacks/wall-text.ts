import type { WallOffReason } from "@neo/host";

/** Why this server does not limit what Compose may open, for the deploy log, Home and `neo docker wall-check`. */
export function wallReason(why: WallOffReason): string {
	switch (why) {
		case "off":
			return "it is switched off (NEO_COMPOSE_WALL=off in /etc/neo/neo.env)";
		case "no-tool":
			return "the program setpriv (package util-linux) is not installed";
		case "old-tool":
			return "setpriv here is too old: it takes util-linux 2.40 or newer";
		case "sandbox":
			return "the unit neod runs in does not allow it (run the installer again to bring the unit up to date)";
		case "kernel":
			return "this server's kernel has no Landlock, or it is switched off at boot";
		case "no-effect":
			return "the limit was set and limited nothing";
		case "failed":
			return "setpriv could not set it up";
	}
}
