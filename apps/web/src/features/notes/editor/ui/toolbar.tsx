import * as ToolbarPrimitive from "@radix-ui/react-toolbar";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cva, type VariantProps } from "class-variance-authority";
import { ChevronDown } from "lucide-react";
import * as React from "react";

import {
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuSeparator,
} from "@/features/notes/editor/ui/dropdown-menu";
import { Separator } from "@/features/notes/editor/ui/separator";
import { Tooltip, TooltipTrigger } from "@/features/notes/editor/ui/tooltip";
import { cn } from "@/lib/utils";

export function Toolbar({
	className,
	...props
}: React.ComponentProps<typeof ToolbarPrimitive.Root>) {
	return (
		<ToolbarPrimitive.Root
			className={cn("relative flex select-none items-center", className)}
			{...props}
		/>
	);
}

export function ToolbarToggleGroup({
	className,
	...props
}: React.ComponentProps<typeof ToolbarPrimitive.ToolbarToggleGroup>) {
	return (
		<ToolbarPrimitive.ToolbarToggleGroup
			className={cn("flex items-center", className)}
			{...props}
		/>
	);
}

export function ToolbarLink({
	className,
	...props
}: React.ComponentProps<typeof ToolbarPrimitive.Link>) {
	return (
		<ToolbarPrimitive.Link
			className={cn("font-medium underline underline-offset-4", className)}
			{...props}
		/>
	);
}

export function ToolbarSeparator({
	className,
	...props
}: React.ComponentProps<typeof ToolbarPrimitive.Separator>) {
	return (
		<ToolbarPrimitive.Separator
			className={cn("mx-2 my-1 w-px shrink-0 bg-border", className)}
			{...props}
		/>
	);
}

// From toggleVariants
const toolbarButtonVariants = cva(
	"inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium text-sm outline-none transition-[color,box-shadow] hover:bg-muted hover:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-pressed:bg-hover aria-pressed:text-fg aria-checked:bg-hover aria-checked:text-fg aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
	{
		defaultVariants: {
			size: "default",
			variant: "default",
		},
		variants: {
			size: {
				default: "h-9 min-w-9 px-2",
				lg: "h-10 min-w-10 px-2.5",
				sm: "h-8 min-w-8 px-1.5",
			},
			variant: {
				default: "bg-transparent",
				outline:
					"border border-input bg-transparent shadow-xs hover:bg-hover hover:text-fg",
			},
		},
	},
);

const dropdownArrowVariants = cva(
	cn(
		"inline-flex items-center justify-center rounded-r-md font-medium text-foreground text-sm transition-colors disabled:pointer-events-none disabled:opacity-50",
	),
	{
		defaultVariants: {
			size: "sm",
			variant: "default",
		},
		variants: {
			size: {
				default: "h-9 w-6",
				lg: "h-10 w-8",
				sm: "h-8 w-4",
			},
			variant: {
				default:
					"bg-transparent hover:bg-muted hover:text-muted-foreground aria-pressed:bg-hover aria-pressed:text-fg aria-checked:bg-hover aria-checked:text-fg",
				outline:
					"border border-input border-l-0 bg-transparent hover:bg-hover hover:text-fg",
			},
		},
	},
);

type ToolbarButtonProps = {
	isDropdown?: boolean;
	pressed?: boolean;
} & Omit<
	React.ComponentPropsWithoutRef<typeof ToolbarToggleItem>,
	"asChild" | "value"
> &
	VariantProps<typeof toolbarButtonVariants>;

export const ToolbarButton = withTooltip(function ToolbarButtonContent({
	children,
	className,
	isDropdown,
	pressed,
	size = "sm",
	variant,
	...props
}: ToolbarButtonProps) {
	return typeof pressed === "boolean" ? (
		// A toggle is a plain button that says whether it is on (`aria-pressed`). The template used a one-item radio group,
		// which gives menu triggers a role that does not allow `aria-expanded`.
		<ToolbarPrimitive.Button
			aria-pressed={isDropdown ? undefined : pressed}
			className={cn(
				toolbarButtonVariants({
					size,
					variant,
				}),
				isDropdown && "justify-between gap-1 pr-1",
				className,
			)}
			data-state={pressed ? "on" : "off"}
			{...props}
		>
			{isDropdown ? (
				<>
					<div className="flex flex-1 items-center gap-2 whitespace-nowrap">
						{children}
					</div>
					<div>
						<ChevronDown className="size-3.5 text-muted-foreground" data-icon />
					</div>
				</>
			) : (
				children
			)}
		</ToolbarPrimitive.Button>
	) : (
		<ToolbarPrimitive.Button
			className={cn(
				toolbarButtonVariants({
					size,
					variant,
				}),
				isDropdown && "pr-1",
				className,
			)}
			{...props}
		>
			{children}
		</ToolbarPrimitive.Button>
	);
});

export function ToolbarSplitButton({
	className,
	...props
}: React.ComponentPropsWithoutRef<typeof ToolbarButton>) {
	return (
		<ToolbarButton
			className={cn("group flex gap-0 px-0 hover:bg-transparent", className)}
			{...props}
		/>
	);
}

type ToolbarSplitButtonPrimaryProps = Omit<
	React.ComponentPropsWithoutRef<typeof ToolbarToggleItem>,
	"value"
> &
	VariantProps<typeof toolbarButtonVariants>;

export function ToolbarSplitButtonPrimary({
	children,
	className,
	size = "sm",
	variant,
	...props
}: ToolbarSplitButtonPrimaryProps) {
	return (
		<span
			className={cn(
				toolbarButtonVariants({
					size,
					variant,
				}),
				"rounded-r-none",
				"group-data-[pressed=true]:bg-hover group-data-[pressed=true]:text-fg",
				className,
			)}
			{...props}
		>
			{children}
		</span>
	);
}

export function ToolbarSplitButtonSecondary({
	className,
	size,
	variant,
	...props
}: React.ComponentPropsWithoutRef<"span"> &
	VariantProps<typeof dropdownArrowVariants>) {
	const handleClick = React.useCallback(
		(event: React.MouseEvent<HTMLSpanElement>) => {
			event.stopPropagation();
		},
		[],
	);

	return (
		<span
			className={cn(
				dropdownArrowVariants({
					size,
					variant,
				}),
				"group-data-[pressed=true]:bg-hover group-data-[pressed=true]:text-fg",
				className,
			)}
			onClick={handleClick}
			role="button"
			aria-label="More options"
			{...props}
		>
			<ChevronDown className="size-3.5 text-muted-foreground" data-icon />
		</span>
	);
}

export function ToolbarToggleItem({
	className,
	size = "sm",
	variant,
	...props
}: React.ComponentProps<typeof ToolbarPrimitive.ToggleItem> &
	VariantProps<typeof toolbarButtonVariants>) {
	return (
		<ToolbarPrimitive.ToggleItem
			className={cn(toolbarButtonVariants({ size, variant }), className)}
			{...props}
		/>
	);
}

export function ToolbarGroup({
	children,
	className,
	...props
}: React.ComponentProps<"div">) {
	return (
		<div
			className={cn(
				"group/toolbar-group",
				"relative hidden has-[button]:flex",
				className,
			)}
			{...props}
		>
			<div className="flex items-center">{children}</div>

			<div className="group-last/toolbar-group:hidden! mx-1.5 py-0.5">
				<Separator orientation="vertical" />
			</div>
		</div>
	);
}

type TooltipProps<T extends React.ElementType> = {
	tooltip?: React.ReactNode;
	tooltipContentProps?: Omit<
		React.ComponentPropsWithoutRef<typeof TooltipContent>,
		"children"
	>;
	tooltipProps?: Omit<
		React.ComponentPropsWithoutRef<typeof Tooltip>,
		"children"
	>;
	tooltipTriggerProps?: React.ComponentPropsWithoutRef<typeof TooltipTrigger>;
} & React.ComponentProps<T>;

function withTooltip<T extends React.ElementType>(Component: T) {
	return function ExtendComponent({
		tooltip,
		tooltipContentProps,
		tooltipProps,
		tooltipTriggerProps,
		...props
	}: TooltipProps<T>) {
		const [mounted, setMounted] = React.useState(false);

		React.useEffect(() => {
			setMounted(true);
		}, []);

		// An icon-only button is named by its tooltip text (assistive technology does not see the tooltip until it opens).
		const named =
			typeof tooltip === "string" && !("aria-label" in props)
				? { ...props, "aria-label": tooltip }
				: props;
		const component = <Component {...(named as React.ComponentProps<T>)} />;

		if (tooltip && mounted) {
			return (
				<Tooltip {...tooltipProps}>
					<TooltipTrigger asChild {...tooltipTriggerProps}>
						{component}
					</TooltipTrigger>

					<TooltipContent {...tooltipContentProps}>{tooltip}</TooltipContent>
				</Tooltip>
			);
		}

		return component;
	};
}

function TooltipContent({
	children,
	className,
	// CHANGE
	sideOffset = 4,
	...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
	return (
		<TooltipPrimitive.Portal>
			<TooltipPrimitive.Content
				className={cn(
					"z-50 w-fit origin-(--radix-tooltip-content-transform-origin) text-balance rounded-md bg-primary px-3 py-1.5 text-primary-foreground text-xs",
					className,
				)}
				data-slot="tooltip-content"
				sideOffset={sideOffset}
				{...props}
			>
				{children}
				{/* CHANGE */}
				{/* <TooltipPrimitive.Arrow className="z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] bg-primary fill-primary" /> */}
			</TooltipPrimitive.Content>
		</TooltipPrimitive.Portal>
	);
}

export function ToolbarMenuGroup({
	children,
	className,
	label,
	...props
}: React.ComponentProps<typeof DropdownMenuRadioGroup> & { label?: string }) {
	return (
		<>
			<DropdownMenuSeparator
				className={cn(
					"hidden",
					"mb-0 shrink-0 peer-has-[[role=menuitem]]/menu-group:block peer-has-[[role=menuitemradio]]/menu-group:block peer-has-[[role=option]]/menu-group:block",
				)}
			/>

			<DropdownMenuRadioGroup
				{...props}
				className={cn(
					"hidden",
					"peer/menu-group group/menu-group my-1.5 has-[[role=menuitem]]:block has-[[role=menuitemradio]]:block has-[[role=option]]:block",
					className,
				)}
			>
				{!!label && (
					<DropdownMenuLabel className="select-none font-semibold text-muted-foreground text-xs">
						{label}
					</DropdownMenuLabel>
				)}
				{children}
			</DropdownMenuRadioGroup>
		</>
	);
}
