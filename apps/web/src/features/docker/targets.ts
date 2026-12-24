import type { ComposeService } from "@neo/shared";

export type ServiceTarget = { service: string; port: number };

/** The ports a stack's services listen on (published in the compose file or exposed): the targets of a name. */
export function serviceTargets(
	services: Pick<ComposeService, "name" | "ports" | "exposes">[],
): ServiceTarget[] {
	const out: ServiceTarget[] = [];
	for (const s of services) {
		const ports = new Set([...s.ports.map((p) => p.container), ...s.exposes]);
		for (const port of [...ports].sort((a, b) => a - b))
			out.push({ service: s.name, port });
	}
	return out;
}

export const targetValue = (t: ServiceTarget) => `${t.service}:${t.port}`;

/**
 * Ports that only databases listen on: such a port is not proposed for the LAN while there is another, and starts off.
 * Not 8086 and 8123: they are the web pages of InfluxDB and of Home Assistant.
 */
const DATABASE_PORTS = new Set([
	1433, 1521, 2379, 3306, 5432, 5984, 6379, 7687, 9042, 9200, 11211, 26257,
	27017,
]);
/** Ports that are a database's in its own image only: ClickHouse's HTTP and native ports, InfluxDB 1's API. */
const IMAGE_DATABASE_PORTS: [image: RegExp, ports: number[]][] = [
	[/clickhouse/i, [8123, 9000]],
	[/(^|\/)influxdb:1(\.|-|$)/, [8086]],
];
export function isDatabasePort(
	{ service, port }: ServiceTarget,
	services: Pick<ComposeService, "name" | "image">[],
) {
	const image = services.find((s) => s.name === service)?.image ?? "";
	return (
		DATABASE_PORTS.has(port) ||
		IMAGE_DATABASE_PORTS.some(
			([of, ports]) => ports.includes(port) && of.test(image),
		)
	);
}
