// What `docker inspect` says about a compose app (deployed by Coolify) before and after it is deployed again, in the lines of the
// remote scripts (`INSPECT_TEMPLATE`). Every name is made up. A redeploy makes new containers, and every unnamed volume (a `VOLUME`
// of an image, or a compose volume without a name) gets a new 64 hex name; named volumes and bind mounts stay.

export const APP = "k4n9x2v7q1w8e5r3t6y0u2i4";
export const DOCKER = "/var/lib/docker/volumes";

/** A random volume name as Docker makes them. */
export const anon = (seed: string): string => seed.repeat(64).slice(0, 64);

export const mountpointOf = (volume: string): string =>
	`${DOCKER}/${volume}/_data`;

export type Mount =
	{ volume: string; at: string } | { bind: string; at: string };

export interface Box {
	service: string;
	mounts: Mount[];
	/** The container's name; `<app>-<service>-<deploy>` when left out. */
	name?: string;
	running?: boolean;
	image?: string;
	/** Docker would not inspect it: only what `docker ps` says. */
	partial?: boolean;
}

const rawMounts = (mounts: Mount[]) =>
	mounts.map((m) =>
		"volume" in m
			? {
					Type: "volume",
					Name: m.volume,
					Source: mountpointOf(m.volume),
					Destination: m.at,
					Driver: "local",
					Mode: "z",
					RW: true,
					Propagation: "",
				}
			: {
					Type: "bind",
					Source: m.bind,
					Destination: m.at,
					Mode: "rw",
					RW: true,
					Propagation: "rprivate",
				},
	);

/** The inspect lines of the app's containers. */
export function inspectLines(boxes: Box[], deploy = "1"): string {
	return boxes
		.map((b, i) =>
			JSON.stringify({
				id: `${deploy}${i}`.padEnd(64, "0"),
				name: `/${b.name ?? `${b.service}-${APP}-${deploy}`}`,
				image: b.image ?? "example.com/app:1",
				running: b.running ?? true,
				project: APP,
				service: b.service,
				workdir: `/artifacts/${deploy}`,
				coolifyManaged: "true",
				coolifyProject: "home",
				coolifyResource: "app",
				coolifyEnvironment: "production",
				coolifyType: "application",
				...(b.partial
					? { partial: true }
					: {
							mounts: rawMounts(b.mounts),
							ports: {},
							envKeys: ["PATH"],
						}),
			}),
		)
		.join("\n");
}

/** A container that Compose did not start (`docker run`), as Coolify's one-container apps are. */
export function standaloneLine(
	name: string,
	mounts: Mount[],
	over: { running?: boolean; image?: string; envKeys?: string[] } = {},
): string {
	return JSON.stringify({
		id: name
			.replace(/[^a-z0-9]/g, "")
			.padEnd(64, "0")
			.slice(-64),
		name: `/${name}`,
		image: over.image ?? "example.com/tool:1",
		running: over.running ?? true,
		project: null,
		service: null,
		workdir: null,
		coolifyManaged: "true",
		coolifyProject: "home",
		coolifyResource: "tool",
		coolifyEnvironment: "production",
		coolifyType: "application",
		mounts: rawMounts(mounts),
		ports: {},
		envKeys: over.envKeys ?? ["PATH"],
	});
}
