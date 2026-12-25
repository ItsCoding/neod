import * as Sheet from "@radix-ui/react-dialog";
import * as Dropdown from "@radix-ui/react-dropdown-menu";
import clsx from "clsx";
import {
	type ComponentProps,
	forwardRef,
	type MouseEvent,
	type ReactElement,
	type ReactNode,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { useControllable, useIsDesktop } from "@/lib/hooks";
import { useSheetPresence } from "@/lib/sheet-presence";
import { Badge, Kbd } from "./badge";
import { Button } from "./button";
import { useLayer } from "./layer";

export type MenuAction = {
	label: string;
	icon?: IconName;
	href?: string;
	onSelect?: () => void;
	/** Shortcut hint, e.g. "G S". */
	kbd?: string;
	/** Right-aligned mono text. */
	right?: string;
	checked?: boolean;
	/** A setting that is on or off (`checked`): assistive technology is told which. */
	toggle?: boolean;
	danger?: boolean;
	disabled?: boolean;
	tag?: string;
};
export type MenuItem =
	| MenuAction
	| { divider: true }
	| { heading: string }
	/** A custom row (account header, inline controls); not a selectable item. */
	| { node: ReactNode };

function ItemBody({ item }: { item: MenuAction }) {
	return (
		<>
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
			{item.tag ? (
				<span className="menu-r">
					<Badge kind="outline" sq>
						{item.tag}
					</Badge>
				</span>
			) : null}
		</>
	);
}

const itemClass = (item: MenuAction) =>
	clsx("menu-item", item.danger && "is-danger");

/** A plain click on a link item navigates through the router (the window's, in the Desktop view); modified clicks stay the browser's. */
function useLinkClick(href: string, after?: () => void) {
	const go = useGo();
	return (event: MouseEvent<HTMLAnchorElement>) => {
		after?.();
		if (event.defaultPrevented || !isPlainClick(event)) return;
		event.preventDefault();
		go(href);
	};
}

/** Radix passes its item props (role, handlers, ref) to this component through `asChild`; they all land on the anchor. */
const LinkItem = forwardRef<
	HTMLAnchorElement,
	{ item: MenuAction; close?: () => void } & Omit<ComponentProps<"a">, "ref">
>(function LinkItem({ item, close, onClick: parentClick, ...rest }, ref) {
	const onClick = useLinkClick(item.href as string, close);
	return (
		<a
			{...rest}
			ref={ref}
			className={itemClass(item)}
			href={item.href}
			onClick={(event) => {
				parentClick?.(event);
				onClick(event);
			}}
		>
			<ItemBody item={item} />
		</a>
	);
});

function DesktopItem({ item }: { item: MenuItem }) {
	if ("divider" in item) {
		return <Dropdown.Separator className="menu-sep" />;
	}
	if ("heading" in item) {
		return <Dropdown.Label className="menu-h">{item.heading}</Dropdown.Label>;
	}
	if ("node" in item) {
		return <div>{item.node}</div>;
	}
	if (item.href && !item.disabled) {
		return (
			<Dropdown.Item asChild>
				<LinkItem item={item} />
			</Dropdown.Item>
		);
	}
	if (item.toggle) {
		return (
			<Dropdown.CheckboxItem
				className={itemClass(item)}
				checked={item.checked === true}
				disabled={item.disabled}
				onSelect={item.onSelect}
			>
				<ItemBody item={item} />
			</Dropdown.CheckboxItem>
		);
	}
	return (
		<Dropdown.Item
			className={itemClass(item)}
			disabled={item.disabled}
			onSelect={item.onSelect}
		>
			<ItemBody item={item} />
		</Dropdown.Item>
	);
}

function SheetItem({ item, close }: { item: MenuItem; close: () => void }) {
	if ("divider" in item) {
		return <div className="menu-sep" />;
	}
	if ("heading" in item) {
		return <div className="menu-h">{item.heading}</div>;
	}
	if ("node" in item) {
		return <div>{item.node}</div>;
	}
	if (item.href && !item.disabled) {
		return <LinkItem item={item} close={close} />;
	}
	return (
		<button
			type="button"
			className={itemClass(item)}
			disabled={item.disabled}
			aria-pressed={item.toggle ? item.checked === true : undefined}
			onClick={() => {
				close();
				item.onSelect?.();
			}}
		>
			<ItemBody item={item} />
		</button>
	);
}

/** Popover on desktop, action sheet on phone. `trigger` must accept a ref and props (e.g. `<Button>`). */
export function Menu({
	trigger,
	items,
	align = "start",
	label = "Menu",
	onCloseAutoFocus,
	open: openProp,
	onOpenChange,
}: {
	trigger: ReactElement;
	items: MenuItem[];
	align?: "start" | "end";
	label?: string;
	/** The menu has closed and is about to give the focus back to its trigger; `preventDefault` keeps it from doing so. */
	onCloseAutoFocus?: (event: Event) => void;
	/** Opened by something else than the trigger (a long press); without these the menu keeps its own state. */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
}) {
	const desktop = useIsDesktop();
	const layer = useLayer();
	const [open, setOpen] = useControllable(openProp, false, onOpenChange);
	// A menu is an action sheet below 720 px: the phone dock slides away while it is open.
	useSheetPresence(open && !desktop);
	if (desktop) {
		return (
			<Dropdown.Root modal={layer.modal} open={open} onOpenChange={setOpen}>
				<Dropdown.Trigger asChild>{trigger}</Dropdown.Trigger>
				<Dropdown.Portal container={layer.container}>
					<Dropdown.Content
						className="menu rx"
						align={align}
						sideOffset={6}
						collisionPadding={8}
						onCloseAutoFocus={onCloseAutoFocus}
						{...(layer.boundary ? { collisionBoundary: layer.boundary } : {})}
					>
						{items.map((item, i) => (
							<DesktopItem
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
	return (
		<Sheet.Root open={open} onOpenChange={setOpen} modal={layer.modal}>
			<Sheet.Trigger asChild>{trigger}</Sheet.Trigger>
			<Sheet.Portal container={layer.container}>
				<Sheet.Overlay className="menu-scrim" />
				<Sheet.Content
					className="menu"
					aria-describedby={undefined}
					onCloseAutoFocus={onCloseAutoFocus}
				>
					<Sheet.Title className="sr-only">{label}</Sheet.Title>
					{items.map((item, i) => (
						<SheetItem
							// biome-ignore lint/suspicious/noArrayIndexKey: static item lists
							key={i}
							item={item}
							close={() => setOpen(false)}
						/>
					))}
				</Sheet.Content>
			</Sheet.Portal>
		</Sheet.Root>
	);
}

/** Ghost icon button with the more-vertical glyph that opens a menu. */
export function Kebab({
	items,
	label = "More actions",
	horizontal,
}: {
	items: MenuItem[];
	label?: string;
	horizontal?: boolean;
}) {
	// Nothing to offer: no button that opens an empty menu.
	if (items.length === 0) return null;
	return (
		<Menu
			align="end"
			label={label}
			items={items}
			trigger={
				<Button
					variant="ghost"
					size="sm"
					iconOnly
					className="kebab"
					icon={horizontal ? "more-horizontal" : "more-vertical"}
					aria-label={label}
				/>
			}
		/>
	);
}

/** Primary action plus a chevron button that opens a menu. */
export function SplitButton({
	children,
	icon,
	variant = "primary",
	onClick,
	items,
	menuLabel = "More options",
}: {
	children: ReactNode;
	icon?: IconName;
	variant?: "primary" | "secondary";
	onClick?: () => void;
	items: MenuItem[];
	menuLabel?: string;
}) {
	return (
		<div className="btn-split">
			<Button variant={variant} icon={icon} onClick={onClick}>
				{children}
			</Button>
			<Menu
				align="end"
				label={menuLabel}
				items={items}
				trigger={
					<Button
						variant={variant}
						iconOnly
						icon="chevron-down"
						aria-label={menuLabel}
					/>
				}
			/>
		</div>
	);
}
