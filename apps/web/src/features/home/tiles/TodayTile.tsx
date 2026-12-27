import {
	dayOfInstant,
	NETWORK_TEXT,
	type Network,
	NOTES_DB_NEW_LIST,
	type NotesDbTodo,
	type NotesDbTodos,
} from "@neo/shared";
import {
	type QueryClient,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import clsx from "clsx";
import {
	type FormEvent,
	type PointerEvent,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/fields";
import { type ToastFn, useToast } from "@/components/ui/toast";
import { viewOnlyOf } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { newDbId } from "@/features/notes/db/ids";
import { ReminderSigns } from "@/features/notes/db/ReminderSigns";
import { repeatedWords } from "@/features/notes/db/repeated";
import { treeKey } from "@/features/notes/queries";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { errorText, trpcCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { TileHead, TileLoading } from "./parts";
import type { TileDef } from "./registry";
import { TODO_GROUPS, type TodoGroup, whenWords } from "./today-model";

/** Under "notes", so that what the Notes app changes reads it again too. Never kept on the device (no `persist`). */
const TODOS = ["notes", "todos"] as const;
/** The line being typed: kept while the tile is not drawn (scrolled away, window in the back), gone with the sign-in. */
const DRAFT = ["home", "today-draft"] as const;
/** Rows of each group; the rest is counted below it. */
const ROWS = 20;
const UNDO_MS = 8_000;

const reread = (client: QueryClient) =>
	client.invalidateQueries({ queryKey: TODOS });

/** Sent alone: the first one after a start of neod takes a moment, and nothing else on the Overview waits for it. */
const readTodos = () =>
	trpcClient.notes.db.todos.query({}, { context: { skipBatch: true } });

const useOnline = () =>
	useSyncExternalStore(
		(changed) => {
			window.addEventListener("online", changed);
			window.addEventListener("offline", changed);
			return () => {
				window.removeEventListener("online", changed);
				window.removeEventListener("offline", changed);
			};
		},
		() => navigator.onLine,
		() => true,
	);

type Draft = {
	title: string;
	/** Of the request for this title: sent again after a failure, it adds once. */
	commandId?: string;
	error?: string;
	busy?: boolean;
};

const EMPTY: Draft = { title: "" };

/** Told at once: the query cache tells its observers a moment later, too late for a field that is typed into. */
const draftListeners = new Set<() => void>();
const hearDraft = (listener: () => void) => {
	draftListeners.add(listener);
	return () => void draftListeners.delete(listener);
};

/** In the query cache, so that a sign-out forgets it with everything else. */
function useDraft() {
	const client = useQueryClient();
	const draft = useSyncExternalStore(
		hearDraft,
		() => client.getQueryData<Draft>(DRAFT) ?? EMPTY,
	);
	const setDraft = (next: Draft) => {
		client.setQueryDefaults(DRAFT, { gcTime: Number.POSITIVE_INFINITY });
		client.setQueryData<Draft>(DRAFT, next);
		for (const listener of [...draftListeners]) listener();
	};
	return [draft, setDraft] as const;
}

/** A failure that no server answered has no sentence of its own worth showing. */
const reason = (error: unknown) =>
	trpcCode(error) ? errorText(error) : "neod could not be reached.";

/** A finger that rests here is writing or reading a to-do, not asking to move the tile. */
const keepFromGrid = (event: PointerEvent) => event.stopPropagation();

function AddLine({ todos, online }: { todos: NotesDbTodos; online: boolean }) {
	const client = useQueryClient();
	const toast = useToast();
	const [draft, setDraft] = useDraft();
	/** How far the server's clock is ahead: the day is the server's, also over midnight. */
	const readAt = client.getQueryState(TODOS)?.dataUpdatedAt ?? Date.now();

	const add = async (event: FormEvent) => {
		event.preventDefault();
		const title = draft.title.trim();
		if (!title || draft.busy || !online) return;
		const commandId = draft.commandId ?? newDbId();
		setDraft({ title: draft.title, commandId, busy: true });
		const day = dayOfInstant(Date.now() + todos.now - readAt, todos.timeZone);
		try {
			const added = await trpcClient.notes.db.quickAdd.mutate({
				title,
				due: { time: false, start: day },
				commandId,
			});
			setDraft(EMPTY);
			toast(
				added.newList
					? `Made the list “${added.list}” and added it for today`
					: `Added to “${added.list}” for today`,
				{ kind: "success" },
			);
			// the new list is not in the tree that was read before it
			if (added.newList) void client.invalidateQueries({ queryKey: treeKey });
		} catch (error) {
			setDraft({ title: draft.title, commandId, error: reason(error) });
		}
		void reread(client);
	};

	return (
		<form className="hm-today-add" onSubmit={add} onPointerDown={keepFromGrid}>
			<div>
				<Input
					aria-label="Add a to-do for today"
					placeholder="Add a to-do for today"
					maxLength={200}
					value={draft.title}
					readOnly={draft.busy}
					onChange={(event) => setDraft({ title: event.target.value })}
				/>
				<Button
					type="submit"
					size="sm"
					disabled={!online}
					loading={draft.busy === true}
				>
					Add
				</Button>
			</div>
			{draft.error ? (
				<p className="hm-today-note is-error" role="alert">
					Not added: {draft.error}
				</p>
			) : (
				<p className="hm-today-note">
					{todos.addsTo
						? `Adds to “${todos.addsTo.title}”`
						: `Makes a new list “${NOTES_DB_NEW_LIST}”`}
				</p>
			)}
		</form>
	);
}

const keyOf = (item: NotesDbTodo) => `${item.databaseId}:${item.entryId}`;

/** Ticks it and says so, with an Undo that gives back exactly what was there. */
async function tickOff(
	item: NotesDbTodo,
	timeZone: string,
	client: QueryClient,
	toast: ToastFn,
	undone: () => void,
) {
	const id = item.databaseId;
	try {
		const done = await trpcClient.notes.db.tick.mutate({
			id,
			entryId: item.entryId,
			done: true,
			commandId: newDbId(),
		});
		const undo = async () => {
			try {
				const result = await trpcClient.notes.db.change.mutate({
					id,
					commandId: newDbId(),
					commands: done.inverses,
					undo: true,
				});
				const skipped = result.skipped[0];
				if (skipped) toast(skipped.message, { kind: "warn" });
			} catch (error) {
				toast.error(`Could not undo “${item.title}”`, error);
			}
			await reread(client);
			undone();
		};
		const next = repeatedWords(done.repeated, timeZone);
		toast(next ? `Done: ${item.title}. ${next}` : `Done: ${item.title}`, {
			kind: "success",
			duration: UNDO_MS,
			...(done.inverses.length > 0
				? { action: { label: "Undo", onClick: () => void undo() } }
				: {}),
		});
	} catch (error) {
		toast.error(`Could not tick “${item.title}”`, error);
	}
}

function Row({
	item,
	group,
	todos,
	ticking,
	locked,
	onTick,
}: {
	item: NotesDbTodo;
	group: TodoGroup;
	todos: NotesDbTodos;
	ticking: boolean;
	locked: boolean;
	onTick: () => void;
}) {
	const when = whenWords(item, group, todos);
	return (
		<li className={clsx(ticking && "is-done")} onPointerDown={keepFromGrid}>
			<input
				type="checkbox"
				className="hm-tick"
				data-todo={keyOf(item)}
				aria-label={`Done: ${item.title}`}
				checked={ticking}
				disabled={locked}
				// Not `disabled` while it is sent: that would take the keyboard away.
				aria-disabled={ticking || undefined}
				onChange={() => {
					if (!ticking) onTick();
				}}
			/>
			<NavLink
				href={`/notes/${item.databaseId}?entry=${item.entryId}`}
				className="hm-rn"
			>
				{item.title}
			</NavLink>
			<ReminderSigns value={item.reminder} />
			<span className="hm-rs hm-today-list">{item.list}</span>
			{when ? (
				<span className={clsx("hm-rs", group === "overdue" && "is-error")}>
					{when}
				</span>
			) : null}
		</li>
	);
}

/** How long the first read waits for the first word of the subscription. */
const WORD_MS = 3_000;

/**
 * Reads again when the server says something changed. It says so once at the start too, for what a device missed: the
 * first read waits for that word, so that it is the only one.
 */
function useWord() {
	const client = useQueryClient();
	const [heard, setHeard] = useState(false);
	const [allowed, refused] = useRetryWhenAllowed();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `allowed` is the trigger of a new subscription
	useEffect(() => {
		let first = true;
		const start = () => {
			first = false;
			setHeard(true);
		};
		// Without a word the tile reads by itself.
		const late = setTimeout(start, WORD_MS);
		const subscription = trpcClient.notes.db.todosChanged.subscribe(undefined, {
			onData: () => (first ? start() : void reread(client)),
			onError: (error) => {
				if (trpcCode(error) === "FORBIDDEN") refused();
				start();
			},
		});
		return () => {
			clearTimeout(late);
			subscription.unsubscribe();
		};
	}, [client, allowed, refused]);
	return heard;
}

/** Reads again at the moment from which the answer is another one. */
function useFollow(data: NotesDbTodos | undefined, readAt: number) {
	const client = useQueryClient();
	const next = data?.nextChange;
	const now = data?.now;
	useEffect(() => {
		if (next === undefined || now === undefined) return;
		// Counted from when it was read, so that the device's clock has no say.
		const wait = next - now - (Date.now() - readAt);
		const timer = setTimeout(
			() => void reread(client),
			Math.max(1_000, wait + 500),
		);
		return () => clearTimeout(timer);
	}, [client, next, now, readAt]);
}

function Todos({ viewOnly }: { viewOnly: string | undefined }) {
	const client = useQueryClient();
	const toast = useToast();
	const online = useOnline();
	const heard = useWord();
	const query = useQuery({
		queryKey: TODOS,
		queryFn: readTodos,
		enabled: heard,
		staleTime: 0,
		refetchOnWindowFocus: true,
	});
	const todos = query.data;
	useFollow(todos, query.dataUpdatedAt);
	const [ticking, setTicking] = useState<ReadonlySet<string>>(new Set());
	const body = useRef<HTMLDivElement>(null);
	/** The place of the box the keyboard was in when its line was ticked, or the line "Undo" brought back. */
	const [refocus, setRefocus] = useState<number | string | null>(null);
	useEffect(() => {
		if (refocus === null) return;
		setRefocus(null);
		const tile = body.current;
		if (!tile) return;
		const at = document.activeElement;
		if (typeof refocus === "string") {
			// The keyboard was on the message's "Undo", which goes away.
			if (at === document.body || at?.closest(".toast"))
				[...tile.querySelectorAll<HTMLElement>(".hm-tick")]
					.find((box) => box.dataset.todo === refocus)
					?.focus();
			return;
		}
		// Only when the keyboard fell out of the page with its line.
		if (at !== document.body) return;
		const boxes = tile.querySelectorAll<HTMLElement>(".hm-tick");
		(
			boxes[Math.min(refocus, boxes.length - 1)] ??
			tile.querySelector<HTMLElement>("input")
		)?.focus();
	}, [refocus]);

	if (!todos && query.isError)
		return (
			<div className="hm-body">
				<TileHead icon="list-todo" title="Today" />
				<p className="hm-empty">Your to-dos could not be read.</p>
				<div>
					<Button
						size="sm"
						variant="secondary"
						onClick={() => void query.refetch()}
					>
						Try again
					</Button>
				</div>
			</div>
		);
	if (!todos) return <TileLoading icon="list-todo" title="Today" />;

	const tick = async (item: NotesDbTodo) => {
		const key = keyOf(item);
		const boxes = [...(body.current?.querySelectorAll(".hm-tick") ?? [])];
		const at = boxes.indexOf(document.activeElement as Element);
		setTicking((set) => new Set(set).add(key));
		await tickOff(item, todos.timeZone, client, toast, () => setRefocus(key));
		// Also after a failure: the list or the entry may be gone.
		await reread(client);
		setTicking((set) => new Set([...set].filter((k) => k !== key)));
		if (at >= 0) setRefocus(at);
	};
	const { counts, lists } = todos;
	const now = counts.overdue + counts.today;
	const nothing = now + counts.week === 0;
	return (
		<div className="hm-body hm-today" ref={body}>
			<TileHead
				icon="list-todo"
				title="Today"
				aside={
					lists.length === 0
						? undefined
						: `from ${lists.length} ${lists.length === 1 ? "list" : "lists"}`
				}
			/>
			{nothing ? (
				<div className="hm-today-scroll">
					<p className="hm-empty">
						{lists.length === 0
							? "No to-do list yet."
							: "Nothing is overdue or due in the next 7 days."}
					</p>
				</div>
			) : (
				<>
					<div className="hm-big">
						<b>{now}</b>
						<small>
							to do now · {counts.overdue} overdue · {counts.week} this week
						</small>
					</div>
					<div className="hm-today-scroll">
						{TODO_GROUPS.map(({ key, label }) => {
							const items = todos[key].slice(0, ROWS);
							const more = counts[key] - items.length;
							if (counts[key] === 0) return null;
							return (
								<section key={key}>
									<h4
										id={`hm-today-${key}`}
										className={clsx(key === "overdue" && "is-late")}
									>
										{label}
									</h4>
									<ul aria-labelledby={`hm-today-${key}`}>
										{items.map((item) => (
											<Row
												key={keyOf(item)}
												item={item}
												group={key}
												todos={todos}
												ticking={ticking.has(keyOf(item))}
												locked={!online || viewOnly !== undefined}
												onTick={() => void tick(item)}
											/>
										))}
									</ul>
									{more > 0 ? (
										<NavLink href="/notes" className="hm-more">
											+ {more} more
										</NavLink>
									) : null}
								</section>
							);
						})}
					</div>
				</>
			)}
			{viewOnly !== undefined ? (
				<p className="hm-today-note is-reason">{viewOnly}</p>
			) : (
				<>
					{!online ? (
						<p className="hm-today-note is-warn">
							Offline: changes need the connection.
						</p>
					) : query.isError ? (
						<p className="hm-today-note is-warn">
							Could not be read again. Shown as it was.
						</p>
					) : null}
					<AddLine todos={todos} online={online} />
				</>
			)}
		</div>
	);
}

/** Notes is not open to this network: said, and nothing is asked. */
function Closed({ network }: { network: Network }) {
	return (
		<div className="hm-body">
			<TileHead icon="list-todo" title="Today" />
			<div className="hm-today-closed">
				<Icon name="lock" />
				<b>Not shown from this network</b>
				<p>
					Notes is closed on {NETWORK_TEXT[network]}, so your to-dos are not
					shown here. Change it in Settings › Access by network
					{network === "lan" ? "." : ", from your LAN."}
				</p>
			</div>
		</div>
	);
}

function TodayBody() {
	const access = useAccess();
	const level = access?.levels?.notes;
	const network = access?.network;
	if (level === "hidden") return <Closed network={network ?? "lan"} />;
	const viewOnly =
		level === "view"
			? viewOnlyOf({ app: "notes", levels: access?.levels, network })?.text
			: undefined;
	return <Todos viewOnly={viewOnly} />;
}

export const todayTile: TileDef = {
	kind: "today",
	title: "Today",
	blurb: "What is overdue and due next, from your to-do lists.",
	icon: "list-todo",
	sizes: ["2x2", "1x2"],
	defaultSize: "1x2",
	feature: "notes",
	featureOff: "Needs the Notes app, which is off on this host.",
	component: () => <TodayBody />,
	open: () => "/notes",
};
