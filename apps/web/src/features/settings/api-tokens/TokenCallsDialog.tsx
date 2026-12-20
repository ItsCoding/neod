import type { ApiTokenCallView, ApiTokenView } from "@neo/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { type Column, ResponsiveTable, Tile } from "@/components/ui/table";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { dateTimeText } from "./labels";
import { CALLS_PAGE_SIZE, tokenCallsQueryKey } from "./queries";

const OUTCOME: Record<
	ApiTokenCallView["outcome"],
	{ label: string; kind: BadgeKind }
> = {
	ran: { label: "Ran", kind: "success" },
	refused: { label: "Refused", kind: "warn" },
	failed: { label: "Failed", kind: "error" },
};

function Outcome({ call }: { call: ApiTokenCallView }) {
	const { label, kind } = OUTCOME[call.outcome];
	return (
		<Badge kind={kind} sq>
			{label}
		</Badge>
	);
}

const COLUMNS: Column<ApiTokenCallView>[] = [
	{
		key: "at",
		label: "Time",
		width: "130px",
		render: (call) => <span className="t12">{dateTimeText(call.at)}</span>,
	},
	{
		key: "tool",
		label: "Tool",
		render: (call) => (
			<div className="name-2">
				<b className="mono t12">{call.tool}</b>
				<span>{call.summary}</span>
			</div>
		),
	},
	{
		key: "outcome",
		label: "Outcome",
		width: "100px",
		render: (call) => <Outcome call={call} />,
	},
	{
		key: "reason",
		label: "Reason",
		render: (call) => <span className="t12 muted">{call.reason ?? ""}</span>,
	},
	{
		key: "source",
		label: "From",
		width: "120px",
		render: (call) => (
			<span className="t12 muted mono">{call.source ?? ""}</span>
		),
	},
];

/** The call log of one token, newest first, one page at a time (`before` is the id of the last row shown). */
export function TokenCallsDialog({
	token,
	onClose,
}: {
	token: ApiTokenView;
	onClose: () => void;
}) {
	const calls = useInfiniteQuery({
		queryKey: tokenCallsQueryKey(token.id),
		initialPageParam: undefined as number | undefined,
		queryFn: ({ pageParam }) =>
			trpcClient.apiTokens.calls.query({
				id: token.id,
				limit: CALLS_PAGE_SIZE,
				...(pageParam !== undefined && { before: pageParam }),
			}),
		getNextPageParam: (last) =>
			last.length < CALLS_PAGE_SIZE ? undefined : last[last.length - 1]?.id,
	});
	const rows = calls.data?.pages.flat() ?? [];

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={`Calls of ${token.name}`}
			subtitle="Every call this token made, refused ones included. The newest are first."
			icon="list"
			size="xl"
			phone="full"
			footer={<Button onClick={onClose}>Close</Button>}
		>
			{calls.isPending ? <Skeleton kind="rows" lines={3} /> : null}
			{calls.isError ? (
				<Banner kind="error" title="Could not load the calls">
					{errorText(calls.error)}
				</Banner>
			) : null}
			{calls.data ? (
				<ResponsiveTable
					columns={COLUMNS}
					rows={rows}
					rowKey={(call) => String(call.id)}
					lead={() => <Tile icon="terminal" />}
					title={(call) => call.tool}
					sub={(call) => (
						<>
							<span>{call.summary}</span>
							{call.reason ? (
								<>
									{" · "}
									<span>{call.reason}</span>
								</>
							) : null}
							{call.source ? (
								<>
									{" · "}
									<span>{call.source}</span>
								</>
							) : null}
						</>
					)}
					trail={(call) => <Outcome call={call} />}
					empty={
						<Empty
							icon="list"
							title="No calls yet"
							text="Calls appear here once Claude Code uses this token."
						/>
					}
				/>
			) : null}
			{calls.hasNextPage ? (
				<div className="mt12">
					<Button
						loading={calls.isFetchingNextPage}
						disabled={calls.isFetchingNextPage}
						onClick={() => void calls.fetchNextPage()}
					>
						Load more
					</Button>
				</div>
			) : null}
		</Dialog>
	);
}
