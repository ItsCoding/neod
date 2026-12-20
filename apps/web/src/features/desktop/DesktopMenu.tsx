import * as Dropdown from "@radix-ui/react-dropdown-menu";
import clsx from "clsx";
import type { ReactElement } from "react";
import { Icon } from "@/components/icons";
import { Kbd } from "@/components/ui/badge";
import type { MenuAction, MenuItem } from "@/components/ui/menu";

/**
 * A popover menu for the desktop chrome (menu bar, Dock, title bar). It renders the design system's menu
 * look (`menu`, `menu-item`) and takes the same item list as `ui/menu`, but is controllable, so a context menu
 * or a keyboard shortcut can open it. These menus belong to the shell, not to a window: they use the global layer.
 */

const itemClass = (item: MenuAction) =>
	clsx("menu-item", item.danger && "is-danger");

function Item({ item }: { item: MenuItem }) {
	if ("divider" in item) return <Dropdown.Separator className="menu-sep" />;
	if ("heading" in item) {
		return <Dropdown.Label className="menu-h">{item.heading}</Dropdown.Label>;
	}
	if ("node" in item) return <div>{item.node}</div>;
	return (
		<Dropdown.Item
			className={itemClass(item)}
			disabled={item.disabled}
			onSelect={item.onSelect}
		>
			{item.icon ? <Icon name={item.icon} /> : null}
			<span>{item.label}</span>
			{item.kbd ? (
				<span className="menu-r">
					<Kbd keys={item.kbd.split(" ")} />
				</span>
			) : null}
			{item.right ? <span className="menu-r">{item.right}</span> : null}
			{item.checked ? (
				<span className="menu-check">
					<Icon name="check" size="sm" />
				</span>
			) : null}
		</Dropdown.Item>
	);
}

export function DesktopMenu({
	trigger,
	items,
	open,
	onOpenChange,
	align = "start",
	side = "bottom",
	label,
	onCloseAutoFocus,
}: {
	/** Must accept a ref and props. */
	trigger: ReactElement;
	items: MenuItem[];
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	align?: "start" | "center" | "end";
	side?: "top" | "right" | "bottom" | "left";
	label?: string;
	/** Called when the menu closes and focus would return to the trigger; `preventDefault()` keeps focus where the item put it. */
	onCloseAutoFocus?: (event: Event) => void;
}) {
	return (
		<Dropdown.Root open={open} onOpenChange={onOpenChange}>
			<Dropdown.Trigger asChild>{trigger}</Dropdown.Trigger>
			<Dropdown.Portal>
				<Dropdown.Content
					className="menu rx"
					align={align}
					side={side}
					sideOffset={6}
					collisionPadding={8}
					aria-label={label}
					onCloseAutoFocus={onCloseAutoFocus}
				>
					{items.map((item, i) => (
						<Item
							// biome-ignore lint/suspicious/noArrayIndexKey: static item lists
							key={i}
							item={item}
						/>
					))}
				</Dropdown.Content>
			</Dropdown.Portal>
		</Dropdown.Root>
	);
}
