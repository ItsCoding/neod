import type { DropItemView } from "@neo/shared";
import clsx from "clsx";
import { useRef, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { useAppHost } from "@/features/native/app-host";
import { copyText, usePhoneDevice } from "@/lib/hooks";
import { ChangeDialog } from "./ChangeDialog";
import { close, type Draft, uploadsOf } from "./draft";
import type { Entry } from "./entry-model";
import { QrCode } from "./QrCode";
import { useDevices, useHistory, useLinks, useRooms } from "./queries";
import { percentOf, summaryOf } from "./summary";
import { TakeBack } from "./TakeBack";
import { useTransfers } from "./transfers";

const DAY_MS = 24 * 60 * 60 * 1000;

/** "Valid for 7 days, with a password." */
function rule(expiresAt: number, hasPassword: boolean): string {
	const days = Math.max(1, Math.round((expiresAt - Date.now()) / DAY_MS));
	return `Valid for ${days} ${days === 1 ? "day" : "days"}, ${hasPassword ? "with a password" : "no password"}.`;
}

/** What a device that was sent to has shown: all of the items, or not yet. */
function arrivedOn(items: DropItemView[], deviceId: string): boolean {
	return (
		items.length > 0 &&
		items.every((item) =>
			item.sends?.some(
				(send) => send.deviceId === deviceId && send.arrivedAt !== null,
			),
		)
	);
}

/** What happened: the link, the room, or where it is on the owner's devices. */
export function ResultCard({
	draft,
	entries,
	onOpenRoom,
}: {
	draft: Draft;
	entries: Entry[];
	onOpenRoom: (roomId: string) => void;
}) {
	const toast = useToast();
	const viewOnly = useViewLevel("drop");
	const links = useLinks();
	const rooms = useRooms();
	const devices = useDevices();
	const { transfers, cancel, dismiss, retry } = useTransfers();
	const phoneApp = useAppHost()?.kind === "phone";
	const phoneDevice = usePhoneDevice();
	const phone = phoneApp || phoneDevice;
	const [copied, setCopied] = useState(false);
	const [changing, setChanging] = useState(false);
	const [takingBack, setTakingBack] = useState(false);
	// whether the link or room was in its list: one that is gone from it since was removed
	const listed = useRef(false);
	// the whole history, never a search's: it says what arrived and what is still there
	const history = useHistory("");
	// when the oldest thing of this card was put in, once the history has shown it
	const since = useRef<number>(undefined);

	const { result } = draft;
	if (!result) return null;
	const uploads = uploadsOf(draft, transfers);
	const put = summaryOf(draft, uploads);
	const ids = [
		...uploads.flatMap((t) => (t.item ? [t.item.id] : [])),
		...draft.items.map((item) => item.id),
	];
	const items = history.data?.pages.flatMap((page) => page.items) ?? [];
	const made = items.filter((item) => ids.includes(item.id));
	if (made.length > 0) {
		since.current = Math.min(...made.map((item) => item.createdAt));
	}
	const link =
		result.type === "link" || result.type === "receive"
			? links.data?.find((one) => one.id === result.linkId)
			: undefined;
	const room =
		result.type === "room"
			? rooms.data?.find((one) => one.id === result.roomId)
			: undefined;
	const open =
		result.type === "link" ||
		result.type === "receive" ||
		result.type === "room";
	const entry = entries.find((one) =>
		result.type === "link" || result.type === "receive"
			? (one.kind === "link" || one.kind === "receive") &&
				one.id === result.linkId
			: result.type === "room"
				? one.kind === "room" && one.id === result.roomId
				: ids.length === 1 && one.kind === "device" && one.id === ids[0],
	);
	const done = () => close({ cancel, dismiss });

	// the card follows its link or room: one that is over is not shown with an address that no longer works
	if (link || room) listed.current = true;
	// what went to the owner's devices was taken back elsewhere: it is not in the history, and no later page could hold it
	const vanished =
		!open &&
		made.length === 0 &&
		since.current !== undefined &&
		history.data !== undefined &&
		(!history.hasNextPage ||
			items.some((item) => item.createdAt < (since.current as number)));
	const gone =
		vanished ||
		(result.type === "room"
			? room
				? room.state !== "open"
				: listed.current && rooms.data !== undefined
			: open
				? link
					? link.state !== "active"
					: listed.current && links.data !== undefined
				: false);
	if (gone) {
		const stopped = link?.stopped === true;
		const title = stopped
			? "The upload stopped"
			: result.type === "room"
				? "Room closed"
				: "Taken back";
		return (
			<section className="card dr-result" aria-label={title} aria-live="polite">
				<div className="dr-result-h">
					<span className={clsx("dr-badge", "is-warn")}>
						<Icon name={stopped ? "alert-triangle" : "undo"} />
					</span>
					<div className="min0">
						<h2>{title}</h2>
						<span className="dr-meta">{room?.title ?? put.name}</span>
					</div>
				</div>
				<div className="dr-result-b">
					<div className="dr-result-t">
						<p>
							{vanished
								? "It is not on your devices any more."
								: result.type === "room"
									? "Nobody can open it any more."
									: stopped
										? "The link does not work. Put the file in again to make a new one."
										: "The link does not work any more."}
						</p>
					</div>
				</div>
				<div className="dr-result-f">
					<Button onClick={done}>Send something else</Button>
				</div>
			</section>
		);
	}

	let tone = "ok";
	let icon: IconName = "check";
	let title = "On all your devices";
	let sub = `${put.name} · ${put.size}`;
	let say =
		"It stays in the list below on every device you sign in on, until you take it back.";
	if (result.type === "device") {
		const device = devices.data?.find((one) => one.id === result.id);
		if (arrivedOn(made, result.id)) {
			title = `Arrived on ${result.name}`;
			say = `neod on ${result.name} shows it now.`;
		} else if (device?.open) {
			title = `Sent to ${result.name}`;
			say = `neod on ${result.name} shows it in a moment.`;
		} else {
			tone = "warn";
			icon = "hourglass";
			title = `Waiting for ${result.name}`;
			say = `neod is not open on ${result.name}. It shows there the next time you open neod on it.`;
		}
	} else if (result.type === "link") {
		icon = "link";
		title = "Link ready";
		say = "Anyone with the link can download it.";
	} else if (result.type === "receive") {
		icon = "inbox";
		title = "Ready to receive files";
		sub = `${link?.title ?? "Your link"} · guests send to you`;
		say = "Anyone with the link can send you files. They see nothing of yours.";
	} else if (result.type === "room") {
		icon = "users";
		title = "Room ready";
		const count = room ? (room.ownFiles ?? 0) + (room.files ?? 0) : 0;
		sub = [
			room?.title ?? put.name,
			...(count > 0 ? [`${count} ${count === 1 ? "file" : "files"}`] : []),
		].join(" · ");
		say = "Everyone with the link can add and take files.";
	}
	const uploading = uploads.some((t) => t.state !== "done");
	const failed = uploads.find((t) => t.state === "error");
	const terms = result.type === "room" ? room : link;

	const copy = async (url: string) => {
		if (await copyText(url)) {
			setCopied(true);
			toast("Link copied", { kind: "success", duration: 1500 });
		} else
			toast("Could not copy. Mark the link and copy it.", { kind: "error" });
	};

	return (
		<section className="card dr-result" aria-label={title} aria-live="polite">
			<div className="dr-result-h">
				<span className={clsx("dr-badge", `is-${tone}`)}>
					<Icon name={icon} />
				</span>
				<div className="min0">
					<h2>{title}</h2>
					<span className="dr-meta">{sub}</span>
				</div>
			</div>
			<div className="dr-result-b">
				<div className="dr-result-t">
					{open ? (
						<div className="dr-linkrow">
							<div>
								<Input
									mono
									readOnly
									aria-label="Link"
									value={result.url}
									onFocus={(event) => event.target.select()}
								/>
							</div>
							<Button
								variant="primary"
								icon={copied ? "check" : "copy"}
								autoFocus
								onClick={() => void copy(result.url)}
							>
								{copied ? "Copied" : "Copy link"}
							</Button>
						</div>
					) : null}
					<p>{say}</p>
					{result.type === "link" && uploading ? (
						<>
							<p role={failed ? "alert" : "status"}>
								{failed
									? `The upload stopped at ${percentOf(uploads)} %. ${failed.error}`
									: "The file is still being uploaded. Whoever opens the link now is asked to look again."}
							</p>
							<Progress
								thin
								value={percentOf(uploads)}
								kind={failed ? "bad" : undefined}
								ariaLabel="Upload"
							/>
							{failed?.resumable ? (
								<div>
									<Button
										size="sm"
										icon="refresh"
										onClick={() => void retry(failed.id)}
									>
										Try again
									</Button>
								</div>
							) : failed ? (
								<p>
									This link will not work. Take it back and put the file in
									again.
								</p>
							) : null}
						</>
					) : null}
					{open && terms ? (
						<p className="dr-rule">
							<span>{rule(terms.expiresAt, terms.hasPassword)}</span>
							{viewOnly || !entry ? null : (
								<button
									type="button"
									className="btn btn-link"
									onClick={() => setChanging(true)}
								>
									Change
								</button>
							)}
						</p>
					) : null}
					{open && phone ? (
						<details className="dr-qrfold">
							<summary>
								<Icon name="qr-code" size="sm" />
								Show QR code
							</summary>
							<QrCode value={result.url} label="QR code of the link" />
						</details>
					) : null}
				</div>
				{open && !phone ? (
					<div className="dr-qrbox">
						<QrCode value={result.url} label="QR code of the link" />
						<span className="dr-help">Scan with a phone</span>
					</div>
				) : null}
			</div>
			<div className="dr-result-f">
				{viewOnly || !entry ? null : (
					<Button
						variant="ghost"
						icon="undo"
						onClick={() => setTakingBack(true)}
					>
						Take back
					</Button>
				)}
				{result.type === "room" ? (
					<Button icon="arrow-right" onClick={() => onOpenRoom(result.roomId)}>
						Open the room
					</Button>
				) : null}
				<Button onClick={done}>Send something else</Button>
			</div>
			{changing &&
			entry &&
			(entry.kind === "link" ||
				entry.kind === "receive" ||
				entry.kind === "room") ? (
				<ChangeDialog target={entry} onClose={() => setChanging(false)} />
			) : null}
			{takingBack && entry ? (
				<TakeBack
					entry={entry}
					onDone={done}
					onClose={() => setTakingBack(false)}
				/>
			) : null}
		</section>
	);
}
