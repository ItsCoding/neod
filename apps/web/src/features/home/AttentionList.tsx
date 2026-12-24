import { type AttentionItem, SETTLE_APPROVED } from "@neo/shared";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { RebootDialog } from "@/features/settings/updates/RebootDialog";
import { copyText } from "@/lib/hooks";
import { attentionHref } from "./AttentionCard";
import { FirmwareChoice } from "./FirmwareChoice";
import { moveUuidOf, SettleMoveDialog } from "./SettleMoveDialog";

/** The rows the list shows before "N more" (spec section 8, Overview item 4: desktop and phone alike). */
export const ATTENTION_ROWS = 3;

/** The Reboot button of an item that waits for one (the encrypted state: auto-update does not reboot by itself). It asks first. */
function RebootAction() {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button
				variant="danger"
				size="sm"
				icon="power"
				onClick={() => setOpen(true)}
			>
				Reboot…
			</Button>
			{open ? <RebootDialog onClose={() => setOpen(false)} /> : null}
		</>
	);
}

/** The "Settle this move" button of a move that cannot finish by itself: it opens what neod sees and what settling does (nothing is deleted). */
function SettleMoveAction({ itemId }: { itemId: string }) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button
				variant="danger"
				size="sm"
				icon="alert-triangle"
				onClick={() => setOpen(true)}
			>
				Settle this move…
			</Button>
			{open ? (
				<SettleMoveDialog
					uuid={moveUuidOf(itemId)}
					onClose={() => setOpen(false)}
				/>
			) : null}
		</>
	);
}

/** A command neod quotes in a text (`"sudo …"`), typed whole in its Terminal. */
const COMMAND = /"(sudo [^"]+)"/;

function Command({ text }: { text: string }) {
	const ref = useRef<HTMLElement>(null);
	const [copied, setCopied] = useState(false);
	return (
		<span className="hm-cmd">
			<code ref={ref}>{text}</code>
			<Button
				size="sm"
				icon="copy"
				aria-label={`Copy ${text}`}
				onClick={() =>
					void copyText(text).then((ok) => {
						if (ok) setCopied(true);
						// no clipboard for the page (plain http): the command is selected, ready to be copied by hand
						else if (ref.current)
							window.getSelection()?.selectAllChildren(ref.current);
					})
				}
			>
				{copied ? "Copied" : "Copy"}
			</Button>
		</span>
	);
}

/** The whole text of an opened item: its prose, and every command on a line of its own. */
function FullText({ text }: { text: string }) {
	return text.split(COMMAND).map((part, i) =>
		i % 2 ? (
			// biome-ignore lint/suspicious/noArrayIndexKey: the parts of one string never move
			<Command key={i} text={part} />
		) : (
			// the comma or full stop that followed a command would start the next line
			// biome-ignore lint/suspicious/noArrayIndexKey: the parts of one string never move
			<span key={i}>{i ? part.replace(/^[\s,.]+/, "") : part}</span>
		),
	);
}

/**
 * One item: what happened and one line of why. A why that does not fit its line (or carries commands) opens in place and
 * then shows all of it.
 */
function AttentionRow({ item }: { item: AttentionItem }) {
	const textId = useId();
	const textRef = useRef<HTMLParagraphElement>(null);
	const [open, setOpen] = useState(false);
	const [cut, setCut] = useState(false);
	const href = attentionHref(item);
	// measured while closed only; again when the window or the text changes
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new text is measured anew
	useLayoutEffect(() => {
		const line = textRef.current;
		if (!line || open) return;
		const measure = () =>
			setCut(
				line.scrollWidth > line.clientWidth ||
					line.scrollHeight > line.clientHeight,
			);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const watch = new ResizeObserver(measure);
		watch.observe(line);
		return () => watch.disconnect();
	}, [open, item.detail]);
	return (
		<li className="hm-attn-row" data-level={item.level} data-open={open}>
			<span className={item.level === "error" ? "hm-aic" : "hm-aic is-warn"}>
				<Icon name="alert-triangle" size="sm" />
			</span>
			<div className={open ? "hm-at is-open" : "hm-at"}>
				<h2>{item.title}</h2>
				<p className="hm-am" id={textId} ref={textRef}>
					{open ? <FullText text={item.detail} /> : item.detail}
				</p>
				{href && !open ? (
					// The whole row opens the owning app for a mouse: an empty link stretched over the row. Keyboard and screen
					// readers have the Open link (and the title and detail stay readable). Not over an open text: it is read and
					// selected there.
					<NavLink
						href={href}
						className="hm-at-hit"
						tabIndex={-1}
						aria-hidden="true"
					/>
				) : null}
			</div>
			<div className="hm-acts">
				{open || cut || COMMAND.test(item.detail) ? (
					<Button
						variant="ghost"
						size="sm"
						aria-expanded={open}
						aria-controls={textId}
						aria-label={`Details of ${item.title}`}
						onClick={() => setOpen((v) => !v)}
					>
						Details
						<span className="hm-chev" data-open={open}>
							<Icon name="chevron-down" size="sm" />
						</span>
					</Button>
				) : null}
				{item.action === "reboot" ? <RebootAction /> : null}
				{SETTLE_APPROVED && item.action === "settle-move" ? (
					<SettleMoveAction itemId={item.id} />
				) : null}
				{typeof item.action === "object" ? (
					<FirmwareChoice
						jobId={item.action.jobId}
						machine={item.action.machine}
						back={item.action.back}
					/>
				) : null}
				{href ? (
					<NavLink
						href={href}
						className="btn btn-sm"
						aria-label={`Open ${item.title}`}
					>
						Open
						<Icon name="arrow-up-right" size="sm" />
					</NavLink>
				) : null}
			</div>
		</li>
	);
}

/**
 * What needs the owner, in the status line: one compact row per item (what happened, one line of why, where to look), at most
 * three, then "N more" opens the rest and "Show fewer" folds them again. An item that waits for a reboot has the inline Reboot…;
 * one of a restore whose UEFI and TPM state waits for the owner has the owner's choices.
 */
export function AttentionList({ items }: { items: AttentionItem[] }) {
	const [all, setAll] = useState(false);
	const listId = useId();
	if (items.length === 0) return null;
	const shown = all ? items : items.slice(0, ATTENTION_ROWS);
	const hidden = items.length - ATTENTION_ROWS;
	return (
		<section className="hm-attn" aria-label="Needs attention">
			<ul className="hm-attn-list" id={listId}>
				{shown.map((item) => (
					<AttentionRow key={item.id} item={item} />
				))}
			</ul>
			{hidden > 0 ? (
				<button
					type="button"
					className="hm-attn-more"
					aria-expanded={all}
					aria-controls={listId}
					onClick={() => setAll((v) => !v)}
				>
					{all ? "Show fewer" : `${hidden} more`}
					<span className="hm-chev" data-open={all}>
						<Icon name="chevron-down" size="sm" />
					</span>
				</button>
			) : null}
		</section>
	);
}
