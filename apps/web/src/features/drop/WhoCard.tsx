import { useId, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Choices, DeviceList, offReasons } from "./Choices";
import {
	type Choice,
	choose,
	close,
	type Draft,
	pick,
	uploadsOf,
	useDraftContext,
	useWaiting,
} from "./draft";
import { useDropSettings } from "./queries";
import { doing, percentOf, summaryOf, working } from "./summary";
import { useTransfers } from "./transfers";

/** How many names of a card are shown before "and more". */
const NAMES_SHOWN = 3;

/**
 * The names of what a card holds, when it is more than one thing: nothing goes anywhere unnamed. All of them while a choice
 * for other people is open.
 */
function Names({ names, open }: { names: string[]; open: boolean }) {
	const [asked, setAll] = useState(false);
	const shown = asked || open ? names : names.slice(0, NAMES_SHOWN);
	return (
		<ul className="dr-names" aria-label="What is on it">
			{shown.map((name, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: two files may have one name, and the list only grows
				<li key={i}>{name}</li>
			))}
			{names.length > shown.length ? (
				<li>
					<button
						type="button"
						className="btn btn-link"
						onClick={() => setAll(true)}
					>
						and {names.length - shown.length} more
					</button>
				</li>
			) : null}
		</ul>
	);
}

export function WhoCard({
	draft,
	onAddMore,
}: {
	draft: Draft;
	/** Opens the file picker; what is chosen joins this card. */
	onAddMore: () => void;
}) {
	const ctx = useDraftContext();
	const settings = useDropSettings();
	const { transfers, cancel, dismiss, retry } = useTransfers();
	const waiting = useWaiting();
	const askId = useId();
	const uploads = uploadsOf(draft, transfers);
	const { name, names, noun, size, icon, text } = summaryOf(draft, uploads);
	const failed = uploads.filter((t) => t.state === "error");
	const uploading = uploads.some((t) => t.state !== "done");
	const percent = percentOf(uploads);
	const publicAddress = !(
		settings.data !== undefined && !settings.data.publicHostname
	);
	const onChoose = (to: Choice) => choose(to, ctx);
	const forOthers = draft.picked === "link" || draft.picked === "room";
	/** The public choice that still asks: several things are not given an address by one press. */
	const confirm =
		(draft.picked === "link" || draft.picked === "room") &&
		!draft.choice &&
		(names.length > 1 || draft.rest)
			? draft.picked
			: undefined;
	const stop = uploading ? "Stop the upload" : "Close";

	const said = failed.length
		? `The upload stopped at ${percent} %. ${failed[0]?.error}`
		: draft.busy
			? working(draft)
			: uploading
				? `Uploading ${percent} %. ${draft.choice ? `${doing(draft, draft.choice)} when it is done.` : "You can choose already."}`
				: size;

	return (
		<section className="card dr-who" aria-label="Who is it for">
			<div className="dr-head">
				<span className="drp-item-ic">
					<Icon name={icon} />
				</span>
				<div className="dr-head-t">
					<b>{name}</b>
					<span
						className={failed.length ? "dr-meta dr-bad" : "dr-meta"}
						role={failed.length ? "alert" : "status"}
					>
						{said}
					</span>
				</div>
				{failed.length ? (
					<Button
						size="sm"
						icon="refresh"
						onClick={() => {
							for (const t of failed) void retry(t.id);
						}}
					>
						Try again
					</Button>
				) : null}
				{draft.busy || draft.shared ? null : (
					<>
						<Button size="sm" variant="ghost" icon="plus" onClick={onAddMore}>
							Add more
						</Button>
						<Button
							size="sm"
							variant="ghost"
							icon="x"
							iconOnly
							aria-label={stop}
							title={stop}
							onClick={() => close({ cancel, dismiss }, true)}
						/>
					</>
				)}
			</div>
			{names.length > 1 ? <Names names={names} open={forOthers} /> : null}
			{uploading ? (
				<div className="dr-prog">
					<Progress
						thin
						value={percent}
						kind={failed.length ? "bad" : undefined}
						ariaLabel="Upload"
					/>
				</div>
			) : null}
			{draft.after ? (
				<p className="dr-help dr-after">
					This is a new card. The one before{" "}
					{waiting.length > 0 ? "is still being made." : "is done."}
				</p>
			) : null}
			{draft.shared || draft.busy ? null : (
				<div className="dr-ask">
					<h2 id={askId}>Who is it for?</h2>
					<Choices
						labelledBy={askId}
						picked={draft.picked}
						off={offReasons({
							publicAddress,
							text,
							fromGuest: false,
						})}
						onPick={(who) => {
							if (who === "device") {
								pick(draft.picked === "device" ? undefined : "device");
							} else if (names.length > 1) {
								pick(who);
							} else {
								onChoose({ who });
							}
						}}
					/>
					{draft.picked === "device" ? (
						<DeviceList onChoose={onChoose} />
					) : null}
					{confirm ? (
						<div>
							<Button
								variant="primary"
								onClick={() => onChoose({ who: confirm })}
							>
								{draft.rest
									? "Make a link for the rest"
									: confirm === "link"
										? `Make a link for ${names.length} ${noun}`
										: `Make a room with ${names.length} ${noun}`}
							</Button>
						</div>
					) : null}
					{publicAddress ? null : (
						<Banner kind="info" title="Links and rooms need a public address">
							Set one up once, then others can open what you share.
							<span className="dr-setup">
								<Button size="sm" asChild>
									<NavLink href="/drop/settings">Set it up</NavLink>
								</Button>
							</span>
						</Banner>
					)}
					{draft.error ? (
						<Banner kind="error" title="That did not work">
							{draft.error}
						</Banner>
					) : null}
					<p className="dr-help">
						Choose nothing and it stays here, for your own devices.
					</p>
				</div>
			)}
		</section>
	);
}
