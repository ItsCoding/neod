// "Version history" of one page: the list at the side and the version that is open. On a narrow screen one of the two.
import {
	isBlankPage,
	isTooDeepForVersion,
	type NoteVersionContent,
	type NoteVersionInfo,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { useToast } from "@/components/ui/toast";
import { moveFocusOnArrows } from "@/features/native/AppSidebar";
import { errorText } from "@/features/settings/format";
import { useInFrontInterval } from "@/lib/visible-interval";
import { TitleDialog } from "../dialogs";
import { useNotesApi } from "../queries";
import { versionKeys } from "./api";
import { copyContent } from "./copy";
import {
	groupVersions,
	type PageNow,
	reasonText,
	versionWhen,
	versionWhenInText,
} from "./model";
import { useVersionPictures } from "./use-version-pictures";
import { LazyVersionPage } from "./VersionPageLazy";
import "./versions.css";

/** How often the list is read again while it is open: another device may have added or thinned versions. */
export const VERSIONS_REFRESH_MS = 10_000;
/** How long the page has to be still before the comparison is made again. */
const PAGE_SETTLE_MS = 700;

export type HistoryProps = {
	noteId: string;
	/** The chosen version; null: none (a narrow screen then shows the list). */
	versionId: string | null;
	onSelect: (id: string | null) => void;
	onClose: () => void;
	narrow: boolean;
	/** A page in the trash: list and look only. */
	trashed: boolean;
	/** The person may only view Notes. */
	readOnly: boolean;
	now: number;
	/** The open page as it is now; null while it is not there (a trashed page, still loading). */
	page: PageNow | null;
};

/** The page as it is now, taken again once it has been still for a moment. */
function usePageNow(page: PageNow | null, onChange: () => void) {
	const [value, setValue] = useState(() => page?.read() ?? null);
	const changed = useRef(onChange);
	changed.current = onChange;
	useEffect(() => {
		setValue(page?.read() ?? null);
		if (!page) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const stop = page.subscribe(() => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				setValue(page.read());
				changed.current();
			}, PAGE_SETTLE_MS);
		});
		return () => {
			clearTimeout(timer);
			stop();
		};
	}, [page]);
	return value;
}

export function History(props: HistoryProps) {
	const { noteId, versionId, onSelect, narrow } = props;
	const api = useNotesApi();
	const queryClient = useQueryClient();
	const key = versionKeys.list(noteId);
	const list = useQuery({
		queryKey: key,
		queryFn: () => api.versions.list({ noteId }),
		refetchInterval: useInFrontInterval(VERSIONS_REFRESH_MS, key),
		refetchOnWindowFocus: true,
		refetchOnMount: "always",
	});
	// An edit (here or on another device) may have added a version.
	const pageNow = usePageNow(props.page, () => {
		void queryClient.invalidateQueries({ queryKey: key });
	});
	const [changes, setChanges] = useState(false);
	const tooDeep = useMemo(
		() => pageNow !== null && isTooDeepForVersion(pageNow),
		[pageNow],
	);

	// With room for both, the newest version is shown right away. Only once: later ones must not take its place.
	const chosen = useRef(versionId !== null);
	const newest = list.data?.[0]?.id;
	useEffect(() => {
		if (chosen.current || narrow || !newest) return;
		chosen.current = true;
		onSelect(newest);
	}, [narrow, newest, onSelect]);

	// The row that was open last: the focus goes back to it when a narrow screen returns to the list.
	const last = useRef<string | null>(null);
	if (versionId) last.current = versionId;

	const listShown = !narrow || versionId === null;
	return (
		<>
			{versionId !== null ? (
				<VersionView
					{...props}
					changes={changes && !props.trashed}
					info={list.data?.find((v) => v.id === versionId)}
					key={versionId}
					listed={list.data !== undefined}
					onChanges={setChanges}
					pageNow={pageNow}
					versionId={versionId}
				/>
			) : null}
			{listShown ? (
				<VersionList
					error={list.data ? null : list.error}
					focusId={last.current}
					loading={list.isFetching}
					now={props.now}
					onClose={props.onClose}
					onRetry={() => void list.refetch()}
					onSelect={onSelect}
					selected={versionId}
					tooDeep={tooDeep}
					versions={list.data}
				/>
			) : null}
		</>
	);
}

function VersionList({
	versions,
	error,
	loading,
	selected,
	focusId,
	now,
	onSelect,
	onClose,
	onRetry,
	tooDeep,
}: {
	versions: NoteVersionInfo[] | undefined;
	error: unknown;
	loading: boolean;
	selected: string | null;
	focusId: string | null;
	now: number;
	onSelect: (id: string) => void;
	onClose: () => void;
	onRetry: () => void;
	/** The page as it is now cannot be kept. */
	tooDeep: boolean;
}) {
	const box = useRef<HTMLElement>(null);
	const focusOnOpen = useRef(focusId);
	// Opening the list takes the focus: to the row that was open, else to the button that closes it again.
	useEffect(() => {
		// One turn later: a menu that opened the history lets go of the focus first.
		const timer = setTimeout(() => {
			const row = focusOnOpen.current
				? box.current?.querySelector<HTMLElement>(
						`[data-version="${focusOnOpen.current}"]`,
					)
				: null;
			(row ?? box.current?.querySelector<HTMLElement>("button"))?.focus();
		}, 0);
		return () => clearTimeout(timer);
	}, []);

	return (
		<section aria-label="History" className="nt-history" ref={box}>
			<header className="nt-history-h">
				<Icon name="history" size="sm" />
				<h2>History</h2>
				<Button
					aria-label="Close history"
					icon="x"
					iconOnly
					onClick={onClose}
					size="sm"
					variant="ghost"
				/>
			</header>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the rows, which stay buttons */}
			<div
				className="nt-history-b scroll-thin"
				onKeyDown={(event) => moveFocusOnArrows(event.currentTarget, event)}
			>
				{tooDeep ? (
					<p className="nt-history-none" role="status">
						This page is nested too deeply, so no version of it can be kept.
					</p>
				) : null}
				{error ? (
					<Banner
						action={<RetryButton loading={loading} onClick={onRetry} />}
						kind="error"
						title="Could not load the versions"
					>
						{errorText(error)}
					</Banner>
				) : !versions ? (
					<Skeleton kind="rows" lines={5} />
				) : versions.length === 0 ? (
					tooDeep ? null : (
						<p className="nt-history-none">
							No versions yet. neod keeps one while you edit.
						</p>
					)
				) : (
					groupVersions(versions, now).map((group) => (
						<div key={group.label}>
							<h3>{group.label}</h3>
							<ul>
								{group.rows.map(({ version, title, sub }) => (
									<li key={version.id}>
										<button
											aria-current={version.id === selected ? true : undefined}
											className={clsx(
												"nt-version-row",
												version.id === selected && "on",
											)}
											data-nx-focus
											data-version={version.id}
											onClick={() => onSelect(version.id)}
											type="button"
										>
											<span className="nt-version-title">
												{version.name !== null ? (
													<Icon name="star" size="sm" />
												) : null}
												<span className="truncate">{title}</span>
											</span>
											{sub ? (
												<span className="nt-version-sub">{sub}</span>
											) : null}
										</button>
									</li>
								))}
							</ul>
						</div>
					))
				)}
			</div>
		</section>
	);
}

function VersionView({
	versionId,
	info,
	listed,
	changes,
	onChanges,
	pageNow,
	narrow,
	trashed,
	readOnly,
	now,
	onSelect,
	onClose,
	page,
}: HistoryProps & {
	versionId: string;
	/** The version as the list has it now; undefined when the list no longer has it (or is not there yet). */
	info: NoteVersionInfo | undefined;
	listed: boolean;
	changes: boolean;
	onChanges: (changes: boolean) => void;
	pageNow: unknown[] | null;
}) {
	const api = useNotesApi();
	const gone = listed && !info;
	const version = useQuery({
		queryKey: versionKeys.get(versionId),
		queryFn: () => api.versions.get({ id: versionId }),
		// The content of a version never changes.
		staleTime: Number.POSITIVE_INFINITY,
		enabled: !gone,
		retry: false,
	});
	const back = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (narrow) back.current?.focus();
	}, [narrow]);

	const allVersions = narrow ? (
		<Button icon="chevron-left" onClick={() => onSelect(null)} ref={back}>
			All versions
		</Button>
	) : null;

	if (gone) {
		return (
			<div className="nt-version">
				{allVersions ? (
					<div className="nt-version-bar">{allVersions}</div>
				) : null}
				<div className="nt-blank" role="status">
					<Empty
						icon="history"
						text="neod has thinned out older versions since the list was read. Choose another one."
						title="This version is no longer kept"
					/>
				</div>
			</div>
		);
	}

	return (
		<div className="nt-version">
			{allVersions ? (
				<div className="nt-version-back">{allVersions}</div>
			) : null}
			{info ? (
				<VersionBar
					changes={changes}
					info={info}
					now={now}
					onChanges={onChanges}
					onRestored={onClose}
					readOnly={readOnly}
					page={page}
					trashed={trashed}
					version={version.data}
				/>
			) : null}
			{version.data ? (
				<LazyVersionPage
					changes={changes}
					content={version.data.content}
					pageNow={changes ? pageNow : null}
				/>
			) : version.isError ? (
				<div className="nt-version-state">
					<Banner
						action={
							<RetryButton
								loading={version.isFetching}
								onClick={() => void version.refetch()}
							/>
						}
						kind="error"
						title="Could not load this version"
					>
						{errorText(version.error)}
					</Banner>
				</div>
			) : (
				<div className="nt-version-state">
					<Skeleton lines={6} />
				</div>
			)}
		</div>
	);
}

/** What a version is and what can be done with it. */
function VersionBar({
	info,
	version,
	changes,
	onChanges,
	onRestored,
	trashed,
	readOnly,
	now,
	page,
}: {
	info: NoteVersionInfo;
	/** The open page: a restore onto one with nothing on it has no undo. */
	page: PageNow | null;
	version: NoteVersionContent | undefined;
	changes: boolean;
	onChanges: (changes: boolean) => void;
	onRestored: () => void;
	trashed: boolean;
	readOnly: boolean;
	now: number;
}) {
	const api = useNotesApi();
	const toast = useToast();
	const queryClient = useQueryClient();
	const [asking, setAsking] = useState<"restore" | "keep" | null>(null);
	const when = versionWhen(info.at, now);
	const picture = useVersionPictures(version?.content);
	const mayChange = !trashed && !readOnly;
	const reread = () =>
		queryClient.invalidateQueries({ queryKey: versionKeys.all });
	const blank = asking === "restore" && page && isBlankPage(page.read());

	const undo = (id: string) => ({
		label: "Undo",
		onClick: () =>
			void api.versions
				.restore({ id })
				.then(() => toast("Restore undone", { kind: "success" }))
				.catch((error) => toast.error("Could not undo the restore", error))
				.finally(() => void reread()),
	});

	// The message and its Undo outlive this view: they use nothing of it.
	const restore = async () => {
		let keptId: string | null;
		try {
			({ keptId } = await api.versions.restore({ id: info.id }));
		} finally {
			// Also after a failure: the version may be gone.
			void reread();
		}
		onRestored();
		toast(`Restored the version of ${versionWhenInText(info.at, now)}`, {
			kind: "success",
			duration: 15_000,
			// Nothing was on the page: there is nothing kept to go back to.
			...(keptId !== null && { action: undo(keptId) }),
		});
	};

	const keep = async (name: string) => {
		await api.versions.keep({ id: info.id, name });
		await reread();
	};
	const unname = async () => {
		const name = info.name as string;
		try {
			await api.versions.unname({ id: info.id });
			toast(`"${name}" is no longer kept by name`, {
				kind: "success",
				duration: 10_000,
				action: {
					label: "Undo",
					onClick: () =>
						void keep(name).catch((error) =>
							toast.error("Could not keep it again", error),
						),
				},
			});
		} catch (error) {
			toast.error("Could not change the version", error);
		}
		void reread();
	};

	const copy = () => {
		if (!version) return;
		const view = document.querySelector<HTMLElement>(
			'.nt-version-page[data-changes="false"] [data-slate-editor]',
		);
		let leftOut = "";
		void copyContent(version.content, view?.innerHTML, undefined, {
			of: picture,
			leftOut: (message) => {
				leftOut = message;
			},
		}).then((done) =>
			done
				? toast(leftOut || "Version copied", {
						kind: leftOut ? "info" : "success",
					})
				: toast("The browser did not allow copying", { kind: "error" }),
		);
	};

	return (
		// biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling
		<div aria-label="This version" className="nt-version-bar" role="group">
			<strong>{info.name ?? when}</strong>
			<span className="dim">
				{[
					info.name !== null ? when : null,
					info.device,
					reasonText(info.reason),
				]
					.filter(Boolean)
					.join(" · ")}
			</span>
			{trashed ? null : (
				<Segmented
					label="Show"
					onValueChange={(value) => onChanges(value === "changes")}
					options={[
						{ value: "then", label: "The page then" },
						{ value: "changes", label: "Changes" },
					]}
					value={changes ? "changes" : "then"}
				/>
			)}
			<div className="nt-version-acts">
				{mayChange ? (
					info.name === null ? (
						<Button icon="star" onClick={() => setAsking("keep")} size="sm">
							Keep this version
						</Button>
					) : (
						<Button icon="star" onClick={() => void unname()} size="sm">
							Stop keeping
						</Button>
					)
				) : null}
				<Button disabled={!version} icon="copy" onClick={copy} size="sm">
					Copy
				</Button>
				{mayChange ? (
					<Button
						icon="undo"
						onClick={() => setAsking("restore")}
						size="sm"
						variant="primary"
					>
						Restore
					</Button>
				) : null}
			</div>
			{asking === "keep" ? (
				<TitleDialog
					label="Name"
					maxLength={120}
					onClose={() => setAsking(null)}
					onSubmit={keep}
					submitLabel="Keep"
					title="Keep this version"
				/>
			) : null}
			<ConfirmDialog
				confirmLabel="Restore"
				message={
					<>
						The page goes back to{" "}
						<strong>{versionWhenInText(info.at, now)}</strong>.{" "}
						{blank
							? "There is nothing on it now. Your other devices get the change at once."
							: "The page as it is now is kept as a version first. Your other devices get the change at once, and you can undo it."}
					</>
				}
				onConfirm={restore}
				onOpenChange={(open) => !open && setAsking(null)}
				open={asking === "restore"}
				title="Restore this version?"
			/>
		</div>
	);
}
