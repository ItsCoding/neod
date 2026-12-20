import clsx from "clsx";
import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";

export type StatusKind =
	"running" | "stopped" | "warn" | "error" | "info" | "neutral";

/** Coloured dot; `error` pulses. */
export function StatusDot({
	kind = "running",
	large,
}: {
	kind?: StatusKind;
	large?: boolean;
}) {
	return (
		<i
			className={clsx("dot", `dot-${kind}`, large && "dot-lg")}
			aria-hidden="true"
		/>
	);
}

/** Dot plus text; the text colour follows the kind. */
export function Status({
	kind,
	icon,
	children,
}: {
	kind: StatusKind;
	/** Instead of the dot: a sleeping stack shows a moon. */
	icon?: IconName | undefined;
	children: ReactNode;
}) {
	return (
		<span className={clsx("status", `status-${kind}`)}>
			{icon ? <Icon name={icon} size="sm" /> : <StatusDot kind={kind} />}
			{children}
		</span>
	);
}
