// Vendored from the Plate playground template (MIT, see THIRD-PARTY-NOTICES.md), cut down to the variants the notes app uses.
import type { VariantProps } from "class-variance-authority";
import { cva } from "class-variance-authority";
import type { PlateContentProps } from "platejs/react";
import { PlateContainer, PlateContent } from "platejs/react";
import type * as React from "react";

import { renderLater } from "@/features/notes/editor/ui/later-node";
import { cn } from "@/lib/utils";

const editorContainerVariants = cva(
	"relative w-full cursor-text select-text overflow-y-auto caret-primary selection:bg-primary/25 focus-visible:outline-none [&_.slate-selection-area]:z-50 [&_.slate-selection-area]:border [&_.slate-selection-area]:border-primary/30 [&_.slate-selection-area]:bg-primary/15",
	{
		defaultVariants: { variant: "default" },
		variants: { variant: { default: "h-full" } },
	},
);

export function EditorContainer({
	className,
	variant,
	...props
}: React.ComponentProps<"div"> & VariantProps<typeof editorContainerVariants>) {
	return (
		<PlateContainer
			className={cn(
				"ignore-click-outside/toolbar",
				editorContainerVariants({ variant }),
				className,
			)}
			{...props}
		/>
	);
}

const editorVariants = cva(
	cn(
		"group/editor",
		"relative w-full cursor-text select-text overflow-x-hidden whitespace-break-spaces break-words",
		"rounded-md focus-visible:outline-none",
		"**:data-slate-placeholder:!top-1/2 placeholder:text-muted-foreground/80 **:data-slate-placeholder:-translate-y-1/2 **:data-slate-placeholder:text-muted-foreground/80 **:data-slate-placeholder:opacity-100!",
		"[&_strong]:font-bold",
	),
	{
		defaultVariants: { variant: "default" },
		variants: {
			disabled: { true: "cursor-not-allowed opacity-50" },
			focused: { true: "ring-2 ring-ring" },
			variant: {
				// A page in a window: comfortable side margins, narrower on a phone. A full-width page (data-width) keeps only
				// the room the drag handles need.
				default:
					"size-full px-4 pt-4 pb-72 text-base sm:px-[max(32px,calc(50%-350px))] sm:data-[width=full]:px-10",
			},
		},
	},
);

export type EditorProps = PlateContentProps &
	VariantProps<typeof editorVariants>;

export const Editor = ({
	className,
	disabled,
	focused,
	variant,
	ref,
	...props
}: EditorProps & { ref?: React.RefObject<HTMLDivElement | null> }) => (
	<PlateContent
		className={cn(editorVariants({ disabled, focused, variant }), className)}
		disableDefaultStyles
		disabled={disabled}
		ref={ref}
		renderElement={renderLater}
		{...props}
	/>
);

Editor.displayName = "Editor";
