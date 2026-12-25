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
	usePluginOption,
	useReadOnly,
} from "platejs/react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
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
import { useNoteEditorEnv } from "../context";
import {
	addTab,
	moveTab,
	removeTab,
	renameTab,
	sideOf,
	tabName,
} from "../drawn-transforms";
import { focusText } from "../focus-text";
import { keyOf, RevealPlugin } from "../reveal";
import { useShowsAll } from "../use-drawn";
import { useHoldsCursor } from "../use-holds-cursor";
import { Broken } from "./guard";
import "./drawn.css";

/** The tab that is dragged. Its own kind, so that nothing else takes it. */
const DRAGGED = "application/x-neo-tab";

/**
 * Which tab is shown, by keyOf; null: all of them. Never by its place: a tab that was moved still has its old path when
 * it is drawn again.
 */
const Shown = createContext<unknown>(null);
/** Told by a tab that the cursor came into it. */
const CursorIn = createContext<(key: unknown) => void>(() => {});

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
	// Which tab a name field, a dialog or the menu is about: by the tab, never by its place, which other devices change.
	const [renaming, setRenaming] = useState<unknown>(null);
	const [asking, setAsking] = useState<unknown>(null);
	const menuFor = useRef<unknown>(null);
	/** The place the keyboard goes to after a tab was deleted. */
	const deleted = useRef<number | null>(null);
	const { notify } = useNoteEditorEnv();
	const placeOf = (key: unknown) =>
		key == null ? -1 : tabs.findIndex((tab) => keyOf(tab) === key);
	const renamed = placeOf(renaming);
	const asked = placeOf(asking);
	const gone = () => notify("That tab is not there any more.", "info");
	const lost =
		(renaming != null && renamed < 0) || (asking != null && asked < 0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: said once, when it goes
	useEffect(() => {
		if (!lost) return;
		setRenaming(null);
		setAsking(null);
		gone();
	}, [lost]);
	/** Runs for the tab the menu was opened for, or says that it is gone. */
	const forTab = (run: (index: number) => void) => {
		const index = placeOf(menuFor.current);
		if (index < 0) gone();
		else run(index);
	};
	const bar = useRef<HTMLDivElement>(null);
	/** How often the keyboard went from the bar into a tab. */
	const wentIn = useRef(0);
	const show = (index: number) => {
		setChosen({ id: tabs[index]?.id, index });
		setRenaming(null);
	};

	// Gone to from the list of headings or the search.
	const revealed = usePluginOption(RevealPlugin, "open");
	// biome-ignore lint/correctness/useExhaustiveDependencies: only when something new is gone to
	useEffect(() => {
		const index = tabs.findIndex((tab) => revealed.includes(keyOf(tab)));
		if (index >= 0) show(index);
	}, [revealed]);

	/** The keyboard into a tab: where the cursor was if it is in it, else at its start. */
	const into = (index: number) => {
		const path = editor.api.findPath(element);
		if (!path) return;
		wentIn.current++;
		// at once, so that the next key already lands in the tab
		flushSync(() => show(index));
		const at = [...path, index];
		const here = editor.selection?.anchor.path;
		if (!here || !PathApi.isAncestor(at, here))
			editor.tf.select(editor.api.start([...at, 1]) as never);
		focusText(editor);
	};
	const focusTab = (index: number) =>
		bar.current?.querySelectorAll<HTMLElement>('[role="tab"]')[index]?.focus();
	const choose = (index: number) => {
		// A cursor in the tab that goes out of sight would bring it back.
		const at = editor.api.findPath(element);
		const cursor = editor.selection?.anchor.path;
		if (
			at &&
			cursor &&
			PathApi.isAncestor(at, cursor) &&
			cursor[at.length] !== index
		)
			editor.tf.deselect();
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
							index === renamed ? (
								<input
									aria-label="Name of the tab"
									// biome-ignore lint/a11y/noAutofocus: the field was asked for
									autoFocus
									className="nt-tab-name"
									defaultValue={tabName(tab, index)}
									onFocus={(event) => event.target.select()}
									key={(tab.id as string) ?? index}
									maxLength={100}
									onBlur={() => setRenaming(null)}
									onChange={(event) =>
										renameTab(editor, tab, event.target.value)
									}
									onKeyDownCapture={(event) => {
										event.stopPropagation();
										if (event.key !== "Enter" && event.key !== "Escape") return;
										event.preventDefault();
										flushSync(() => setRenaming(null));
										focusTab(index);
									}}
								/>
							) : (
								<button
									aria-selected={index === active}
									className="nt-tab"
									draggable={!readOnly}
									key={(tab.id as string) ?? index}
									onClick={() => {
										if (index === active && !readOnly) setRenaming(keyOf(tab));
										else choose(index);
									}}
									onDragOver={(event) => {
										if (!event.dataTransfer.types.includes(DRAGGED)) return;
										event.preventDefault();
										event.stopPropagation();
									}}
									onDragStart={(event) => {
										event.stopPropagation();
										event.dataTransfer.setData(
											DRAGGED,
											String(tab.id ?? index),
										);
										event.dataTransfer.effectAllowed = "move";
									}}
									onDrop={(event) => {
										const from = event.dataTransfer.getData(DRAGGED);
										if (!from || readOnly) return;
										event.preventDefault();
										event.stopPropagation();
										const at = tabs.findIndex(
											(each, i) => String(each.id ?? i) === from,
										);
										if (at < 0) gone();
										else move(at, index);
									}}
									// Before the editor's shortcuts, which listen on the text and keep the arrows.
									onKeyDownCapture={(event) => {
										const step =
											event.key === "ArrowRight"
												? 1
												: event.key === "ArrowLeft"
													? -1
													: 0;
										const back =
											event.key === "ArrowDown" ||
											event.key === "Escape" ||
											(event.key === "F10" && event.altKey);
										if (back) {
											event.preventDefault();
											into(index);
										} else if (step) {
											event.preventDefault();
											const to = index + step;
											if (to < 0 || to >= tabs.length) return;
											if (event.altKey && !readOnly) {
												move(index, to);
												// once the bar is drawn in its new order, and only if the
												// keyboard has not gone on into the text meanwhile
												const before = wentIn.current;
												setTimeout(() => {
													if (wentIn.current === before) focusTab(to);
												}, 0);
											} else {
												// at once: later, it would take the keyboard back from
												// where the next key has put it
												choose(to);
												focusTab(to);
											}
										} else if (event.key === "F2" && !readOnly) {
											event.preventDefault();
											show(index);
											setRenaming(keyOf(tab));
										} else if (event.key === "Delete" && !readOnly) {
											event.preventDefault();
											show(index);
											setAsking(keyOf(tab));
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
							<DropdownMenu
								modal={false}
								onOpenChange={(open) => {
									if (open) menuFor.current = current && keyOf(current);
								}}
							>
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
										onSelect={() =>
											forTab((index) => {
												show(index);
												setTimeout(
													() => setRenaming(keyOf(tabs[index] as TElement)),
													0,
												);
											})
										}
									>
										<PencilIcon />
										Rename
									</DropdownMenuItem>
									<DropdownMenuItem
										disabled={active === 0}
										onSelect={() => forTab((index) => move(index, index - 1))}
									>
										<MoveLeftIcon />
										Move left
									</DropdownMenuItem>
									<DropdownMenuItem
										disabled={active === tabs.length - 1}
										onSelect={() => forTab((index) => move(index, index + 1))}
									>
										<MoveRightIcon />
										Move right
									</DropdownMenuItem>
									<DropdownMenuItem
										onSelect={() =>
											forTab((index) => {
												show(index);
												setTimeout(
													() => setAsking(keyOf(tabs[index] as TElement)),
													0,
												);
											})
										}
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
			<CursorIn.Provider
				// The tab the cursor is in is the one that is shown (an undo, a search, the arrow keys).
				value={(key) => {
					const index = placeOf(key);
					if (index >= 0 && index !== active) show(index);
				}}
			>
				<Shown.Provider
					value={showsAll || !tabs[active] ? null : keyOf(tabs[active])}
				>
					<div className="nt-tabs-body">{props.children}</div>
				</Shown.Provider>
			</CursorIn.Provider>
			<Dialog
				onOpenChange={(open) => {
					if (!open) setAsking(null);
				}}
				open={asked >= 0}
			>
				<DialogContent
					onCloseAutoFocus={(event) => {
						if (deleted.current === null) return;
						event.preventDefault();
						const to = deleted.current;
						deleted.current = null;
						setTimeout(() => focusTab(to), 0);
					}}
				>
					<DialogTitle>
						Delete the tab “{tabs[asked] ? tabName(tabs[asked], asked) : ""}”?
					</DialogTitle>
					<DialogDescription>
						Everything in this tab is deleted with it
						{tabs.length === 1
							? ", and as it is the only tab, the whole block."
							: "."}
					</DialogDescription>
					<DialogFooter>
						<Button onClick={() => setAsking(null)} variant="outline">
							Cancel
						</Button>
						<Button
							onClick={() => {
								setAsking(null);
								editor.tf.deselect();
								deleted.current = Math.max(0, asked - 1);
								setChosen({ index: Math.max(0, asked - 1) });
								removeTab(
									editor,
									element,
									element.children.indexOf(tabs[asked] as TElement),
								);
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
	const key = keyOf(props.element as TElement);
	const hidden = shown !== null && key !== shown;
	const holdsCursor = useHoldsCursor(props.element as TElement);
	const cursorIn = useContext(CursorIn);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only when the cursor comes into this tab
	useEffect(() => {
		if (holdsCursor) cursorIn(key);
	}, [holdsCursor]);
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
