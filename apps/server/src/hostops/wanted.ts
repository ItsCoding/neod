import type { BoxView, DnsMode, OpsServiceId } from "@neo/shared";

// Whether a service should run at all. systemd cannot say: the installer enables the units of features that nobody has set up yet, and
// switching one off leaves its unit enabled. So the features are asked. `true` it should run, `false` it should not, `null` nobody
// can say; only the first makes a service at rest a fault.

export type Wanted = boolean | null;

export interface WantedParts {
	dns?: { wanted(mode: DnsMode): Wanted };
	cloudflare?: { tunnelWanted(): Wanted };
	/** Why nothing may use Docker now: its images are moved, or their disk is away, which Home says itself. */
	dockerHeld(): string | null;
}

/** The services of this server. Every one is here, or the build fails; one whose feature is off has no row anyway. */
export function wantedHere(p: WantedParts): (service: OpsServiceId) => Wanted {
	const docker = () => (p.dockerHeld() === null ? true : null);
	const rows: Record<OpsServiceId, () => Wanted> = {
		neo: () => true,
		helper: () => true,
		caddy: () => true,
		"dns-lan": () => p.dns?.wanted("lan") ?? null,
		"dns-ts": () => p.dns?.wanted("tailscale") ?? null,
		cloudflared: () => p.cloudflare?.tunnelWanted() ?? null,
		// installed for whoever wants it; neod neither sets it up nor switches it off
		tailscaled: () => null,
		files: () => true,
		drop: () => true,
		"signin-public": () => true,
		memory: () => true,
		link: () => null,
		docker,
		libvirt: () => true,
		"docker-firewall": docker,
	};
	return (service) => rows[service]();
}

/** The services of a box, by what it says of itself. */
export function wantedOn(
	box: Pick<BoxView, "docker">,
	service: OpsServiceId,
): Wanted {
	switch (service) {
		case "helper":
		case "libvirt":
			return true;
		case "docker":
		case "docker-firewall":
			// absent: a box without Docker by choice, or one that has not said yet
			return box.docker === undefined ? null : true;
		default:
			return null;
	}
}
