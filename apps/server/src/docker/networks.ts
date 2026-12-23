import type { BoxedDocker, DockerDriver, NetworkRecord } from "@neo/host";
import {
	cidrOverlaps,
	DOCKER_PROXY_NETWORK,
	DockerNetwork,
	NeoError,
	type NetworkCreateInput,
	type ShownRows,
	type StackName,
	shownRows,
} from "@neo/shared";

/** Networks Docker or neo own: they cannot be removed in the panel. */
const SYSTEM = new Set(["bridge", "host", "none", DOCKER_PROXY_NETWORK]);

const viewOf = (n: NetworkRecord): DockerNetwork => ({
	id: n.id,
	name: n.name,
	driver: n.driver,
	subnet: n.subnets[0]?.subnet ?? null,
	gateway: n.subnets[0]?.gateway ?? null,
	internal: n.internal,
	stack: (n.labels["com.docker.compose.project"] ?? null) as StackName | null,
	containers: n.containers.length,
	system: SYSTEM.has(n.name),
	neoManaged: n.labels["dev.neo.managed"] === "1",
});

/** Networks: list with the system flags, create with an overlap check against every existing network, remove. */
export class NetworkService {
	constructor(
		private readonly docker: DockerDriver,
		private readonly boxes?: BoxedDocker,
		private readonly shown: ShownRows = shownRows(() => {}),
	) {}

	/** This server's networks; with `boxes`, those of the other boxes after them (which are only shown). */
	async list(o: { boxes?: boolean } = {}): Promise<DockerNetwork[]> {
		const [here, away] = await Promise.all([
			this.docker.networks(),
			(o.boxes ? this.boxes?.remote.networks() : undefined) ?? [],
		]);
		const byName = (a: DockerNetwork, b: DockerNetwork) =>
			a.name.localeCompare(b.name);
		return this.shown("networks", DockerNetwork, [
			...here.map(viewOf).sort(byName),
			...away
				.map(
					(n): DockerNetwork => ({
						...viewOf(n),
						box: n.box,
						offline: n.offline,
						...(n.seenAt === null ? {} : { seenAt: n.seenAt }),
					}),
				)
				.sort(byName),
		]);
	}

	async create(input: NetworkCreateInput): Promise<void> {
		const existing: NetworkRecord[] = await this.docker.networks();
		if (existing.some((n) => n.name === input.name))
			throw new NeoError(
				"CONFLICT",
				`A network named ${input.name} exists already`,
			);
		if (input.subnet) {
			const subnet = input.subnet;
			const clash = existing.find((n) =>
				n.subnets.some((s) => cidrOverlaps(subnet, s.subnet)),
			);
			if (clash)
				throw new NeoError(
					"CONFLICT",
					`${subnet} overlaps the network ${clash.name}`,
				);
		}
		await this.docker.createNetwork({
			name: input.name,
			...(input.subnet ? { subnet: input.subnet } : {}),
			internal: input.internal,
			labels: { "dev.neo.managed": "1" },
		});
	}

	async remove(name: string): Promise<void> {
		if (SYSTEM.has(name))
			throw new NeoError(
				"CONFLICT",
				`${name} is a system network and cannot be removed`,
			);
		const network = (await this.docker.networks()).find((n) => n.name === name);
		if (!network) throw new NeoError("NOT_FOUND", "No such network");
		if (network.containers.length > 0)
			throw new NeoError(
				"CONFLICT",
				`${name} is used by ${network.containers.length} container${network.containers.length === 1 ? "" : "s"}`,
			);
		await this.docker.removeNetwork(name);
	}
}
