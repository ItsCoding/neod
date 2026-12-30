import { join } from "node:path";
import type { ContainerRecord } from "@neo/host";
import type { ICloudImmich, ICloudImmichTarget } from "@neo/shared";
import { ICloudError } from "./paths.js";

// Immich on this host only. The NEO-DOCKER firewall keeps containers away from the LAN and the tailnet, but containers of
// this host may talk to each other: the worker joins a network of the Immich container. Immich reads the archive's
// `Photos` folder through a read-only volume the owner adds to its compose file.

const DEFAULT_MOUNT = "/external/icloud";

export const isImmich = (c: ContainerRecord): boolean =>
	/(^|\/)immich-server(:|@|$)/.test(c.image) || c.service === "immich-server";

/** Where the container sees `photos`, through one of its bind mounts. */
export function importPathOf(
	container: ContainerRecord,
	photos: string,
): string | null {
	const mount = (container.mounts ?? [])
		.filter(
			(m) =>
				m.type === "bind" &&
				(photos === m.source || photos.startsWith(`${m.source}/`)),
		)
		.sort((a, b) => b.source.length - a.source.length)[0];
	if (!mount) return null;
	return join(mount.target, photos.slice(mount.source.length));
}

export const volumeLine = (photos: string) =>
	`- "${photos}:${DEFAULT_MOUNT}:ro"`;

export const immichTargets = (
	containers: readonly ContainerRecord[],
	photos: string,
): ICloudImmichTarget[] =>
	containers.filter(isImmich).map((c) => ({
		container: c.name,
		image: c.image.slice(0, 300),
		importPath: importPathOf(c, photos),
		volumeLine: volumeLine(photos),
	}));

export interface ImmichEndpoint {
	url: string;
	/** The network to join; null: the container is on Docker's default bridge, where the worker is too. */
	joinNetwork: string | null;
	importPath: string;
}

const isOf = (
	c: ContainerRecord,
	chosen: Pick<ICloudImmich, "project" | "service">,
): boolean =>
	(c.project ?? null) === (chosen.project ?? null) &&
	(c.service ?? null) === (chosen.service ?? null);

/**
 * The container of the chosen Immich: the one of that name, and when its name does not fit (a power cut while Compose replaced it leaves
 * `<12 characters>_<name>`) the one container of the noted project and service. Two of them, or nothing noted: only the name counts. Who
 * gives it a key asks `immichEndpoint`, which looks at what it is.
 */
export function chosenImmich(
	containers: readonly ContainerRecord[],
	chosen: Pick<ICloudImmich, "container" | "project" | "service">,
): ContainerRecord | undefined {
	const named = containers.find((c) => c.name === chosen.container);
	if ((named && isOf(named, chosen)) || !chosen.project || !chosen.service)
		return named;
	const [one, ...more] = containers.filter((c) => isOf(c, chosen));
	return one && more.length === 0 ? one : named;
}

/** How the worker reaches the chosen Immich and what it calls the archive's photos. */
export function immichEndpoint(
	containers: readonly ContainerRecord[],
	chosen: ICloudImmich,
	photos: string,
): ImmichEndpoint {
	const container = chosenImmich(containers, chosen);
	if (container?.state !== "running")
		throw new ICloudError(
			"immich_unreachable",
			`The container ${chosen.container} is not running on this host.`,
		);
	// The key goes to this container: a name is not what was chosen. Another stack may have made a container of the same name
	// since (a container ID changes with every redeploy; the stack and service it belongs to do not).
	if (!isImmich(container) || !isOf(container, chosen))
		throw new ICloudError(
			"immich_unreachable",
			`The container ${chosen.container} is not the Immich server that was chosen. Choose it again in the iCloud settings.`,
		);
	const importPath = importPathOf(container, photos);
	if (importPath === null)
		throw new ICloudError(
			"immich_path",
			`Immich cannot see the archive. Add this volume to ${chosen.container} and redeploy it: ${volumeLine(photos)}`,
		);
	const networks = container.networks.filter(
		(n) => n.ip && n.name !== "host" && n.name !== "none",
	);
	// its own project network first: the shared proxy network holds every published app
	const network =
		networks.find((n) => n.name !== "neo-proxy" && n.name !== "bridge") ??
		networks.find((n) => n.name !== "bridge") ??
		networks[0];
	if (!network?.ip)
		throw new ICloudError(
			"immich_unreachable",
			`${chosen.container} has no network the worker can join (host networking is not supported).`,
		);
	return {
		url: `http://${network.ip}:${chosen.port}`,
		joinNetwork: network.name === "bridge" ? null : network.name,
		importPath,
	};
}
