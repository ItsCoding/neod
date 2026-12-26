import clsx from "clsx";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { errorText, isConfirmCancelled } from "@/lib/errors";

export type ToastKind = "success" | "error" | "warn" | "info" | "busy";
export type ToastOptions = {
	kind?: ToastKind;
	sub?: string;
	/** `keep`: clicking the action does not dismiss the toast (its action may be refused and has to stay available). */
	action?: { label: string; onClick?: () => void; keep?: boolean };
	/**
	 * ms; 0 keeps it until dismissed. Success and info default to 4 s. Errors and warnings stay until dismissed; a duration
	 * given for them is raised to at least 10 s. Busy toasts stay until updated.
	 */
	duration?: number;
};
export type ToastHandle = {
	update: (message: string, options?: ToastOptions) => void;
	/** Ends this toast with a new one, which is shown also when this one was dismissed or pushed out in the meantime. */
	replace: (message: string, options?: ToastOptions) => void;
	dismiss: () => void;
};
type ToastItem = { id: number; message: string; options: ToastOptions };

/** Shows a toast. `error` is the failure form: the title says what failed, the server's reason goes into the sub line. */
export type ToastFn = ((
	message: string,
	options?: ToastOptions,
) => ToastHandle) & {
	error: (
		title: string,
		error: unknown,
		options?: Omit<ToastOptions, "kind" | "sub">,
	) => ToastHandle;
};

const ICONS: Record<ToastKind, IconName> = {
	success: "check-circle",
	error: "x-circle",
	warn: "alert-triangle",
	info: "info",
	busy: "loader",
};
const MAX_TOASTS = 5;
const SHORT_MS = 4_000;
const MIN_ATTENTION_MS = 10_000;
let nextId = 0;

const ToastContext = createContext<ToastFn | null>(null);

export function useToast(): ToastFn {
	const toast = useContext(ToastContext);
	if (!toast) throw new Error("useToast needs a <ToastProvider>");
	return toast;
}

/** `toastError(title, error)`: an error toast with the server's reason, for `onError` handlers. */
export function useToastError() {
	return useToast().error;
}

/** Errors and warnings need to be read: they do not time out on their own. */
const needsAttention = (kind: ToastKind) => kind === "error" || kind === "warn";

/** How long a toast stays; null: until dismissed or updated. */
function lifetime(kind: ToastKind, duration: number | undefined) {
	if (kind === "busy" || duration === 0) return null;
	if (needsAttention(kind))
		return duration === undefined ? null : Math.max(duration, MIN_ATTENTION_MS);
	return duration ?? SHORT_MS;
}

function Toast({
	item,
	onDismiss,
}: {
	item: ToastItem;
	onDismiss: () => void;
}) {
	const { message, options } = item;
	const kind = options.kind ?? "info";
	const [out, setOut] = useState(false);
	// Hovering or focusing an error or warning stops its clock, so a reason can be read (and selected) in peace. A success or
	// info toast does not wait: it can appear under a pointer that rests where the owner just clicked (or a finger), and would stay.
	const [paused, setPaused] = useState(false);
	const fading = useRef<ReturnType<typeof setTimeout>>(undefined);
	const dismiss = useCallback(() => {
		setOut(true);
		clearTimeout(fading.current);
		fading.current = setTimeout(onDismiss, 200);
	}, [onDismiss]);
	useEffect(() => () => clearTimeout(fading.current), []);
	const ms = lifetime(kind, options.duration);
	const budget = useRef<{ ms: number | null; left: number }>({
		ms,
		left: ms ?? 0,
	});
	useEffect(() => {
		if (budget.current.ms !== ms) budget.current = { ms, left: ms ?? 0 };
		if (ms === null || paused) return;
		const started = Date.now();
		const timer = setTimeout(dismiss, budget.current.left);
		return () => {
			clearTimeout(timer);
			budget.current.left -= Date.now() - started;
		};
	}, [ms, paused, dismiss]);
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the handlers only pause the clock; the toast's own buttons stay the controls
		<div
			className={clsx("toast", `is-${kind}`, out && "is-out")}
			role={needsAttention(kind) ? "alert" : "status"}
			onMouseEnter={() => setPaused(needsAttention(kind))}
			onMouseLeave={() => setPaused(false)}
			onFocus={() => setPaused(needsAttention(kind))}
			onBlur={() => setPaused(false)}
		>
			<span className="ti">
				<Icon name={ICONS[kind]} spin={kind === "busy"} />
			</span>
			<div className="tx">
				{message}
				{options.sub ? <small>{options.sub}</small> : null}
			</div>
			{options.action ? (
				<button
					type="button"
					className="ta"
					onClick={() => {
						options.action?.onClick?.();
						if (!options.action?.keep) dismiss();
					}}
				>
					{options.action.label}
				</button>
			) : null}
			<button
				type="button"
				className="tc"
				aria-label="Dismiss"
				onClick={dismiss}
			>
				<Icon name="x" size="sm" />
			</button>
		</div>
	);
}

/** Over the limit the oldest toast that times out anyway goes first; an error is dropped only when nothing else can be. */
function trim(items: ToastItem[], max = MAX_TOASTS) {
	if (items.length <= max) return items;
	const droppable = items.findIndex(
		(t) => !needsAttention(t.options.kind ?? "info"),
	);
	return items.filter((_, i) => i !== (droppable === -1 ? 0 : droppable));
}

export function ToastProvider({ children }: { children: ReactNode }) {
	const [items, setItems] = useState<ToastItem[]>([]);
	const remove = useCallback(
		(id: number) => setItems((all) => all.filter((t) => t.id !== id)),
		[],
	);
	const toast = useMemo(() => {
		const show = (message: string, options: ToastOptions = {}): ToastHandle => {
			const id = ++nextId;
			setItems((all) => trim([...all, { id, message, options }]));
			return {
				update: (next, patch = {}) =>
					setItems((all) =>
						all.map((t) =>
							t.id === id
								? { id, message: next, options: { ...t.options, ...patch } }
								: t,
						),
					),
				replace: (next, patch = {}) => {
					const item = { id: ++nextId, message: next, options: patch };
					// the new one is never the one pushed out
					setItems((all) => [
						...trim(
							all.filter((t) => t.id !== id),
							MAX_TOASTS - 1,
						),
						item,
					]);
				},
				dismiss: () => remove(id),
			};
		};
		const error: ToastFn["error"] = (title, cause, options) => {
			// Cancelling the password confirmation is the owner's choice, not a failure.
			if (isConfirmCancelled(cause))
				return { update: () => {}, replace: () => {}, dismiss: () => {} };
			return show(title, { ...options, kind: "error", sub: errorText(cause) });
		};
		return Object.assign(show, { error });
	}, [remove]);
	const attention = (list: ToastItem[], yes: boolean) =>
		list.filter((t) => needsAttention(t.options.kind ?? "info") === yes);
	const render = (list: ToastItem[]) =>
		list.map((item) => (
			<Toast key={item.id} item={item} onDismiss={() => remove(item.id)} />
		));
	return (
		<ToastContext.Provider value={toast}>
			{children}
			{/* A toast lies over dialogs, sheets and menus but is outside them, and those close on a press outside: the press ends
			here, and a press on a button of a toast takes no focus from what is open. */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: it only keeps presses on the toasts from the page behind */}
			<div
				className="toasts"
				onPointerDown={(event) => event.stopPropagation()}
				onMouseDown={(event) => {
					if ((event.target as Element).closest("button, a"))
						event.preventDefault();
				}}
			>
				{/* Failures and warnings are announced at once, everything else politely. */}
				<div className="toast-group" aria-live="assertive">
					{render(attention(items, true))}
				</div>
				<div className="toast-group" aria-live="polite">
					{render(attention(items, false))}
				</div>
			</div>
		</ToastContext.Provider>
	);
}
