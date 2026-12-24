import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

export type MemorySection = "search" | "projects" | "computers" | "storage";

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
		<div className={narrow ? "mm-page mm-narrow" : "mm-page"}>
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
		"neod was restored and is putting your conversations back. Computers keep theirs and send them when this is done.",
} as const;

/** Shown while neod takes nothing from the computers. */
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
	const confirm = useMutation({
		mutationFn: () =>
			retryAfterConfirm(() => trpcClient.memory.receiving.confirm.mutate()),
		onSuccess: (next) => queryClient.setQueryData(memoryKeys.receiving, next),
		onError: (error) => {
			if (!isConfirmCancelled(error))
				toast(errorText(error), { kind: "error" });
		},
	});
	if (!state || state.open || state.reason === null) return null;
	const owner =
		state.reason === "list-missing" || state.reason === "list-damaged";
	return (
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
	);
}
