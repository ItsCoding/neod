import * as ContextMenu from "@radix-ui/react-context-menu";
import clsx from "clsx";
import { type ReactElement, useRef } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { useLayer } from "./layer";
import type { MenuItem } from "./menu";

/**
 * A menu on right click, Shift+F10 or the menu key, and a long press. `children` is the one element it belongs to. What is
 * chosen runs once the menu has closed and given the focus back, so it may put a field or a dialog of its own in focus.
 */
export function RightClickMenu({
	items,
	children,
}: {
	items: readonly MenuItem[];
	children: ReactElement;
}) {
	const layer = useLayer();
	const go = useGo();
	const before = useRef<Element | null>(null);
	const chosen = useRef<() => void>(undefined);
	/** The last press was a finger's or a pen's. */
	const touch = useRef(false);
	/** A long press opened the menu: the click that ends it is not a click on the element. */
	const held = useRef(false);
	return (
		<ContextMenu.Root
			modal={layer.modal}
			onOpenChange={(open) => {
				if (!open) return;
				before.current = document.activeElement;
				held.current = touch.current;
			}}
		>
			<ContextMenu.Trigger
				asChild
				onPointerDown={(event) => {
					touch.current = event.pointerType !== "mouse";
					held.current = false;
				}}
				onClickCapture={(event) => {
					if (!held.current) return;
					held.current = false;
					event.preventDefault();
					event.stopPropagation();
				}}
				onKeyDown={(event) => {
					touch.current = false;
					if (
						event.key !== "ContextMenu" &&
						!(event.key === "F10" && event.shiftKey)
					)
						return;
					event.preventDefault();
					const at = event.target as Element;
					const rect = at.getBoundingClientRect();
					at.dispatchEvent(
						new MouseEvent("contextmenu", {
							bubbles: true,
							cancelable: true,
							clientX: rect.left,
							clientY: rect.bottom,
						}),
					);
				}}
			>
				{children}
			</ContextMenu.Trigger>
			<ContextMenu.Portal>
				<ContextMenu.Content
					className="menu rx"
					collisionPadding={8}
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						const run = chosen.current;
						chosen.current = undefined;
						// only when the menu took the focus with it: a click elsewhere keeps what it focused
						const now = document.activeElement;
						const was = before.current;
						if (
							(!now || now === document.body) &&
							was instanceof HTMLElement &&
							was.isConnected
						)
							was.focus();
						run?.();
					}}
				>
					{items.map((item, i) => {
						if ("divider" in item)
							return (
								// biome-ignore lint/suspicious/noArrayIndexKey: a divider is told by its place
								<ContextMenu.Separator key={i} className="menu-sep" />
							);
						if ("heading" in item || "node" in item) return null;
						const { href } = item;
						return (
							<ContextMenu.Item
								key={item.label}
								className={clsx("menu-item", item.danger && "is-danger")}
								disabled={item.disabled}
								onSelect={() => {
									chosen.current = href ? () => go(href) : item.onSelect;
								}}
							>
								{item.icon ? <Icon name={item.icon} /> : null}
								<span>{item.label}</span>
							</ContextMenu.Item>
						);
					})}
				</ContextMenu.Content>
			</ContextMenu.Portal>
		</ContextMenu.Root>
	);
}
