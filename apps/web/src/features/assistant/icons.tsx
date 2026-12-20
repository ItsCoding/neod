import { cn } from "@udecode/cn";
import {
	File,
	Hand,
	Image,
	MousePointer2,
	PanelLeft,
	PanelRight,
	Paperclip,
	ScrollText,
} from "lucide-react";
import type { ComponentType, SVGProps } from "react";

// The few glyphs the Assistant needs that the shared icon set does not have. Kept here, not in the shared set.

const GLYPHS = {
	paperclip: Paperclip,
	"panel-left": PanelLeft,
	"panel-right": PanelRight,
	hand: Hand,
	pointer: MousePointer2,
	file: File,
	image: Image,
	rules: ScrollText,
} satisfies Record<string, ComponentType<SVGProps<SVGSVGElement>>>;

export type GlyphName = keyof typeof GLYPHS;

export function Glyph({
	name,
	size,
	className,
}: {
	name: GlyphName;
	size?: "xs" | "sm" | "lg" | "xl";
	className?: string;
}) {
	const Component = GLYPHS[name];
	return (
		<Component
			className={cn("i", size && `i-${size}`, className)}
			aria-hidden="true"
		/>
	);
}
