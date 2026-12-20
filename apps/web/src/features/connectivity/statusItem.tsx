import type { BuiltinKey, ConnectivityStatus, TargetStatus } from "@neo/shared";
import { useMemo } from "react";
import type { MenuItem } from "@/components/ui/menu";
import { StatusDot } from "@/components/ui/status-dot";
import type { StatusItem } from "@/features/desktop/MenuBar";
import { latencyText, stateKind, stateText, uptimeText } from "./format";
import { useConnectivity } from "./queries";
import "./statusItem.css";

/** Where the Connectivity page of the Network app lives (the popover's last row opens it). */
export const CONNECTIVITY_HREF = "/network/connectivity";

const BUILTINS: { key: BuiltinKey; label: string }[] = [
	{ key: "tunnel", label: "Cloudflare tunnel" },
	{ key: "tailscale", label: "Tailscale" },
	{ key: "nas", label: "NAS" },
];

const INTERNET_WORDS = {
	up: "Online",
	down: "Offline",
	unknown: "Checking",
} as const;

function Row({
	kind,
	label,
	value,
}: {
	kind: Parameters<typeof StatusDot>[0]["kind"];
	label: string;
	value: string;
}) {
	return (
		<div className="mb-cn-row">
			<StatusDot kind={kind} />
			<span className="mb-cn-l">{label}</span>
			<span className="mb-cn-v">{value}</span>
		</div>
	);
}

/** The pure part: the menu bar item for a status (null while nothing is known). */
export function connectivityStatusItem(status: ConnectivityStatus): StatusItem {
	const { internet } = status;
	const services = BUILTINS.flatMap(({ key, label }) => {
		const target = status.targets.find((t) => t.builtin === key && t.enabled);
		return target ? [{ label, target }] : [];
	});
	const serviceDown = services.some(
		({ target }: { target: TargetStatus }) => target.state === "down",
	);
	const tone =
		internet.state === "down"
			? "bad"
			: serviceDown
				? "warn"
				: internet.state === "up"
					? "ok"
					: undefined;
	const menu: MenuItem[] = [
		{ heading: "Connectivity" },
		{
			node: (
				<Row
					kind={
						internet.state === "up"
							? "running"
							: internet.state === "down"
								? "error"
								: "neutral"
					}
					label="Internet"
					value={`${INTERNET_WORDS[internet.state]} · ${internet.up} of ${internet.total}`}
				/>
			),
		},
		...services.map(({ label, target }) => ({
			node: (
				<Row
					key={target.id}
					kind={stateKind(target)}
					label={label}
					value={
						target.state === "up" && target.latencyMs !== null
							? `${stateText(target)} · ${latencyText(target.latencyMs)}`
							: stateText(target)
					}
				/>
			),
		})),
		{ divider: true },
		{
			label: `Uptime today ${uptimeText(internet.uptime.h24)}`,
			icon: "network",
			href: CONNECTIVITY_HREF,
		},
	];
	return {
		id: "connectivity",
		// the label is what a screen reader hears: the dot's amber tone must be said too
		label: [
			`Internet ${INTERNET_WORDS[internet.state].toLowerCase()}`,
			...services
				.filter(({ target }) => target.state === "down")
				.map(({ label }) => `${label} down`),
		].join(", "),
		icon: "globe",
		tone,
		dot: true,
		menu,
	};
}

/** The menu bar's connectivity dot and popover: internet, tunnel, Tailscale and NAS. Null while the feature is off or unknown. */
export function useConnectivityStatusItem(): StatusItem | null {
	const { status } = useConnectivity();
	return useMemo(
		() => (status ? connectivityStatusItem(status) : null),
		[status],
	);
}
