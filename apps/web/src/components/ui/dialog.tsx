import * as D from "@radix-ui/react-dialog";
import clsx from "clsx";
import {
	type ComponentPropsWithoutRef,
	type ReactElement,
	type ReactNode,
	useRef,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { useControllable, usePhoneDevice } from "@/lib/hooks";
import { useSheetPresence } from "@/lib/sheet-presence";
import { Banner } from "./banner";
import { Button } from "./button";
import { deferEscapeToLayer, useLayer, useLayerDialog } from "./layer";

const FIELDS =
	'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])';

/**
 * Where a dialog puts the focus when it opens (design rule 2; Radix would take the first tabbable, the close button):
 * an element marked `data-autofocus`, else the first form field of the body (the typed-confirm input), else the first
 * button of the footer (Cancel), else the first control of the body. Never the X.
 */
export function dialogInitialFocus(content: HTMLElement) {
	return (
		content.querySelector<HTMLElement>("[data-autofocus]") ??
		content.querySelector<HTMLElement>(`.dlg-b :is(${FIELDS})`) ??
		content.querySelector<HTMLElement>(".dlg-f button:not([disabled])") ??
		content.querySelector<HTMLElement>(
			'.dlg-b :is(a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"]))',
		)
	);
}

type ContentProps = Omit<
	ComponentPropsWithoutRef<typeof D.Content>,
	| "onInteractOutside"
	| "onEscapeKeyDown"
	| "onOpenAutoFocus"
	| "onCloseAutoFocus"
	| "children"
> &
	Record<`data-${string}`, string | undefined>;

/**
 * Root, portal, scrim and content of every dialog-like surface (Dialog, Sheet, ConfirmDialog, command palette).
 *
 * Without a layer provider (`./layer`) this is a plain modal Radix dialog portalled to `document.body`.
 * Inside a window layer it is modal to the window only:
 * - non-modal Radix root, portalled into the window's layer (which clips it to the window);
 * - Radix renders no `Overlay` in non-modal mode, so the scrim is a plain element here; clicking it
 *   dismisses (unless `persistent`), but a click anywhere else outside the dialog (another window, the
 *   Dock, a menu opened from the dialog) does not;
 * - Escape and a lost Tab focus are handled per window by `useLayerDialog`;
 * - a dialog that opens in a window that is not focused does not take focus away from the focused one.
 */
export function DialogShell({
	open,
	defaultOpen,
	onOpenChange,
	trigger,
	persistent,
	scrimClassName,
	contentProps,
	initialFocus,
	children,
}: {
	open?: boolean;
	defaultOpen?: boolean;
	onOpenChange?: (open: boolean) => void;
	trigger?: ReactElement;
	persistent?: boolean;
	/** Which element takes the focus when the dialog opens; without it Radix focuses the first tabbable one. */
	initialFocus?: (content: HTMLElement) => HTMLElement | null | undefined;
	scrimClassName: string;
	contentProps: ContentProps;
	children: ReactNode;
}) {
	const layer = useLayer();
	const [isOpen, setOpen] = useControllable(
		open,
		defaultOpen ?? false,
		onOpenChange,
	);
	// On a phone the dock slides away while a dialog (a bottom sheet there) is open.
	const phone = usePhoneDevice();
	useSheetPresence(isOpen && phone);
	const contentRef = useRef<HTMLDivElement>(null);
	const scrimRef = useRef<HTMLDivElement>(null);
	useLayerDialog({
		layer,
		open: isOpen,
		closable: !persistent,
		close: () => setOpen(false),
		content: contentRef,
	});
	const windowed = !layer.modal;
	const keepFocus = windowed
		? (event: Event) => {
				if (!layer.isActive()) event.preventDefault();
			}
		: undefined;
	const content = (
		<D.Content
			{...contentProps}
			ref={contentRef}
			onInteractOutside={
				windowed
					? (event) => {
							if (persistent || event.target !== scrimRef.current)
								event.preventDefault();
						}
					: (event) => {
							// A toast lies over the dialog but is outside it: tapping it is no tap on the scrim.
							const toast =
								event.target instanceof Element &&
								event.target.closest(".toasts") !== null;
							if (persistent || toast) event.preventDefault();
						}
			}
			onEscapeKeyDown={
				windowed
					? deferEscapeToLayer
					: persistent
						? (event) => event.preventDefault()
						: undefined
			}
			onOpenAutoFocus={(event) => {
				keepFocus?.(event);
				if (event.defaultPrevented || !initialFocus) return;
				event.preventDefault();
				const content = contentRef.current;
				if (!content) return;
				(initialFocus(content) ?? content).focus({ preventScroll: true });
			}}
			onCloseAutoFocus={keepFocus}
		>
			{children}
		</D.Content>
	);
	return (
		<D.Root open={isOpen} onOpenChange={setOpen} modal={layer.modal}>
			{trigger ? <D.Trigger asChild>{trigger}</D.Trigger> : null}
			<D.Portal container={layer.container}>
				{windowed ? (
					<div ref={scrimRef} className={scrimClassName}>
						{content}
					</div>
				) : (
					<D.Overlay className={scrimClassName}>{content}</D.Overlay>
				)}
			</D.Portal>
		</D.Root>
	);
}

export type DialogProps = {
	open?: boolean;
	defaultOpen?: boolean;
	onOpenChange?: (open: boolean) => void;
	/** Element that opens the dialog (must accept a ref and props). */
	trigger?: ReactElement;
	title: string;
	subtitle?: string;
	icon?: IconName;
	tone?: "bad";
	size?: "sm" | "md" | "lg" | "xl";
	/** Below 720 px the dialog is a bottom sheet; "full" makes it a full-screen page instead. */
	phone?: "sheet" | "full";
	/** Right panel on desktop, bottom sheet on phone. */
	drawer?: boolean;
	flush?: boolean;
	/** No close button, Esc or scrim dismissal. */
	persistent?: boolean;
	/** The header close button is shown but cannot be used (a call is running that closing would not cancel). */
	closeDisabled?: boolean;
	footer?: ReactNode;
	children?: ReactNode;
};

export function Dialog({
	open,
	defaultOpen,
	onOpenChange,
	trigger,
	title,
	subtitle,
	icon,
	tone,
	size = "md",
	phone = "sheet",
	drawer,
	flush,
	persistent,
	closeDisabled,
	footer,
	children,
}: DialogProps) {
	return (
		<DialogShell
			open={open}
			defaultOpen={defaultOpen}
			onOpenChange={onOpenChange}
			trigger={trigger}
			persistent={persistent}
			initialFocus={dialogInitialFocus}
			scrimClassName={clsx("dlg-scrim", drawer && "is-drawer")}
			contentProps={{
				className: clsx("dlg", drawer && "is-drawer"),
				"data-size": size,
				"data-phone": phone,
				...(subtitle ? {} : { "aria-describedby": undefined }),
			}}
		>
			<div className="dlg-grab" />
			<div className="dlg-h">
				{icon ? (
					<span className={clsx("dlg-icon", tone === "bad" && "is-bad")}>
						<Icon name={icon} />
					</span>
				) : null}
				<div className="min0">
					<D.Title asChild>
						<h2>{title}</h2>
					</D.Title>
					{subtitle ? (
						<D.Description asChild>
							<p>{subtitle}</p>
						</D.Description>
					) : null}
				</div>
				{persistent ? null : (
					<D.Close asChild>
						<button
							type="button"
							className="icon-btn dlg-x"
							aria-label="Close"
							disabled={closeDisabled}
						>
							<Icon name="x" />
						</button>
					</D.Close>
				)}
			</div>
			<div className={clsx("dlg-b", flush && "flush")}>{children}</div>
			{footer ? <div className="dlg-f">{footer}</div> : null}
		</DialogShell>
	);
}

/** Small dialog (bottom sheet on phone). */
export function Sheet(props: Omit<DialogProps, "size">) {
	return <Dialog size="sm" {...props} />;
}

/**
 * Confirmation dialog (design rule 2). `confirmText` makes the user type a word before the confirm button enables.
 *
 * `onConfirm` may return a promise: the dialog then stays open with the confirm button `loading` until it settles, shows the
 * error it rejects with inline (and stays open for another try), and closes on success. A callback that returns nothing closes
 * the dialog at once. Cancelling the password confirmation (`ConfirmCancelledError`) leaves the dialog as it was.
 */
export function ConfirmDialog({
	open,
	onOpenChange,
	title = "Are you sure?",
	message,
	confirmLabel = "Confirm",
	cancelLabel = "Cancel",
	danger,
	confirmText,
	confirmDisabled,
	onConfirm,
	trigger,
}: {
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	title?: string;
	message: ReactNode;
	confirmLabel?: string;
	cancelLabel?: string;
	danger?: boolean;
	confirmText?: string;
	/** The Confirm button ignores taps while this is true (e.g. just after the dialog opened). */
	confirmDisabled?: boolean;
	onConfirm: () => void | Promise<unknown>;
	trigger?: ReactElement;
}) {
	const [isOpen, setOpen] = useControllable(open, false, onOpenChange);
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const blocked = confirmText !== undefined && typed.trim() !== confirmText;
	const reset = () => {
		setTyped("");
		setError(undefined);
	};
	const confirm = async () => {
		if (busy) return;
		let pending: void | Promise<unknown>;
		try {
			pending = onConfirm();
		} catch (cause) {
			// A callback that throws before it returns a promise fails the same way as one that rejects.
			pending = Promise.reject(cause);
		}
		if (typeof (pending as Promise<unknown> | undefined)?.then !== "function") {
			reset();
			setOpen(false);
			return;
		}
		setBusy(true);
		setError(undefined);
		try {
			await pending;
			reset();
			setOpen(false);
		} catch (cause) {
			if (!isConfirmCancelled(cause)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};
	return (
		<Dialog
			open={isOpen}
			onOpenChange={(next) => {
				// A call that is running cannot be cancelled by closing the dialog: wait for its answer.
				if (busy && !next) return;
				if (!next) reset();
				setOpen(next);
			}}
			trigger={trigger}
			title={title}
			icon={danger ? "alert-triangle" : "info"}
			tone={danger ? "bad" : undefined}
			size="sm"
			closeDisabled={busy}
			footer={
				<>
					<D.Close asChild>
						<Button disabled={busy}>{cancelLabel}</Button>
					</D.Close>
					<Button
						variant={danger ? "danger" : "primary"}
						solid={danger}
						disabled={blocked || confirmDisabled === true}
						loading={busy}
						onClick={() => void confirm()}
					>
						{confirmLabel}
					</Button>
				</>
			}
		>
			<p className="muted" style={{ fontSize: 13, lineHeight: 1.55 }}>
				{message}
			</p>
			{confirmText !== undefined ? (
				<div className="field mt16">
					<label className="label" htmlFor="confirm-input">
						Type <code className="m">{confirmText}</code> to confirm
					</label>
					<input
						id="confirm-input"
						className="control mono"
						autoComplete="off"
						spellCheck={false}
						placeholder={confirmText}
						value={typed}
						disabled={busy}
						onChange={(e) => setTyped(e.target.value)}
					/>
				</div>
			) : null}
			{error ? (
				<div className="mt16">
					<Banner kind="error" title="Not done">
						{error}
					</Banner>
				</div>
			) : null}
		</Dialog>
	);
}
