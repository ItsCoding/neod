import type { AttentionItem } from "@neo/shared";
import {
	type ReactNode,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { PowerDialog } from "@/features/settings/power/PowerDialog";
import { copyText } from "@/lib/hooks";
import { panelName, useHostInfo } from "@/lib/host";
import { useCover } from "@/lib/signed-out";
import { attentionHref } from "./attention";
import { FirmwareChoice } from "./FirmwareChoice";
import { SettleMoveButton, useSettleMove } from "./SettleMoveDialog";
import type { Connection } from "./useHostMetrics";

/** The Restart button of an item that waits for one (the encrypted state: auto-update does not reboot by itself). It asks first. */
function RebootAction() {
	const [open, setOpen] = useState(false);
	const host = useHostInfo().data;
	return (
		<>
			<Button
				variant="danger"
				size="sm"
				icon="power"
				onClick={() => setOpen(true)}
			>
				Restart…
			</Button>
			{open ? (
				<PowerDialog
					box="local"
					name={host ? panelName(host) : "this server"}
					action="reboot"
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
			{/* the button keeps its name, so its new word is said here */}
			<span role="status" className="sr-only">
				{copied ? "Copied" : ""}
			</span>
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
function AttentionRow({
	item,
	onSettle,
	onFollow,
}: {
	item: AttentionItem;
	onSettle: () => void;
	onFollow: (() => void) | undefined;
}) {
	const textId = useId();
	const textRef = useRef<HTMLParagraphElement>(null);
	const [open, setOpen] = useState(false);
	const [cut, setCut] = useState(false);
	const href = attentionHref(item);
	const follow = onFollow ? { onFollow } : {};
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
		<li
			className={item.action ? "hm-attn-row has-action" : "hm-attn-row"}
			data-level={item.level}
			data-open={open}
		>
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
						{...follow}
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
						<span className="hm-abtn-t">Details</span>
						<span className="hm-chev" data-open={open}>
							<Icon name="chevron-down" size="sm" />
						</span>
					</Button>
				) : null}
				{item.action === "reboot" ? <RebootAction /> : null}
				{item.action === "settle-move" ? (
					<SettleMoveButton onClick={onSettle} />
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
						{...follow}
					>
						<span className="hm-abtn-t">Open</span>
						<Icon name="arrow-up-right" size="sm" />
					</NavLink>
				) : null}
			</div>
		</li>
	);
}

/** How long the first connect may take before "Checking…" becomes "Not connected". */
const FIRST_CONNECT_MS = 5_000;

/** Whether the first connect is still under way and has not taken long. */
function useFirstConnect(conn: Connection): boolean {
	const [long, setLong] = useState(false);
	useEffect(() => {
		if (conn !== "connecting") {
			setLong(false);
			return;
		}
		const timer = setTimeout(() => setLong(true), FIRST_CONNECT_MS);
		return () => clearTimeout(timer);
	}, [conn]);
	return conn === "connecting" && !long;
}

/**
 * What stands where no item does. It says that all is well only while the page is connected and has read the list; in any
 * doubt it says what it does not know. "Not connected" is for a connection that was lost or could not be made.
 */
export function AttentionQuiet({
	pending,
	failed,
	conn,
}: {
	pending: boolean;
	failed: boolean;
	conn: Connection;
}) {
	const cover = useCover() === "signed-out";
	const first = useFirstConnect(conn);
	const doubt = cover
		? "Signed out"
		: failed
			? "Could not check what needs attention"
			: pending || first
				? "Checking…"
				: conn === "live"
					? null
					: "Not connected";
	return (
		<p className={doubt ? "hm-att-quiet" : "hm-att-quiet is-ok"}>
			<Icon name={doubt ? "alert-triangle" : "check-circle"} size="sm" />
			{doubt ?? "Nothing needs attention"}
		</p>
	);
}

/** How many rows of a scrolling list are out of sight above and below; kept right as it scrolls or a row changes size. */
function useRowsOutOfSight(items: readonly AttentionItem[]) {
	const ref = useRef<HTMLUListElement>(null);
	const [out, setOut] = useState({ above: 0, below: 0 });
	// biome-ignore lint/correctness/useExhaustiveDependencies: other items are other rows, to be watched and counted anew
	useLayoutEffect(() => {
		const list = ref.current;
		const rows = list ? ([...list.children] as HTMLElement[]) : [];
		const count = () => {
			const scrolls = !!list && list.scrollHeight > list.clientHeight;
			const top = list?.scrollTop ?? 0;
			const bottom = top + (list?.clientHeight ?? 0);
			// a pixel of play: positions are whole numbers, the scroll position need not be
			const above = scrolls
				? rows.filter((row) => row.offsetTop < top - 1).length
				: 0;
			const below = scrolls
				? rows.filter((row) => row.offsetTop + row.offsetHeight > bottom + 1)
						.length
				: 0;
			setOut((was) =>
				was.above === above && was.below === below ? was : { above, below },
			);
		};
		count();
		if (!list) return;
		list.addEventListener("scroll", count, { passive: true });
		const watch =
			typeof ResizeObserver === "undefined" ? null : new ResizeObserver(count);
		for (const element of [list, ...rows]) watch?.observe(element);
		return () => {
			list.removeEventListener("scroll", count);
			watch?.disconnect();
		};
	}, [items]);
	return { ref, ...out };
}

/**
 * What needs the owner: one compact row per item (what happened, one line of why, where to look). The list scrolls where it
 * stands, says how many rows are out of sight, and pages to them. An item that waits for a reboot has the inline Restart…; one of
 * a restore whose UEFI and TPM state waits for the owner has the owner's choices.
 */
export function AttentionList({
	items,
	empty = null,
	onFollow,
}: {
	items: AttentionItem[];
	/** Shown in place of the list while nothing is open. A dialog opened from an item stays either way. */
	empty?: ReactNode;
	/** A link of a row was taken: where a dialog that holds the list closes. */
	onFollow?: () => void;
}) {
	const listId = useId();
	const settle = useSettleMove();
	const { ref, above, below } = useRowsOutOfSight(items);
	const scrollTo = (top: (list: HTMLElement) => number) => {
		const list = ref.current;
		list?.scrollTo({ top: top(list) });
	};
	return (
		<>
			{items.length > 0 ? (
				<div className="hm-attn">
					<ul
						className="hm-attn-list"
						id={listId}
						ref={ref}
						aria-label="Open items"
						// biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keys that scroll have to reach it
						tabIndex={0}
					>
						{items.map((item) => (
							<AttentionRow
								key={item.id}
								item={item}
								onSettle={() => settle.open(item.id)}
								onFollow={onFollow}
							/>
						))}
					</ul>
					{above > 0 || below > 0 ? (
						<div className="hm-attn-foot">
							{above > 0 ? (
								<button
									type="button"
									className="hm-attn-more"
									aria-controls={listId}
									onClick={() => scrollTo(() => 0)}
								>
									{above} above
									<Icon name="chevron-up" size="sm" />
								</button>
							) : null}
							{below > 0 ? (
								<button
									type="button"
									className="hm-attn-more"
									aria-controls={listId}
									onClick={() =>
										scrollTo((list) => list.scrollTop + list.clientHeight)
									}
								>
									{below} more
									<Icon name="chevron-down" size="sm" />
								</button>
							) : null}
						</div>
					) : null}
				</div>
			) : (
				empty
			)}
			{settle.dialog}
		</>
	);
}
