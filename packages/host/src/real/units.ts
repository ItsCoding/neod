import { NeoError, plainLine } from "@neo/shared";
import { execFileResult } from "../exec.js";
import type { RealUnitsOptions, UnitControl } from "../ports.js";

/**
 * The one list of units neo may restart: Caddy, the two dnsmasq instances and cloudflared. The polkit rule
 * (install/polkit/51-neo-gateway.rules) names the same list; a unit test keeps the two equal. Phase 3 added
 * `neo-cloudflared.service` here and in the rule (3.12). neo Drop added `neo-drop-files.service`, the confined process that does
 * every Drop file operation: neo restarts it when the Drop folders change (apps/server/src/drop/files/target.ts).
 */
export const GATEWAY_UNITS = [
	"neo-caddy.service",
	"neo-dns-ts.service",
	"neo-dns-lan.service",
	"neo-cloudflared.service",
	"neo-drop-files.service",
] as const;
export type NeoUnit = (typeof GATEWAY_UNITS)[number];

const isGatewayUnit = (unit: string): unit is NeoUnit =>
	(GATEWAY_UNITS as readonly string[]).includes(unit);

const DEFAULT_SYSTEMCTL = "/usr/bin/systemctl";
const TIMEOUT_MS = 60_000;

const oneLine = plainLine;

/**
 * `systemctl start|stop|restart <unit>` for the gateway's units, through an argv (never a shell) with
 * `--no-ask-password`, so a missing polkit grant is an answer and not a hang. Any other unit name is refused before
 * systemctl runs.
 */
export function createRealUnits(opts: RealUnitsOptions = {}): UnitControl {
	const exec = opts.exec ?? execFileResult;
	const systemctl = opts.systemctl ?? DEFAULT_SYSTEMCTL;

	const checked = (unit: string): NeoUnit => {
		if (!isGatewayUnit(unit))
			throw new NeoError("INVALID", "That is not a unit neod may control");
		return unit;
	};

	const verb =
		(name: "start" | "stop" | "restart") =>
		async (unit: NeoUnit): Promise<void> => {
			const result = await exec(
				systemctl,
				["--no-ask-password", name, checked(unit)],
				{ timeoutMs: TIMEOUT_MS },
			);
			if (result.code !== 0)
				throw new NeoError(
					"UNAVAILABLE",
					`Could not ${name} ${unit}: ${oneLine(result.stderr) || `exit ${result.code}`}`,
				);
		};

	return {
		start: verb("start"),
		stop: verb("stop"),
		restart: verb("restart"),
		async isActive(unit) {
			const result = await exec(
				systemctl,
				["--no-ask-password", "is-active", checked(unit)],
				{ timeoutMs: 10_000 },
			);
			return result.code === 0 && result.stdout.trim() === "active";
		},
	};
}
