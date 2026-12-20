import { Slot, Slottable } from "@radix-ui/react-slot";
import clsx from "clsx";
import type * as React from "react";
import { useId } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Tip } from "./tooltip";

export type ButtonVariant =
	"primary" | "secondary" | "ghost" | "danger" | "link";

export type ButtonProps = React.ComponentProps<"button"> & {
	variant?: ButtonVariant;
	size?: "sm" | "lg";
	/** Filled red (only with variant="danger"). */
	solid?: boolean;
	block?: boolean;
	/** Square icon button; give it an `aria-label`. */
	iconOnly?: boolean;
	loading?: boolean;
	icon?: IconName;
	iconRight?: IconName;
	/** Render the single child element (e.g. a router link) with button styling. */
	asChild?: boolean;
	/**
	 * The button cannot be used right now, and this says why (design rule 7): shown as a tooltip on hover and focus and wired
	 * with `aria-describedby`. The button stays focusable (`aria-disabled`) so keyboard and screen reader users reach the reason.
	 * Pass `undefined` while the button works. The reason wins over `disabled` (a natively disabled button is not focusable).
	 * Not for `asChild` or as the child of another `asChild` trigger (`Dialog.Close`, a menu trigger, a `Tip`): the button then
	 * renders a Fragment (tooltip + hidden text), which a Slot cannot wire, and the `asChild` branch ignores the reason.
	 */
	disabledReason?: string;
};

export function Button({
	variant = "secondary",
	size,
	solid,
	block,
	iconOnly,
	loading,
	icon,
	iconRight,
	asChild,
	className,
	children,
	type = "button",
	disabled,
	disabledReason,
	onClick,
	"aria-describedby": describedBy,
	...props
}: ButtonProps) {
	const reasonId = useId();
	const blocked = Boolean(disabledReason);
	const cls = clsx(
		"btn",
		`btn-${variant}`,
		size && `btn-${size}`,
		solid && "solid",
		block && "btn-block",
		iconOnly && "btn-icon",
		loading && "is-loading",
		blocked && "has-reason",
		className,
	);
	if (asChild) {
		return (
			// The icons go inside the child (a link): `Slottable` marks where its own children stay.
			<Slot
				className={cls}
				onClick={onClick}
				aria-describedby={describedBy}
				{...props}
			>
				{icon ? <Icon name={icon} /> : null}
				<Slottable>{children}</Slottable>
				{iconRight ? <Icon name={iconRight} /> : null}
			</Slot>
		);
	}
	const button = (
		<button
			className={cls}
			type={type}
			// The reason wins over `disabled`: a natively disabled button is not focusable and shows no tooltip.
			disabled={blocked ? undefined : disabled}
			aria-busy={loading || undefined}
			aria-disabled={blocked || undefined}
			aria-describedby={
				blocked
					? [describedBy, reasonId].filter(Boolean).join(" ")
					: describedBy
			}
			// A button that is working ignores every activation (mouse, Enter, Space, a form's implicit submit), as one with a reason does.
			onClick={
				blocked || loading
					? (event) => {
							event.preventDefault();
							event.stopPropagation();
						}
					: onClick
			}
			{...props}
		>
			{icon ? <Icon name={icon} /> : null}
			{children && !iconOnly ? <span>{children}</span> : null}
			{iconRight ? <Icon name={iconRight} /> : null}
		</button>
	);
	if (!disabledReason) return button;
	return (
		<>
			<Tip text={disabledReason}>{button}</Tip>
			<span id={reasonId} className="sr-only">
				{disabledReason}
			</span>
		</>
	);
}
