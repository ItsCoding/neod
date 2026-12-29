import type { DropItemView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { Refreshing } from "@/components/ui/refreshing";
import { RetryButton } from "@/components/ui/retry-button";
import { useToast } from "@/components/ui/toast";
import { UsageBar } from "@/components/ui/usage-bar";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatBytes } from "@/lib/format";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../settings/format";
import { ChangeDialog } from "./ChangeDialog";
import { Compose } from "./Compose";
import { CreateRoomDialog } from "./CreateRoomDialog";
import { useCopyLink } from "./copy-link";
import { DropPage } from "./DropPage";
import {
	type Ended,
	type Entry,
	entriesOf,
	FILTERS,
	type Filter,
	type Fold,
	foldReceived,
	hasPassword,
	iconOf,
	inFilter,
	matches,
	metaOf,
	nameOf,
	stateOf,
} from "./entry-model";
import { NoHostnameNote, noAddressReason } from "./link-options";
import {
	refreshLinks,
	useDevices,
	useDropSettings,
	useHistory,
	useItemActions,
	useLinks,
	useMyDevice,
	useRooms,
	useUsage,
} from "./queries";
import { RoomView } from "./RoomView";
import { ShareDialog } from "./ShareDialog";
import { TakeBack } from "./TakeBack";
import { Transfers } from "./TransferList";
import { SEARCH_DEBOUNCE_MS, useDebounced } from "./use-debounced";

function Footer() {
	const usage = useUsage();
	if (!usage.data) return null;
	const { usedBytes, quotaBytes, encryptionNote, unknownFolders } = usage.data;
	const folder =
		usage.data.target === "disk"
			? "Drop's folder on the disk"
			: "Drop's NAS folder";
	// The server words it "not encrypted (NAS share)" or "(state lock off)": jargon for the owner (P-84).
	const unencrypted =
		!usage.data.encrypted && /^not encrypted/i.test(encryptionNote ?? "");
	return (
		<footer className="drp-foot">
			<UsageBar
				size="thin"
				legend={false}
				total={quotaBytes}
				segments={[
					{ label: "Used", value: usedBytes },
					{
						label: "Free",
						value: Math.max(0, quotaBytes - usedBytes),
						kind: "ghost",
					},
				]}
				format={formatBytes}
			/>
			<p className="drp-foot-note muted">
				{formatBytes(usedBytes)} of {formatBytes(quotaBytes)} used
				{unencrypted ? (
					<>
						{" · Files are stored unencrypted. "}
						<NavLink href="/drop/settings">Storage settings</NavLink>
					</>
				) : encryptionNote ? (
					` · ${encryptionNote}`
				) : null}
			</p>
			{unknownFolders > 0 ? (
				<p className="drp-foot-note muted">
					{unknownFolders === 1
						? `1 unknown folder in ${folder}, left alone`
						: `${unknownFolders} unknown folders in ${folder}, left alone`}
				</p>
			) : null}
		</footer>
	);
}

/** The buttons of one row. What changes something is left out where this network may only look. */
function RowActions({
	entry,
	viewOnly,
	unsure,
	copying,
	onCopyLink,
	onOpenRoom,
	onChange,
	onTakeBack,
	onShare,
}: {
	entry: Entry;
	viewOnly: boolean;
	/** The links or rooms could not be read: a file in the history may be handed out by one. */
	unsure: boolean;
	/** The address is being asked for. */
	copying: boolean;
	onCopyLink: () => void;
	onOpenRoom: () => void;
	onChange: () => void;
	onTakeBack: () => void;
	onShare: (item: DropItemView) => void;
}) {
	const toast = useToast();
	const { keep } = useItemActions();
	const name = nameOf(entry);
	const button = (
		label: string,
		icon:
			| "copy"
			| "edit"
			| "undo"
			| "trash"
			| "check"
			| "arrow-right"
			| "share-2",
		onClick: () => void,
		extra: { ghost?: boolean; loading?: boolean } = {},
	) => (
		<Button
			size="sm"
			icon={icon}
			variant={extra.ghost ? "ghost" : undefined}
			loading={extra.loading}
			aria-label={`${label}: ${name}`}
			onClick={onClick}
		>
			{label}
		</Button>
	);

	if (entry.kind === "device" || entry.kind === "received") {
		const { item } = entry;
		const href = `/api/drop/item/${encodeURIComponent(item.id)}/${item.kind === "folder" ? "zip" : "content"}`;
		return (
			<>
				{item.kind === "text" ? (
					button("Copy", "copy", () => {
						void copyText(item.text ?? "").then(() =>
							toast("Copied", { kind: "success", duration: 1500 }),
						);
					})
				) : (
					<Button size="sm" icon="download" asChild>
						<a href={href} download aria-label={`Download: ${name}`}>
							Download
						</a>
					</Button>
				)}
				{viewOnly ? null : entry.kind === "device" ? (
					<>
						{button("Share", "share-2", () => onShare(item))}
						{unsure
							? null
							: button("Take back", "undo", onTakeBack, { ghost: true })}
					</>
				) : (
					<>
						{!item.kept && item.expiresAt !== null
							? button("Keep", "check", () => keep.mutate(item.id), {
									loading: keep.isPending,
								})
							: button("Share", "share-2", () => onShare(item))}
						{button("Delete", "trash", onTakeBack, { ghost: true })}
					</>
				)}
			</>
		);
	}
	const canCopy =
		entry.kind === "room" ? entry.room.canCopy : entry.link.canCopy;
	return (
		<>
			{viewOnly ? null : (
				<Button
					size="sm"
					icon="copy"
					aria-label={`Copy link: ${name}`}
					disabledReason={
						canCopy
							? undefined
							: "neod cannot show this link again. Make a new one."
					}
					loading={copying}
					onClick={onCopyLink}
				>
					Copy link
				</Button>
			)}
			{entry.kind === "room" ? button("Open", "arrow-right", onOpenRoom) : null}
			{viewOnly ? null : (
				<>
					{button("Change", "edit", onChange)}
					{button("Take back", "undo", onTakeBack, { ghost: true })}
				</>
			)}
		</>
	);
}

function Row({
	entry,
	meta,
	state,
	children,
}: {
	entry: Entry;
	meta: string;
	state: ReturnType<typeof stateOf>;
	children: ReactNode;
}) {
	return (
		<li className="dr-row" data-kind={entry.kind}>
			<span className="drp-item-ic">
				<Icon name={iconOf(entry)} />
			</span>
			<div className="dr-main">
				<b title={nameOf(entry)}>
					{nameOf(entry)}
					{hasPassword(entry) ? (
						<span className="dr-lock" title="With a password">
							{" "}
							<Icon name="lock" />
							<span className="sr-only">with a password</span>
						</span>
					) : null}
				</b>
				<span className="dr-meta" title={meta}>
					{meta}
				</span>
			</div>
			<div className="dr-state">
				<span className="dr-word">
					<i
						className={`dot dot-${state.dot === "ok" ? "running" : state.dot}`}
						aria-hidden="true"
					/>
					{state.text}
				</span>
				{state.sub ? (
					<span className={clsx("dr-meta", state.soon && "dr-soon")}>
						{state.sub}
					</span>
				) : null}
			</div>
			<div className="dr-acts">{children}</div>
		</li>
	);
}

/** How many rows of an opened fold are drawn, and how many more each press adds. */
const FOLD_STEP = 50;

/** The older files of one link or room: one row that opens in place. */
function FoldRow({
	fold,
	atLeast,
	children,
}: {
	fold: Fold;
	/** Older pages of the history are not loaded, so there may be more. */
	atLeast: boolean;
	children: (entry: Entry) => ReactNode;
}) {
	const [shown, setShown] = useState(0);
	const open = shown > 0;
	const count = fold.entries.length.toLocaleString("en-GB");
	const from =
		fold.title || (fold.id.startsWith("room=") ? "a room" : "a link");
	const text = `${atLeast ? "At least " : ""}${count} more from ${from}`;
	return (
		<>
			<li className="dr-row dr-fold">
				<span className="drp-item-ic">
					<Icon name="layers" />
				</span>
				<div className="dr-main">
					<b title={text}>{text}</b>
					<span className="dr-meta">{formatBytes(fold.size)}</span>
				</div>
				<div className="dr-acts">
					<Button size="sm" icon="download" asChild>
						<a
							href={`/api/drop/received/zip?${fold.id}`}
							download
							aria-label={`Download all: ${from}`}
						>
							Download all
						</a>
					</Button>
					<Button
						size="sm"
						icon={open ? "chevron-down" : "chevron-right"}
						aria-expanded={open}
						aria-label={`${open ? "Show fewer" : "Show them"}: ${from}`}
						onClick={() => setShown(open ? 0 : FOLD_STEP)}
					>
						{open ? "Show fewer" : "Show them"}
					</Button>
				</div>
			</li>
			{fold.entries.slice(0, shown).map(children)}
			{open && fold.entries.length > shown ? (
				<li className="dr-row dr-fold">
					<Button size="sm" onClick={() => setShown(shown + FOLD_STEP)}>
						Show {Math.min(FOLD_STEP, fold.entries.length - shown)} more
					</Button>
				</li>
			) : null}
		</>
	);
}

/** The links and rooms that no longer work, folded away, with "Remove now". */
function EndedList({
	ended,
	viewOnly,
	files,
}: {
	ended: Ended[];
	viewOnly: boolean;
	/** What guests sent into each ended room that is still there. */
	files: ReadonlyMap<string, number>;
}) {
	const [open, setOpen] = useState(false);
	const [asking, setAsking] = useState<Ended>();
	const [removing, setRemoving] = useState<string>();
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	if (ended.length === 0) return null;

	const forget = async (one: Ended) => {
		await retryAfterConfirm(
			(): Promise<unknown> =>
				one.kind === "room"
					? trpcClient.drop.rooms.forget.mutate({ id: one.id })
					: trpcClient.drop.links.forget.mutate({ id: one.id }),
		);
		refreshLinks(queryClient);
	};
	const removeNow = (one: Ended) => {
		// Removing a room also removes what guests sent into it and nobody kept: that is asked first.
		if ((files.get(one.id) ?? 0) > 0) return setAsking(one);
		setRemoving(one.id);
		void forget(one)
			.catch((error) => toast.error("Could not remove it", error))
			.finally(() => setRemoving(undefined));
	};

	return (
		<div className="dr-ended">
			<button
				type="button"
				className="dr-ended-h"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				<Icon name={open ? "chevron-down" : "chevron-right"} />
				Ended ({ended.length})
			</button>
			{open ? (
				<>
					<p className="dr-help">
						Links and rooms that no longer work. They leave this list 30 days
						after they ended.
					</p>
					<ul className="dr-list" aria-label="Ended">
						{ended.map((one) => (
							<li key={`${one.kind}:${one.id}`} className="dr-row is-ended">
								<span className="drp-item-ic">
									<Icon name={one.icon} />
								</span>
								<div className="dr-main">
									<b>{one.name}</b>
									<span className="dr-meta">{one.what}</span>
								</div>
								<div className="dr-state">
									<span className="dr-word">
										<i className="dot dot-stopped" aria-hidden="true" />
										{one.how}
									</span>
								</div>
								<div className="dr-acts">
									{viewOnly ? null : (
										<Button
											size="sm"
											variant="ghost"
											icon="trash"
											loading={removing === one.id}
											aria-label={`Remove now: ${one.name}`}
											onClick={() => removeNow(one)}
										>
											Remove now
										</Button>
									)}
								</div>
							</li>
						))}
					</ul>
				</>
			) : null}
			{asking ? (
				<ConfirmDialog
					open
					danger
					title="Remove it now?"
					message="What guests sent into this room and you did not keep is deleted for good."
					confirmLabel="Remove now"
					onConfirm={() => forget(asking)}
					onOpenChange={(next) => !next && setAsking(undefined)}
				/>
			) : null}
		</div>
	);
}

/** Drop's one page: the place to put things in, and one list of what was sent and shared. */
function List({
	filter,
	setFilter,
	onOpenRoom,
}: {
	filter: Filter;
	setFilter: (next: Filter) => void;
	onOpenRoom: (id: string) => void;
}) {
	const viewOnly = useViewLevel("drop");
	const [sharing, setSharing] = useState<DropItemView>();
	const [query, setQuery] = useState("");
	const [changing, setChanging] = useState<Entry>();
	const [takingBack, setTakingBack] = useState<Entry>();
	const [making, setMaking] = useState(false);
	// The server is asked when typing pauses, and the list stays while the next answer is on its way (P-24).
	const searched = useDebounced(query, SEARCH_DEBOUNCE_MS).trim();
	const history = useHistory(searched);
	const links = useLinks();
	const rooms = useRooms();
	const devices = useDevices();
	// Asking registers this device, so "Share" on another device lists it.
	useMyDevice();
	const settings = useDropSettings();
	const copyLink = useCopyLink();

	const now = Date.now();
	const items = history.data?.pages.flatMap((page) => page.items) ?? [];
	const { entries, ended } = entriesOf(
		{ items, links: links.data ?? [], rooms: rooms.data ?? [] },
		now,
		{ roomItems: searched !== "" || filter === "mydevices" },
	);
	const shown = entries.filter(
		(entry) => inFilter(entry, filter) && matches(entry, searched),
	);
	const endedShown = ended.filter(
		(one) =>
			inFilter(one, filter) &&
			one.name.toLowerCase().includes(searched.toLowerCase()),
	);
	const noHostname =
		settings.data !== undefined && !settings.data.publicHostname;
	const failed = [
		{ query: history, title: "Could not load the history" },
		{ query: links, title: "Could not load the links" },
		{ query: rooms, title: "Could not load the rooms" },
	].filter((one) => one.query.isError);

	const row = (entry: Entry) => (
		<Row
			key={`${entry.kind}:${entry.id}`}
			entry={entry}
			meta={metaOf(entry, rooms.data ?? [], now)}
			state={stateOf(entry, devices.data ?? [], now)}
		>
			<RowActions
				entry={entry}
				viewOnly={viewOnly}
				unsure={links.data === undefined || rooms.data === undefined}
				copying={copyLink.asking(entry.id)}
				onCopyLink={() =>
					void copyLink.copy(
						entry.kind === "room" ? "room" : "link",
						entry.id,
						nameOf(entry),
					)
				}
				onOpenRoom={() => onOpenRoom(entry.id)}
				onChange={() => setChanging(entry)}
				onTakeBack={() => setTakingBack(entry)}
				onShare={setSharing}
			/>
		</Row>
	);

	let body: ReactNode;
	if (history.isPending || links.isPending || rooms.isPending)
		body = <Skeleton kind="rows" lines={3} />;
	else if (shown.length > 0)
		body = (
			<ul className="dr-list" aria-label="Sent and shared">
				{searched
					? // what was found is shown, not folded away
						shown.map(row)
					: foldReceived(shown, {
							links: links.data ?? [],
							rooms: rooms.data ?? [],
						}).map((one) =>
							"entry" in one ? (
								row(one.entry)
							) : (
								<FoldRow
									key={`fold:${one.fold.id}`}
									fold={one.fold}
									atLeast={history.hasNextPage}
								>
									{row}
								</FoldRow>
							),
						)}
			</ul>
		);
	else if (failed.length > 0) body = null;
	else if (entries.length === 0 && ended.length === 0 && !searched)
		body = (
			<Empty
				icon="inbox"
				title="Nothing sent yet"
				text="What you send or share shows here, with who it is for and how far it got."
			/>
		);
	// only ended ones to show: they are below
	else if (endedShown.length > 0) body = null;
	else body = <p className="empty-line">Nothing found.</p>;

	return (
		<>
			<Compose entries={entries} onOpenRoom={onOpenRoom} />
			{noHostname && (filter === "links" || filter === "rooms") ? (
				<NoHostnameNote what={filter} link />
			) : null}
			<Transfers />
			<section className="dr-listbox" aria-label="Sent and shared">
				<div className="dr-lh">
					<h2>Sent and shared</h2>
					{filter === "rooms" && !viewOnly ? (
						<Button
							size="sm"
							icon="users"
							disabledReason={noHostname ? noAddressReason("rooms") : undefined}
							onClick={() => setMaking(true)}
						>
							New room
						</Button>
					) : null}
					<div className="dr-search">
						<Input
							icon="search"
							type="search"
							aria-label="Search names and text"
							placeholder="Search names and text"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
						/>
					</div>
				</div>
				<fieldset className="chips dr-filters" aria-label="Show">
					{FILTERS.map((one) => (
						<button
							key={one.id}
							type="button"
							className="chip"
							aria-pressed={filter === one.id}
							onClick={() => setFilter(one.id)}
						>
							{one.label}
						</button>
					))}
				</fieldset>
				{failed.map((one) => (
					<Banner
						key={one.title}
						kind="error"
						title={one.title}
						action={
							<RetryButton
								loading={one.query.isFetching}
								onClick={() => void one.query.refetch()}
							/>
						}
					>
						{errorText(one.query.error)}
					</Banner>
				))}
				<Refreshing active={history.isPlaceholderData}>{body}</Refreshing>
				{history.hasNextPage && filter !== "links" && filter !== "rooms" ? (
					<Button
						loading={history.isFetchingNextPage}
						onClick={() => void history.fetchNextPage()}
					>
						Show older
					</Button>
				) : null}
				<EndedList
					ended={endedShown}
					viewOnly={viewOnly}
					files={new Map((rooms.data ?? []).map((r) => [r.id, r.files ?? 0]))}
				/>
				<Footer />
			</section>
			{changing &&
			(changing.kind === "link" ||
				changing.kind === "receive" ||
				changing.kind === "room") ? (
				<ChangeDialog
					target={changing}
					onClose={() => setChanging(undefined)}
				/>
			) : null}
			{takingBack ? (
				<TakeBack entry={takingBack} onClose={() => setTakingBack(undefined)} />
			) : null}
			{making ? <CreateRoomDialog onClose={() => setMaking(false)} /> : null}
			{sharing ? (
				<ShareDialog item={sharing} onClose={() => setSharing(undefined)} />
			) : null}
			{copyLink.dialog}
		</>
	);
}

/** The list, or the room that was opened from it (each with its own paste and drop, never both at once). */
function ListOrRoom({ initial }: { initial: Filter }) {
	const [filter, setFilter] = useState(initial);
	const [openRoom, setOpenRoom] = useState<string>();
	const rooms = useRooms();
	const room = rooms.data?.find((r) => r.id === openRoom);
	// an open room has its own head in place of Drop's
	if (room)
		return <RoomView room={room} onBack={() => setOpenRoom(undefined)} />;
	return (
		<DropPage current="list">
			<List filter={filter} setFilter={setFilter} onOpenRoom={setOpenRoom} />
		</DropPage>
	);
}

/** `/drop`, and `/drop/links` and `/drop/rooms` with their chip already pressed. */
export function DropListPage({ filter = "all" }: { filter?: Filter }) {
	return <ListOrRoom key={filter} initial={filter} />;
}
