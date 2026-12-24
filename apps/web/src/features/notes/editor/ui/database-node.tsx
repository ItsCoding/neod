// The block "Database" in the editor. What it shows is not part of the page: nothing done inside it reaches the text,
// and only its view and its filter are written into the page.
import "../../db/db.css";
import { BlockSelectionPlugin } from "@platejs/selection/react";
import { PathApi } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	useEditorRef,
	useFocused,
	useReadOnly,
	useSelected,
} from "platejs/react";
import {
	type KeyboardEvent,
	lazy,
	type RefObject,
	Suspense,
	type SyntheticEvent,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { Skeleton } from "@/components/ui/empty";
import { NotesBlockContext } from "../../db/block-host";
import {
	type DatabaseBlockElement,
	readDatabaseBlock,
} from "../database-element";

// The table and all it needs, only for a page that has such a block near the screen.
const DatabaseBlock = lazy(() => import("../../db/DatabaseBlock"));

/** True once the element came near what is on the screen. */
function useNear() {
	const box = useRef<HTMLDivElement>(null);
	const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
	useEffect(() => {
		const element = box.current;
		if (near || !element) return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((e) => e.isIntersecting)) setNear(true);
			},
			{ root: element.closest(".notes-editor"), rootMargin: "400px" },
		);
		observer.observe(element);
		return () => observer.disconnect();
	}, [near]);
	return [near, box] as const;
}

const stop = (event: SyntheticEvent) => event.stopPropagation();

/**
 * The browser keeps one list of undo steps for the whole document: "undo" in a cell's text field, once that field has
 * nothing left, reaches the page's text. With a block here, the text is only undone while the cursor is in it.
 */
function useUndoStaysOutside(box: RefObject<HTMLElement | null>) {
	useEffect(() => {
		const guard = (event: Event) => {
			if (!(event as InputEvent).inputType?.startsWith("history")) return;
			const root = box.current?.closest("[data-slate-editor]");
			const target = event.target as HTMLElement;
			if (!root?.contains(target) || target.matches("input, textarea")) return;
			if (document.activeElement === root) return;
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		document.addEventListener("beforeinput", guard, true);
		return () => document.removeEventListener("beforeinput", guard, true);
	}, [box]);
}

export function DatabaseElement(
	props: PlateElementProps<DatabaseBlockElement>,
) {
	const editor = useEditorRef();
	const pageReadOnly = useReadOnly();
	// Where Notes may only be looked at, the block writes nothing into the page either.
	const readOnly = useContext(NotesBlockContext).readOnly || pageReadOnly;
	const selected = useSelected();
	const focused = useFocused();
	const [near, box] = useNear();
	useUndoStaysOutside(box);
	const { element } = props;
	const read = readDatabaseBlock(element);

	const path = () => editor.api.findPath(element);
	const set = (attributes: Record<string, unknown>) => {
		const at = path();
		if (at) editor.tf.setNodes(attributes, { at });
	};

	/** The cursor goes to the line before or after the block. */
	const leave = (to: "up" | "down") => {
		const at = path();
		if (!at) return;
		const next = to === "up" ? PathApi.previous(at) : PathApi.next(at);
		if (!next || !editor.api.node(next)) return;
		const point = to === "up" ? editor.api.end(next) : editor.api.start(next);
		if (!point) return;
		// Out of the cell first: the cursor still in it would take the selection back into the block.
		(document.activeElement as HTMLElement | null)?.blur();
		window.getSelection()?.removeAllRanges();
		editor.tf.select(point);
		editor.tf.focus();
	};

	const select = () => {
		const id = element.id as string | undefined;
		if (!id) return;
		const selection = editor.getApi(BlockSelectionPlugin).blockSelection;
		selection.set(id);
		selection.focus();
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const command = event.ctrlKey || event.metaKey;
		const key = event.key.toLowerCase();
		// The app's own shortcuts go on to it; the editor must get nothing that edits.
		if (!command || "zyaxcvbiu".includes(key)) event.stopPropagation();
		// Popups and the entry's panel are elsewhere in the document.
		if (!event.currentTarget.contains(event.target as Node)) return;
		const target = event.target as HTMLElement;
		// Outside a text field, "select all" would select the whole page behind the table.
		if (command && key === "a" && !target.matches("input, textarea"))
			event.preventDefault();
		if (event.key === "Escape" && !event.defaultPrevented && !readOnly) {
			event.preventDefault();
			select();
		}
	};

	const at = readOnly
		? {}
		: {
				onView: (viewId: string) => set({ viewId }),
				onExtra: (extra: unknown) => {
					if (extra) set({ extra });
					else {
						const where = path();
						if (where) editor.tf.unsetNodes("extra", { at: where });
					}
				},
				onRemove: () => {
					const where = path();
					if (!where) return;
					editor.tf.removeNodes({ at: where });
					editor.tf.focus();
				},
			};

	return (
		<PlateElement {...props} className="db-block-outer">
			{/* biome-ignore lint/a11y/noStaticElementInteractions: keeps what happens inside from the editor */}
			<div
				className="db-block"
				contentEditable={false}
				data-current={(selected && focused) || undefined}
				onBeforeInput={stop}
				onBlur={stop}
				onClick={stop}
				onCompositionEnd={stop}
				onCompositionStart={stop}
				onContextMenu={stop}
				onCopy={stop}
				onCut={stop}
				onDoubleClick={stop}
				onDragStart={stop}
				onFocus={stop}
				onInput={stop}
				onKeyDown={onKeyDown}
				onMouseDown={stop}
				onPaste={stop}
				ref={box}
			>
				{near ? (
					<Suspense fallback={<Skeleton kind="rows" lines={4} />}>
						<DatabaseBlock
							databaseId={read.databaseId}
							place={{
								key: String(element.id ?? ""),
								viewId: read.viewId,
								extra: read.extra,
								extraUnknown: read.extraUnknown,
								onLeave: leave,
								...at,
							}}
						/>
					</Suspense>
				) : (
					<div className="db-block-wait" />
				)}
			</div>
			{props.children}
		</PlateElement>
	);
}
