import type { MemoryReceiving } from "@neo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import type { ReactNode } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useAppHost } from "@/features/native/app-host";
import { RootTabs } from "@/features/native/RootTabs";
import { type ScreenAction, useScreen } from "@/features/native/ScreenChrome";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { memoryNav } from "./app-nav";
import { waits } from "./model";
import { memoryKeys, useProjects } from "./queries";
import "./memory.css";
import "./facts.css";

export type MemorySection =
	| "search"
	| "timeline"
	| "usage"
	| "facts"
	| "map"
	| "projects"
	| "computers"
	| "files"
	| "storage";

/**
 * The frame of every Memory page. In the native shell the title bar or the navigation bar carries the title and the sidebar or
 * the pills carry the sections; a window too narrow for its sidebar, and the classic layout, get the tabs here.
 */
export function MemoryFrame({
	section,
	title,
	phoneTitle,
	subtitle,
	phoneSubtitle,
	badges,
	back,
	primary,
	phoneAction,
	narrow,
	fill,
	wide,
	children,
}: {
	section: MemorySection;
	/** The page's heading. */
	title: string;
	/** The navigation bar's and the large title's words on a phone, where they are shorter. */
	phoneTitle?: string;
	subtitle?: ReactNode;
	phoneSubtitle?: string;
	badges?: ReactNode;
	/** Set on a page below a section: where "back" goes. */
	back?: { label: string; href: string };
	primary?: ReactNode;
	phoneAction?: ScreenAction;
	narrow?: boolean;
	/** The page takes the whole height and width of its window: the map. */
	fill?: boolean;
	/** The page takes the whole width: a search with the graph beside it. */
	wide?: boolean;
	children: ReactNode;
}) {
	const host = useAppHost();
	const phone = host?.kind === "phone";
	const root = back === undefined;
	const projects = useProjects().data;
	useScreen(
		host === null
			? null
			: phone
				? {
						title: phoneTitle ?? title,
						...(phoneSubtitle ? { subtitle: phoneSubtitle } : {}),
						...(phoneAction ? { actions: [phoneAction] } : {}),
					}
				: { title: "Memory" },
	);
	const ownTabs = host === null || (host.kind === "window" && !host.wide);
	return (
		<div
			className={clsx(
				"mm-page",
				narrow && "mm-narrow",
				fill && "mm-fill",
				wide && "mm-wide",
			)}
		>
			{ownTabs && root ? (
				<RootTabs
					nav={memoryNav}
					current={section}
					dots={{ projects: projects?.some(waits) ?? false }}
				/>
			) : null}
			{phone && root ? null : section === "search" && root ? (
				<h1 className="sr-only">Search</h1>
			) : (
				<PageHeader
					title={title}
					subtitle={subtitle}
					badges={badges}
					back={phone ? undefined : back}
					primary={primary}
				/>
			)}
			{root ? <ReceivingBanner /> : null}
			{children}
		</div>
	);
}

const CLOSED = {
	"list-missing":
		"The list of what you decided is missing, for example after a restore. Check the answers under Projects, then confirm.",
	"list-damaged":
		"The list of what you decided cannot be read. Check the answers under Projects, then confirm.",
	"disk-full":
		"neod’s disk is almost full. Computers keep their conversations and send them when there is room.",
	"nas-away":
		"The NAS does not answer. Computers keep their conversations and send them when it is back.",
	restoring:
		"neod was restored and is putting your conversations back. A restore ends the computers’ access: add them again under Computers.",
	"put-back":
		"neod was restored and waits for your answer. A restore ends the computers’ access: add them again under Computers.",
} as const;

/** Shown while neod takes nothing from the computers, and for what a restore of neod asks the owner. */
function ReceivingBanner() {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const state = useQuery({
		queryKey: memoryKeys.receiving,
		queryFn: () => trpcClient.memory.receiving.state.query(),
		refetchInterval: (query) =>
			query.state.data?.open === false ? 10_000 : false,
	}).data;
	const answered = {
		onSuccess: (next: MemoryReceiving) => {
			queryClient.setQueryData(memoryKeys.receiving, next);
			// an answer may take conversations out of the lists
			void queryClient.invalidateQueries({
				queryKey: memoryKeys.all,
				predicate: (query) => query.queryKey[1] !== memoryKeys.receiving[1],
			});
		},
		onError: (error: unknown) => {
			if (!isConfirmCancelled(error))
				toast(errorText(error), { kind: "error" });
		},
	};
	const confirm = useMutation({
		mutationFn: () =>
			retryAfterConfirm(() => trpcClient.memory.receiving.confirm.mutate()),
		...answered,
	});
	const putBack = useMutation({
		mutationFn: (yes: boolean) =>
			retryAfterConfirm(() =>
				trpcClient.memory.receiving.putBack.mutate({ putBack: yes }),
			),
		...answered,
	});
	const confirmKeep = useMutation({
		mutationFn: () =>
			retryAfterConfirm(() => trpcClient.memory.receiving.confirmKeep.mutate()),
		...answered,
	});
	if (!state) return null;
	const owner =
		state.reason === "list-missing" || state.reason === "list-damaged";
	const keep = state.confirmKeep?.keepMonths;
	return (
		<>
			{state.askPutBack ? (
				<div className="mm-gap">
					<Banner
						kind="warn"
						title="Put back the conversations from the backup?"
					>
						neod was restored and the list of what you deleted is gone. Yes puts
						back only what is missing and overwrites nothing. What was deleted
						after that backup comes back too. With No, conversations whose files
						are gone leave the list.
						{/* under the words: beside them two buttons leave no room for them on a phone */}
						<span className="row g8 wrap-f mt8">
							<Button
								size="sm"
								disabled={putBack.isPending}
								onClick={() => putBack.mutate(true)}
							>
								Yes, put back
							</Button>
							<Button
								size="sm"
								disabled={putBack.isPending}
								onClick={() => putBack.mutate(false)}
							>
								No
							</Button>
						</span>
					</Banner>
				</div>
			) : null}
			{!state.open && state.reason !== null ? (
				<div className="mm-gap">
					<Banner
						kind="warn"
						title="neod takes nothing from your computers right now"
						action={
							owner ? (
								<Button
									size="sm"
									loading={confirm.isPending}
									onClick={() => confirm.mutate()}
								>
									Confirm
								</Button>
							) : undefined
						}
					>
						{CLOSED[state.reason]}
					</Banner>
				</div>
			) : null}
			{state.confirmKeep ? (
				<div className="mm-gap">
					<Banner kind="warn" title="Check how long conversations are kept">
						neod was restored with the keep time of that backup: conversations
						are kept {keep === null ? "with no limit" : `for ${keep} months`}.
						Nothing is deleted by age until you confirm. To change it, open
						Storage.
						{state.confirmKeep.lost ? (
							<span className="mt8" style={{ display: "block" }}>
								{state.confirmKeep.lost === 1
									? "1 conversation is listed without its content"
									: `${state.confirmKeep.lost} conversations are listed without their content`}
								: the restored backup did not hold it.
							</span>
						) : null}
						<span className="row g8 wrap-f mt8">
							<Button
								size="sm"
								loading={confirmKeep.isPending}
								onClick={() => confirmKeep.mutate()}
							>
								Confirm keep time
							</Button>
						</span>
					</Banner>
				</div>
			) : null}
		</>
	);
}
