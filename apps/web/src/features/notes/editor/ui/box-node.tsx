// The five boxes. A box is a callout with a kind; a callout without one is a note that keeps its own symbol, and is not
// written to until a person changes it.
import {
	ChevronDownIcon,
	ChevronRightIcon,
	CircleAlertIcon,
	CircleCheckIcon,
	InfoIcon,
	LightbulbIcon,
	TriangleAlertIcon,
} from "lucide-react";
import { PathApi, type TElement } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	useEditorRef,
	useEditorSelector,
	usePluginOption,
	useReadOnly,
} from "platejs/react";
import { useState } from "react";

import { Button } from "@/features/notes/editor/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/features/notes/editor/ui/popover";
import { BOX_KINDS, type BoxKind, boxKind } from "../drawn-transforms";
import { keyOf, RevealPlugin } from "../reveal";
import { useShowsAll } from "../use-drawn";
import "./drawn.css";

export const BOX_LOOKS: Record<
	BoxKind,
	{ name: string; Icon: typeof InfoIcon }
> = {
	note: { name: "Note", Icon: InfoIcon },
	tip: { name: "Tip", Icon: LightbulbIcon },
	warning: { name: "Warning", Icon: TriangleAlertIcon },
	danger: { name: "Danger", Icon: CircleAlertIcon },
	success: { name: "Success", Icon: CircleCheckIcon },
};

const EMOJIS = ["💡", "ℹ️", "⚠️", "✅", "❗", "📌", "📝", "🔥"];

export function BoxElement({
	attributes,
	children,
	className,
	...props
}: PlateElementProps) {
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const showsAll = useShowsAll();
	const element = props.element as TElement & {
		variant?: unknown;
		icon?: unknown;
		folded?: unknown;
	};
	const kind = boxKind(element);
	const { name, Icon } = BOX_LOOKS[kind];
	const own =
		element.variant === undefined && typeof element.icon === "string"
			? element.icon
			: "";
	const [choosing, setChoosing] = useState(false);
	// Who may only look opens and closes it for themselves.
	const [mine, setMine] = useState<boolean | null>(null);
	// Gone to from the list of headings or the search: it is shown, without a write.
	const revealed = usePluginOption(RevealPlugin, "open").includes(
		keyOf(element),
	);
	// A cursor that is in a folded box (a search, an undo) has to be seen.
	const holdsCursor = useEditorSelector(
		(e) => {
			const at = e.api.findPath(element);
			const cursor = e.selection?.anchor.path;
			return !!at && !!cursor && PathApi.isAncestor(at, cursor);
		},
		[element],
	);
	const stored = element.folded === true;
	const folded =
		!showsAll &&
		!revealed &&
		(readOnly ? (mine ?? stored) : stored && !holdsCursor);

	const set = (changes: Record<string, unknown>) => {
		const at = editor.api.findPath(element);
		if (at) editor.tf.setNodes(changes as Partial<TElement>, { at });
	};
	const fold = () => {
		if (revealed) {
			editor.setOption(
				RevealPlugin,
				"open",
				editor
					.getOption(RevealPlugin, "open")
					.filter((key) => key !== keyOf(element)),
			);
		}
		if (readOnly) {
			setMine(!folded);
			return;
		}
		if (folded) set({ folded: false });
		else {
			if (holdsCursor) editor.tf.deselect();
			set({ folded: true });
		}
	};
	const choose = (next: BoxKind) => {
		const at = editor.api.findPath(element);
		if (!at) return;
		editor.tf.withoutNormalizing(() => {
			editor.tf.setNodes({ variant: next } as Partial<TElement>, { at });
			if (element.icon !== undefined) editor.tf.unsetNodes("icon", { at });
		});
		setChoosing(false);
	};

	const symbol = own ? (
		<span className="text-[17px] leading-none">{own}</span>
	) : (
		<Icon aria-hidden className="size-[17px]" />
	);

	return (
		<PlateElement
			attributes={{
				...attributes,
				"data-plate-open-context-menu": true,
				"data-box": kind,
			}}
			className={[
				"nt-callout my-1.5 rounded-md px-3 py-2.5",
				className ?? "",
			].join(" ")}
			{...props}
		>
			{/* One row of its own: Plate may wrap what an element holds in another. */}
			<div className="flex w-full gap-2.5">
				<div className="select-none" contentEditable={false}>
					{readOnly ? (
						<span className="nt-callout-symbol flex size-6 items-center justify-center">
							{symbol}
						</span>
					) : (
						<Popover onOpenChange={setChoosing} open={choosing}>
							<PopoverTrigger asChild>
								<Button
									aria-label={`Change the kind of box (now ${name})`}
									className="nt-callout-symbol size-6 p-0"
									variant="ghost"
								>
									{symbol}
								</Button>
							</PopoverTrigger>
							<PopoverContent align="start" className="w-44 p-1">
								<fieldset aria-label="Kind of box" className="flex flex-col">
									{BOX_KINDS.map((other) => {
										const look = BOX_LOOKS[other];
										return (
											<Button
												aria-pressed={other === kind}
												className="nt-callout-choice h-8 justify-start gap-2 px-2"
												data-box={other}
												key={other}
												onClick={() => choose(other)}
												variant="ghost"
											>
												<look.Icon aria-hidden />
												{look.name}
											</Button>
										);
									})}
								</fieldset>
								{element.variant === undefined ? (
									<div className="mt-1 grid grid-cols-4 gap-1 border-border border-t pt-1">
										{EMOJIS.map((emoji) => (
											<Button
												aria-label={`Use ${emoji}`}
												className="size-8 text-[18px]"
												key={emoji}
												onClick={() => {
													set({ icon: emoji });
													setChoosing(false);
												}}
												variant="ghost"
											>
												{emoji}
											</Button>
										))}
									</div>
								) : null}
							</PopoverContent>
						</Popover>
					)}
				</div>
				<div className="min-w-0 flex-1">
					<button
						aria-expanded={!folded}
						className="nt-callout-head flex w-full select-none items-center gap-1.5 text-left font-semibold"
						contentEditable={false}
						onClick={fold}
						// The cursor stays where it is.
						onMouseDown={(event) => event.preventDefault()}
						type="button"
					>
						{name}
						{folded ? (
							<ChevronRightIcon aria-hidden className="ml-auto size-3.5" />
						) : (
							<ChevronDownIcon aria-hidden className="ml-auto size-3.5" />
						)}
					</button>
					<div className={folded ? "nt-folded" : undefined}>{children}</div>
				</div>
			</div>
		</PlateElement>
	);
}
