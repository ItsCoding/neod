// Where the editor of a cell lives: at the cell on a wide screen, a sheet from the bottom on the phone.
import * as Sheet from "@radix-ui/react-dialog";
import * as Popover from "@radix-ui/react-popover";
import { type ReactNode, useRef } from "react";
import { useLayer } from "@/components/ui/layer";
import { useIsDesktop } from "@/lib/hooks";
import { useSheetPresence } from "@/lib/sheet-presence";

export function CellPopup({
	anchor,
	label,
	onDismiss,
	keepOnAnchor,
	children,
}: {
	/** A click on what it belongs to leaves it open: the second one of a double click is one. */
	keepOnAnchor?: boolean;
	anchor: HTMLElement;
	label: string;
	/** Escape leaves without saving; anything else (a click elsewhere) saves what was typed. */
	onDismiss(reason: "escape" | "outside"): void;
	children: ReactNode;
}) {
	const desktop = useIsDesktop();
	const layer = useLayer();
	const escaped = useRef(false);
	const anchorRef = useRef<HTMLElement>(anchor);
	anchorRef.current = anchor;
	const contentRef = useRef<HTMLDivElement>(null);
	useSheetPresence(!desktop);

	const change = (open: boolean) => {
		if (open) return;
		const reason = escaped.current ? "escape" : "outside";
		escaped.current = false;
		onDismiss(reason);
	};
	const content = {
		"aria-describedby": undefined,
		ref: contentRef,
		onEscapeKeyDown: () => {
			escaped.current = true;
		},
		onOpenAutoFocus: (event: Event) => {
			const target = event.currentTarget as HTMLElement;
			const first = target.querySelector<HTMLElement>("[data-autofocus]");
			if (!first) return;
			event.preventDefault();
			first.focus();
			if (first instanceof HTMLInputElement) first.select();
		},
		onInteractOutside: (event: CustomEvent<{ originalEvent: Event }>) => {
			if (!keepOnAnchor) return;
			const at = anchorRef.current;
			// On the phone a second tap lands on the dimmed page over the cell, not on the cell.
			const pointer = event.detail.originalEvent as Partial<PointerEvent>;
			const { left, right, top, bottom, width } = at.getBoundingClientRect();
			const over =
				width > 0 &&
				pointer.clientX !== undefined &&
				pointer.clientY !== undefined &&
				pointer.clientX >= left &&
				pointer.clientX <= right &&
				pointer.clientY >= top &&
				pointer.clientY <= bottom;
			if (!over && !at.contains(event.target as Node)) return;
			event.preventDefault();
			// The click has put the keyboard on the cell: it goes back into the editor.
			const content = contentRef.current;
			setTimeout(() => {
				if (!content || content.contains(document.activeElement)) return;
				content.querySelector<HTMLElement>("[data-autofocus]")?.focus();
			}, 0);
		},
		// The page gives the focus back to the cell itself.
		onCloseAutoFocus: (event: Event) => event.preventDefault(),
	};

	if (desktop) {
		return (
			<Popover.Root modal={false} onOpenChange={change} open>
				<Popover.Anchor virtualRef={anchorRef} />
				<Popover.Portal container={layer.container}>
					<Popover.Content
						{...content}
						align="start"
						aria-label={label}
						className="menu rx db-pop"
						collisionPadding={8}
						sideOffset={2}
						{...(layer.boundary ? { collisionBoundary: layer.boundary } : {})}
					>
						{children}
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
		);
	}
	return (
		<Sheet.Root modal={layer.modal} onOpenChange={change} open>
			<Sheet.Portal container={layer.container}>
				<Sheet.Overlay className="menu-scrim" />
				<Sheet.Content {...content} className="menu db-pop">
					<Sheet.Title className="sr-only">{label}</Sheet.Title>
					{children}
				</Sheet.Content>
			</Sheet.Portal>
		</Sheet.Root>
	);
}
