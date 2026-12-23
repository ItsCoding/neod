import type { AttentionItem } from "@neo/shared";
import { useId, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { RebootDialog } from "@/features/settings/updates/RebootDialog";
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

// The owner has not seen the settle dialog yet (mocks/b/move-settle): until then a stuck move is only the server's text.
const SETTLE_APPROVED: boolean = false;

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
				{shown.map((item) => {
					const href = attentionHref(item);
					return (
						<li key={item.id} className="hm-attn-row" data-level={item.level}>
							<span
								className={item.level === "error" ? "hm-aic" : "hm-aic is-warn"}
							>
								<Icon name="alert-triangle" size="sm" />
							</span>
							<div className="hm-at">
								<h2>{item.title}</h2>
								<p className="hm-am">{item.detail}</p>
								{href ? (
									// The whole row opens the owning app for a mouse: an empty link stretched over the row. Keyboard and screen
									// readers have the Open link (and the title and detail stay readable).
									<NavLink
										href={href}
										className="hm-at-hit"
										tabIndex={-1}
										aria-hidden="true"
									/>
								) : null}
							</div>
							<div className="hm-acts">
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
				})}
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
