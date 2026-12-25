// The toolbar's colour and alignment buttons, and the swatches that the block menu uses too.
import {
	AlignCenterIcon,
	AlignJustifyIcon,
	AlignLeftIcon,
	AlignRightIcon,
	BaselineIcon,
} from "lucide-react";
import { useEditorRef, useEditorSelector } from "platejs/react";
import { useState } from "react";

import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "@/features/notes/editor/ui/dropdown-menu";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/features/notes/editor/ui/popover";
import {
	ALIGNS,
	type Align,
	alignOf,
	COLOURS,
	type Colour,
	type ColourKind,
	colourOf,
	setAlign,
	setColour,
} from "../text-style";
import { ToolbarButton } from "./toolbar";

const HEADS: [ColourKind, string][] = [
	["textColor", "Text"],
	["textBg", "Background"],
];

/** "Text" and "Background", each with the default and the eight colours. */
export function Swatches({
	current,
	onPick,
}: {
	current?: Partial<Record<ColourKind, Colour>>;
	onPick: (kind: ColourKind, colour: Colour | null) => void;
}) {
	return (
		<>
			{HEADS.map(([kind, head]) => (
				<fieldset aria-label={`${head} colour`} key={kind}>
					<div className="nt-swatch-head">{head}</div>
					<div className="nt-swatches">
						{[null, ...COLOURS].map((colour) => (
							<button
								aria-label={`${head} ${colour ?? "default"}`}
								aria-pressed={(current?.[kind] ?? null) === colour}
								data-text-bg={kind === "textBg" ? colour : undefined}
								data-text-color={kind === "textColor" ? colour : undefined}
								key={colour ?? "default"}
								onClick={() => onPick(kind, colour)}
								onMouseDown={(event) => event.preventDefault()}
								title={colour ?? "Default"}
								type="button"
							>
								A
							</button>
						))}
					</div>
				</fieldset>
			))}
		</>
	);
}

export function ColourToolbarButton() {
	const editor = useEditorRef();
	const [open, setOpen] = useState(false);
	const marks = useEditorSelector(
		(e) => (e.selection ? (e.api.marks() as Record<string, unknown>) : null),
		[],
	);
	return (
		<Popover onOpenChange={setOpen} open={open}>
			<PopoverTrigger asChild>
				<ToolbarButton
					aria-label="Text and background colour"
					pressed={open}
					tooltip="Text and background colour"
				>
					<BaselineIcon />
				</ToolbarButton>
			</PopoverTrigger>
			<PopoverContent
				align="start"
				className="ignore-click-outside/toolbar w-auto p-2"
			>
				<Swatches
					current={{
						textColor: colourOf(marks?.textColor),
						textBg: colourOf(marks?.textBg),
					}}
					onPick={(kind, colour) => {
						setColour(editor, kind, colour);
						setOpen(false);
						editor.tf.focus();
					}}
				/>
			</PopoverContent>
		</Popover>
	);
}

export const ALIGN_LOOKS: Record<
	Align,
	{ name: string; Icon: typeof AlignLeftIcon }
> = {
	left: { name: "Align left", Icon: AlignLeftIcon },
	center: { name: "Align centre", Icon: AlignCenterIcon },
	right: { name: "Align right", Icon: AlignRightIcon },
	justify: { name: "Justify", Icon: AlignJustifyIcon },
};

export function AlignToolbarButton() {
	const editor = useEditorRef();
	const [open, setOpen] = useState(false);
	const current = useEditorSelector(
		(e) => alignOf(e.api.block()?.[0].align),
		[],
	);
	const Icon = ALIGN_LOOKS[current].Icon;
	return (
		<DropdownMenu modal={false} onOpenChange={setOpen} open={open}>
			<DropdownMenuTrigger asChild>
				<ToolbarButton
					aria-label="Alignment"
					pressed={open}
					tooltip="Alignment"
				>
					<Icon />
				</ToolbarButton>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="start"
				className="ignore-click-outside/toolbar min-w-[160px]"
			>
				<DropdownMenuRadioGroup
					onValueChange={(value) => {
						setAlign(editor, alignOf(value));
						editor.tf.focus();
					}}
					value={current}
				>
					{ALIGNS.map((align) => {
						const { name, Icon: Look } = ALIGN_LOOKS[align];
						return (
							<DropdownMenuRadioItem
								aria-label={name}
								key={align}
								value={align}
							>
								<Look />
								{name}
							</DropdownMenuRadioItem>
						);
					})}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
