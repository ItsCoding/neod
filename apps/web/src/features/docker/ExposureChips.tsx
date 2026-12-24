import type { Stack } from "@neo/shared";
import { Icon } from "@/components/icons";
import { hostOf } from "@/features/docker/format";

/**
 * How a stack can be reached: public tunnel names, its internal gateway name, a direct LAN port. A stack that is
 * published nowhere says so ("Not published"). `Stack` carries the hostnames as plain strings, so a public name is
 * drawn with the globe; the Access shield needs `Exposure` (Publishing tab) and is shown there.
 */
export function ExposureChips({
	stack,
	limit,
	address,
}: {
	stack: Pick<
		Stack,
		"internalUrl" | "publicHostnames" | "directPort" | "directPending"
	>;
	/** The LAN address of the other box a stack is on: its direct port is there, not on this server. */
	address?: string | undefined;
	/** Show at most this many chips and a "+n" for the rest (phone cards). */
	limit?: number;
}) {
	type Chip = {
		key: string;
		cls: string;
		icon: "globe" | "lock" | "network";
		text: string;
		href?: string;
		tip: string;
	};
	const chips: Chip[] = [
		...stack.publicHostnames.map(
			(host): Chip => ({
				key: `pub:${host}`,
				cls: "is-public",
				icon: "globe",
				text: host,
				href: `https://${host}`,
				tip: "Public address through the Cloudflare Tunnel",
			}),
		),
		...(stack.internalUrl
			? [
					{
						key: "internal",
						cls: "is-lan-name",
						icon: "lock" as const,
						text: hostOf(stack.internalUrl),
						href: stack.internalUrl,
						tip: "Internal address (Tailscale and LAN devices)",
					},
				]
			: []),
		...(stack.directPort
			? [
					{
						key: "direct",
						cls: "is-lan-name",
						icon: "network" as const,
						text: `${address ? `${address}:${stack.directPort}` : stack.directPort}${stack.directPending ? " (next deploy)" : ""}`,
						tip: stack.directPending
							? "Direct port on the LAN: opens with the next deploy"
							: "Direct port on the LAN",
					},
				]
			: []),
	];
	if (chips.length === 0) {
		return (
			<div className="dkr-urls">
				<span className="dkr-url is-lan" title="Not published anywhere">
					<Icon name="network" size="sm" />
					<span>Not published</span>
				</span>
			</div>
		);
	}
	const shown = limit ? chips.slice(0, limit) : chips;
	const rest = chips.length - shown.length;
	return (
		<div className="dkr-urls">
			{shown.map((c) => {
				const inner = (
					<>
						<Icon name={c.icon} size="sm" />
						<span>{c.text}</span>
					</>
				);
				return c.href ? (
					<a
						key={c.key}
						className={`dkr-url ${c.cls}`}
						href={c.href}
						target="_blank"
						rel="noopener noreferrer"
						title={c.tip}
					>
						{inner}
					</a>
				) : (
					<span key={c.key} className={`dkr-url ${c.cls}`} title={c.tip}>
						{inner}
					</span>
				);
			})}
			{rest > 0 ? <span className="dkr-url is-lan">+{rest}</span> : null}
		</div>
	);
}
