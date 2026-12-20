// A callout block. Vendored from the Plate playground template (MIT, see THIRD-PARTY-NOTICES.md); the template's emoji
// picker (a separate data package) is replaced by a short fixed list.
import type { TCalloutElement } from "platejs";
import { PlateElement, useEditorRef } from "platejs/react";
import * as React from "react";

import { Button } from "@/features/notes/editor/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/features/notes/editor/ui/popover";
import { cn } from "@/lib/utils";

const ICONS = ["💡", "ℹ️", "⚠️", "✅", "❗", "📌", "📝", "🔥"];

export function CalloutElement({
	attributes,
	children,
	className,
	...props
}: React.ComponentProps<typeof PlateElement>) {
	const editor = useEditorRef();
	const [open, setOpen] = React.useState(false);
	const icon = (props.element.icon as string | undefined) || "💡";

	return (
		<PlateElement
			attributes={{ ...attributes, "data-plate-open-context-menu": true }}
			className={cn("my-1 flex rounded-sm bg-muted p-4 pl-3", className)}
			{...props}
		>
			<div className="flex w-full gap-2 rounded-md">
				<Popover onOpenChange={setOpen} open={open}>
					<PopoverTrigger asChild>
						<Button
							aria-label="Change the callout icon"
							className="size-6 select-none p-1 text-[18px] hover:bg-muted-foreground/15"
							contentEditable={false}
							variant="ghost"
						>
							{icon}
						</Button>
					</PopoverTrigger>
					<PopoverContent className="w-auto p-1" contentEditable={false}>
						<div className="grid grid-cols-4 gap-1">
							{ICONS.map((candidate) => (
								<Button
									aria-label={`Use ${candidate}`}
									className="size-8 text-[18px]"
									key={candidate}
									onClick={() => {
										editor.tf.setNodes<TCalloutElement>(
											{ icon: candidate },
											{ at: props.element },
										);
										setOpen(false);
									}}
									variant="ghost"
								>
									{candidate}
								</Button>
							))}
						</div>
					</PopoverContent>
				</Popover>
				<div className="w-full">{children}</div>
			</div>
		</PlateElement>
	);
}
