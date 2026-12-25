// Tabs: a bar of names, and below it the blocks of the chosen tab. Which tab is shown is not stored.
import {
	EllipsisIcon,
	MoveLeftIcon,
	MoveRightIcon,
	PencilIcon,
	PlusIcon,
	Trash2Icon,
} from "lucide-react";
import { ElementApi, PathApi, type TElement } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	useEditorRef,
	useEditorSelector,
	usePath,
	usePluginOption,
	useReadOnly,
} from "platejs/react";
import { createContext, useContext, useEffect, useRef, useState } from "react";

import { Button } from "@/features/notes/editor/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogTitle,
} from "@/features/notes/editor/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/features/notes/editor/ui/dropdown-menu";
import {
	addTab,
	moveTab,
	removeTab,
	renameTab,
	sideOf,
	tabName,
} from "../drawn-transforms";
import { keyOf, RevealPlugin } from "../reveal";
import { useShowsAll } from "../use-drawn";
import { Broken } from "./guard";
import "./drawn.css";

/** The tab that is dragged. Its own kind, so that nothing else takes it. */
const DRAGGED = "application/x-neo-tab";

/** Which tab is shown; null: all of them. */
const Shown = createContext<number | null>(null);

export function TabsElement(props: PlateElementProps) {
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const showsAll = useShowsAll();
	const element = props.element as TElement;
	// Only elements are tabs: two devices that each delete one of two leave an empty text behind.
	const tabs = element.children.filter(ElementApi.isElement) as TElement[];
	// By id, so that the same tab stays chosen when another device adds or moves one.
	const [chosen, setChosen] = useState<{ id?: unknown; index: number }>({
		index: 0,
	});
	const byId = tabs.findIndex((tab) => !!tab.id && tab.id === chosen.id);
	const active =
		byId >= 0 ? byId : Math.max(0, Math.min(chosen.index, tabs.length - 1));
	const [renaming, setRenaming] = useState(false);
	const [asking, setAsking] = useState(false);
	const bar = useRef<HTMLDivElement>(null);
	const show = (index: number) => {
		setChosen({ id: tabs[index]?.id, index });
		setRenaming(false);
	};

	// The tab the cursor is in is the one that is shown (an undo, a search, the arrow keys).
	const cursorTab = useEditorSelector(
		(e) => {
			const at = e.api.findPath(element);
			const cursor = e.selection?.anchor.path;
			return at && cursor && PathApi.isAncestor(at, cursor)
				? (cursor[at.length] ?? -1)
				: -1;
		},
		[element],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only when the cursor moves to another tab
	useEffect(() => {
		if (cursorTab >= 0 && cursorTab !== active) show(cursorTab);
	}, [cursorTab]);

	// Gone to from the list of headings or the search.
	const revealed = usePluginOption(RevealPlugin, "open");
	// biome-ignore lint/correctness/useExhaustiveDependencies: only when something new is gone to
	useEffect(() => {
		const index = tabs.findIndex((tab) => revealed.includes(keyOf(tab)));
		if (index >= 0) show(index);
	}, [revealed]);

	const focusTab = (index: number) =>
		bar.current?.querySelectorAll<HTMLElement>('[role="tab"]')[index]?.focus();
	const choose = (index: number) => {
		// A cursor in the tab that goes out of sight would bring it back.
		if (cursorTab >= 0 && cursorTab !== index) editor.tf.deselect();
		show(index);
	};
	const move = (from: number, to: number) => {
		if (to < 0 || to >= tabs.length) return;
		setChosen({ id: tabs[from]?.id, index: to });
		moveTab(editor, element, from, to);
	};
	const current = tabs[active];
	const name = current ? tabName(current, active) : "";

	if (tabs.length === 0) return <Broken {...props} />;

	return (
		<PlateElement {...props} className="nt-tabs my-1.5 rounded-md">
			{showsAll ? null : (
				<div className="nt-tabs-bar select-none" contentEditable={false}>
					<div
						aria-label="Tabs"
						className="nt-tabs-list"
						ref={bar}
						role="tablist"
					>
						{tabs.map((tab, index) =>
							renaming && index === active ? (
								<input
									aria-label="Name of the tab"
									// biome-ignore lint/a11y/noAutofocus: the field was asked for
									autoFocus
									className="nt-tab-name"
									defaultValue={tabName(tab, index)}
									key={(tab.id as string) ?? index}
									maxLength={100}
									onBlur={() => setRenaming(false)}
									onChange={(event) =>
										renameTab(editor, tab, event.target.value)
									}
									onKeyDownCapture={(event) => {
										event.stopPropagation();
										if (event.key !== "Enter" && event.key !== "Escape") return;
										event.preventDefault();
										setRenaming(false);
										setTimeout(() => focusTab(index), 0);
									}}
								/>
							) : (
								<button
									aria-selected={index === active}
									className="nt-tab"
									draggable={!readOnly}
									key={(tab.id as string) ?? index}
									onClick={() => {
										if (index === active && !readOnly) setRenaming(true);
										else choose(index);
									}}
									onDragOver={(event) => {
										if (!event.dataTransfer.types.includes(DRAGGED)) return;
										event.preventDefault();
										event.stopPropagation();
									}}
									onDragStart={(event) => {
										event.stopPropagation();
										event.dataTransfer.setData(DRAGGED, String(index));
										event.dataTransfer.effectAllowed = "move";
									}}
									onDrop={(event) => {
										const from = event.dataTransfer.getData(DRAGGED);
										if (!from || readOnly) return;
										event.preventDefault();
										event.stopPropagation();
										move(Number(from), index);
									}}
									// Before the editor's shortcuts, which listen on the text and keep the arrows.
									onKeyDownCapture={(event) => {
										const step =
											event.key === "ArrowRight"
												? 1
												: event.key === "ArrowLeft"
													? -1
													: 0;
										if (step) {
											event.preventDefault();
											const to = index + step;
											if (to < 0 || to >= tabs.length) return;
											if (event.altKey && !readOnly) move(index, to);
											else choose(to);
											setTimeout(() => focusTab(to), 0);
										} else if (event.key === "F2" && !readOnly) {
											event.preventDefault();
											show(index);
											setRenaming(true);
										} else if (event.key === "Delete" && !readOnly) {
											event.preventDefault();
											show(index);
											setAsking(true);
										}
										event.stopPropagation();
									}}
									role="tab"
									tabIndex={index === active ? 0 : -1}
									type="button"
								>
									{tabName(tab, index)}
								</button>
							),
						)}
					</div>
					{readOnly ? null : (
						<>
							<Button
								aria-label="Add a tab"
								className="size-7 shrink-0 p-0"
								onClick={() => {
									const index = addTab(editor, element);
									setChosen({ index });
								}}
								variant="ghost"
							>
								<PlusIcon />
							</Button>
							<DropdownMenu modal={false}>
								<DropdownMenuTrigger asChild>
									<Button
										aria-label={`Actions of the tab ${name}`}
										className="size-7 shrink-0 p-0"
										variant="ghost"
									>
										<EllipsisIcon />
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent
									align="end"
									onCloseAutoFocus={(event) => event.preventDefault()}
								>
									<DropdownMenuItem
										// After the menu has closed, so that the field keeps the focus.
										onSelect={() => setTimeout(() => setRenaming(true), 0)}
									>
										<PencilIcon />
										Rename
									</DropdownMenuItem>
									<DropdownMenuItem
										disabled={active === 0}
										onSelect={() => move(active, active - 1)}
									>
										<MoveLeftIcon />
										Move left
									</DropdownMenuItem>
									<DropdownMenuItem
										disabled={active === tabs.length - 1}
										onSelect={() => move(active, active + 1)}
									>
										<MoveRightIcon />
										Move right
									</DropdownMenuItem>
									<DropdownMenuItem
										onSelect={() => setTimeout(() => setAsking(true), 0)}
									>
										<Trash2Icon />
										Delete tab…
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						</>
					)}
				</div>
			)}
			<Shown.Provider value={showsAll ? null : active}>
				<div className="nt-tabs-body">{props.children}</div>
			</Shown.Provider>
			<Dialog onOpenChange={setAsking} open={asking}>
				<DialogContent>
					<DialogTitle>Delete the tab “{name}”?</DialogTitle>
					<DialogDescription>
						Everything in this tab is deleted with it
						{tabs.length === 1
							? ", and as it is the only tab, the whole block."
							: "."}
					</DialogDescription>
					<DialogFooter>
						<Button onClick={() => setAsking(false)} variant="outline">
							Cancel
						</Button>
						<Button
							onClick={() => {
								setAsking(false);
								editor.tf.deselect();
								setChosen({ index: Math.max(0, active - 1) });
								removeTab(editor, element, active);
							}}
							variant="destructive"
						>
							Delete tab
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</PlateElement>
	);
}

export function TabElement(props: PlateElementProps) {
	const shown = useContext(Shown);
	const path = usePath();
	const hidden = shown !== null && path.at(-1) !== shown;
	return (
		<PlateElement {...props} className={hidden ? "nt-folded" : "nt-tab-panel"}>
			{props.children}
		</PlateElement>
	);
}

/** The name of a tab stands in the bar; in the page it is only shown where all tabs are. */
export function TabTitleElement(props: PlateElementProps) {
	const shown = useContext(Shown);
	const before = sideOf(props.element, "added");
	const after = sideOf(props.element, "removed");
	return (
		<PlateElement {...props}>
			<div
				className={shown === null ? "nt-tab-heading" : "nt-folded"}
				contentEditable={false}
			>
				{before && after && before !== after ? (
					<>
						<del>{before}</del>
						<ins>{after}</ins>
					</>
				) : (
					after || before
				)}
			</div>
			{props.children}
		</PlateElement>
	);
}
