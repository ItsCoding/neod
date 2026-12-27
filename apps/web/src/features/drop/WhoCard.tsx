import { useQueryClient } from "@tanstack/react-query";
import { useId, useRef } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatBytes } from "@/lib/format";
import { Choices, DeviceList, offReasons } from "./Choices";
import {
	type Choice,
	choose,
	close,
	type Draft,
	pick,
	uploadsOf,
} from "./draft";
import { iconFor } from "./entry-model";
import { useDropSettings, useItemActions } from "./queries";
import { type Transfer, useTransfers } from "./transfers";

/** What the draft holds, in one line each: its name, its size and how far it is. */
export function summaryOf(draft: Draft, uploads: Transfer[]) {
	const things = [
		...uploads.map((t) => ({
			name: t.name,
			size: t.total,
			kind: t.item?.kind ?? "file",
			files: t.item?.fileCount,
		})),
		...draft.items.map((item) => ({
			name: item.name,
			size: item.size,
			kind: item.kind,
			files: item.fileCount,
		})),
	];
	const size = things.reduce((sum, thing) => sum + thing.size, 0);
	const [first] = things;
	const one = things.length === 1 ? first : undefined;
	const text = one?.kind === "text";
	const count =
		one?.files === undefined
			? ""
			: `${one.files} ${one.files === 1 ? "file" : "files"}, `;
	return {
		name: one ? one.name : `${things.length} files`,
		size: text ? "Text" : `${count}${formatBytes(size)}`,
		icon: one ? iconFor(one.kind, one.name) : ("file-text" as const),
		text: things.some((thing) => thing.kind === "text"),
	};
}

export const percentOf = (uploads: Transfer[]): number => {
	const total = uploads.reduce((sum, t) => sum + t.total, 0);
	const sent = uploads.reduce((sum, t) => sum + t.sent, 0);
	return total === 0 ? 0 : Math.min(100, Math.floor((sent / total) * 100));
};

function doing(draft: Draft, choice: Choice): string {
	if (choice.who === "device") return `It goes to ${choice.name}`;
	if (choice.who === "room") return "The room is made";
	if (choice.who === "link") return "The link is made";
	return draft.items.length + draft.uploads.length === 1
		? "It is on all your devices"
		: "They are on all your devices";
}

function working(draft: Draft): string {
	if (draft.copied) {
		const { done, total } = draft.copied;
		const percent = total === 0 ? 0 : Math.floor((done / total) * 100);
		return `Copying for the link, ${percent} %.`;
	}
	if (draft.choice?.who === "room") return "Making the room";
	if (draft.choice?.who === "link") return "Making the link";
	return "Sending";
}

export function WhoCard({
	draft,
	onAddMore,
}: {
	draft: Draft;
	/** Opens the file picker; what is chosen joins this card. */
	onAddMore: () => void;
}) {
	const queryClient = useQueryClient();
	const confirmed = useRetryAfterConfirm();
	const toast = useToast();
	const settings = useDropSettings();
	const { transfers, cancel, dismiss, retry } = useTransfers();
	const { remove } = useItemActions();
	const askId = useId();
	const card = useRef<HTMLElement>(null);
	const uploads = uploadsOf(draft, transfers);
	const { name, size, icon, text } = summaryOf(draft, uploads);
	const failed = uploads.filter((t) => t.state === "error");
	const uploading = uploads.some((t) => t.state !== "done");
	const percent = percentOf(uploads);
	const publicAddress = !(
		settings.data !== undefined && !settings.data.publicHostname
	);
	const onChoose = (to: Choice) =>
		choose(to, {
			queryClient,
			confirmed,
			failed: (message) => toast(message, { kind: "error", duration: 10_000 }),
		});

	const said = failed.length
		? `The upload stopped at ${percent} %. ${failed[0]?.error}`
		: draft.busy
			? working(draft)
			: uploading
				? `Uploading ${percent} %. ${draft.choice ? `${doing(draft, draft.choice)} when it is done.` : "You can choose already."}`
				: size;

	return (
		<section className="card dr-who" aria-label="Who is it for" ref={card}>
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
							aria-label="Remove and start again"
							onClick={() =>
								close({ cancel, dismiss }, (id) => remove.mutate(id))
							}
						/>
					</>
				)}
			</div>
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
							} else {
								onChoose({ who });
							}
						}}
					/>
					{draft.picked === "device" ? (
						<DeviceList onChoose={onChoose} />
					) : null}
					{publicAddress ? null : (
						<Banner
							kind="info"
							title="Links and rooms need a public address"
							action={
								<Button size="sm" asChild>
									<NavLink href="/drop/settings">Set it up</NavLink>
								</Button>
							}
						>
							Set one up once, then others can open what you share.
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
