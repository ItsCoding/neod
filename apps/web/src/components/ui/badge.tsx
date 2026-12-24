import type { Color } from "@neo/shared";
import clsx from "clsx";
import type { ReactNode } from "react";
import { colourMark } from "@/components/colour";
import { Icon, type IconName } from "@/components/icons";
import { useControllable } from "@/lib/hooks";
import { StatusDot, type StatusKind } from "./status-dot";

export type BadgeKind = StatusKind | "success" | "outline";

export function Badge({
	kind = "neutral",
	dot,
	icon,
	sq,
	className,
	children,
}: {
	kind?: BadgeKind;
	dot?: boolean;
	icon?: IconName;
	/** Small square corners. */
	sq?: boolean;
	className?: string;
	children: ReactNode;
}) {
	return (
		<span
			className={clsx("badge", `badge-${kind}`, sq && "badge-sq", className)}
		>
			{dot ? (
				<StatusDot
					kind={kind === "success" ? "running" : (kind as StatusKind)}
				/>
			) : null}
			{icon ? <Icon name={icon} size="xs" /> : null}
			{children}
		</span>
	);
}

/** Filter chip. `onClick` toggles; `onRemove` turns it into a removable tag. */
export function Chip({
	pressed,
	count,
	icon,
	color,
	onClick,
	onRemove,
	children,
}: {
	pressed?: boolean;
	count?: number | string;
	icon?: IconName;
	/** A box's colour: a dot in front of the name (the filter by box of the Machines list). */
	color?: Color;
	onClick?: () => void;
	onRemove?: () => void;
	children: string;
}) {
	const inner = (
		<>
			{color ? <span className="bx-dot" aria-hidden="true" /> : null}
			{icon ? <Icon name={icon} size="sm" /> : null}
			{children}
			{count !== undefined ? <em>{count}</em> : null}
		</>
	);
	if (onRemove) {
		// A button inside a button is invalid, so the removable chip is a span with its own remove button.
		return (
			<span className="chip" {...colourMark(color)}>
				{inner}
				<button
					type="button"
					className="chip-x"
					aria-label={`Remove ${children}`}
					onClick={onRemove}
				>
					<Icon name="x" size="xs" />
				</button>
			</span>
		);
	}
	return (
		<button
			type="button"
			className="chip"
			{...colourMark(color)}
			aria-pressed={pressed ?? false}
			onClick={onClick}
		>
			{inner}
		</button>
	);
}

/** Single-select chip group. */
export function Chips({
	options,
	value,
	defaultValue,
	onValueChange,
	scroll,
	label = "Filter",
}: {
	options: { value: string; label: string; count?: number }[];
	value?: string;
	defaultValue?: string;
	onValueChange?: (value: string) => void;
	scroll?: boolean;
	label?: string;
}) {
	const [current, set] = useControllable(
		value,
		defaultValue ?? options[0]?.value ?? "",
		onValueChange,
	);
	return (
		// biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling
		<div
			className={clsx("chips", scroll && "scroll")}
			role="group"
			aria-label={label}
		>
			{options.map((o) => (
				<Chip
					key={o.value}
					pressed={o.value === current}
					count={o.count}
					onClick={() => set(o.value)}
				>
					{o.label}
				</Chip>
			))}
		</div>
	);
}

export function Kbd({ keys }: { keys: string[] }) {
	return keys.map((k) => (
		<kbd key={k} className="kbd">
			{k}
		</kbd>
	));
}

export function Avatar({
	name,
	size,
}: {
	name: string;
	size?: "sm" | "lg" | "xl";
}) {
	return (
		<span
			className={clsx("avatar", size && `avatar-${size}`)}
			aria-hidden="true"
		>
			{name.slice(0, 1).toUpperCase()}
		</span>
	);
}

export function Divider({ label }: { label?: string }) {
	return (
		<div className="divider" data-l={label ? "" : undefined}>
			{label}
		</div>
	);
}
