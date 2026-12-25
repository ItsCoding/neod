import type { UnlockAttemptView } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { type Column, ResponsiveTable } from "@/components/ui/table";
import { formatDateTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "./format";

export const STATELOCK_STATUS_QUERY_KEY = ["statelock", "status"] as const;
const PAGE = 25;

const RESULT: Record<
	UnlockAttemptView["result"],
	{ label: string; kind: "success" | "warn" | "outline" }
> = {
	opened: { label: "Unlocked", kind: "success" },
	"already-open": { label: "Already open", kind: "outline" },
	wrong: { label: "Wrong password", kind: "warn" },
	busy: { label: "Busy", kind: "outline" },
	"rate-limited": { label: "Too many tries", kind: "outline" },
	error: { label: "Error", kind: "outline" },
};

const sourceText = (source: string): string =>
	source === "console"
		? "the console"
		: source.startsWith("ssh:")
			? `SSH from ${source.slice(4)}`
			: source === "ssh"
				? "SSH"
				: source;

/**
 * Settings > Sign-in security: when the encrypted state was opened or tried, and from where. Shown only when this host uses the
 * encrypted state (otherwise nothing at all). The log is read-only; the one button dismisses Home's notice about failed tries.
 */
export function UnlockLogCard() {
	const queryClient = useQueryClient();
	const status = useQuery({
		queryKey: STATELOCK_STATUS_QUERY_KEY,
		queryFn: () => trpcClient.statelock.status.query(),
	});
	const [extra, setExtra] = useState<UnlockAttemptView[]>([]);
	const [exhausted, setExhausted] = useState(false);
	const [loadError, setLoadError] = useState<string>();
	const first = useQuery({
		queryKey: ["statelock", "attempts", "first"],
		queryFn: () => trpcClient.statelock.attempts.query({ limit: PAGE }),
		enabled: status.data?.configured === true,
	});
	const [dismissing, setDismissing] = useState(false);

	// A host without the state lock (or one whose status could not be read) shows no card: the feature is dormant there.
	if (!status.data?.configured) return null;

	const rows = [...(first.data ?? []), ...extra];
	const more = !exhausted && (first.data?.length ?? 0) === PAGE;

	const loadMore = async () => {
		setLoadError(undefined);
		try {
			const before = rows[rows.length - 1]?.id;
			const next = await trpcClient.statelock.attempts.query({
				limit: PAGE,
				before,
			});
			setExtra((e) => [...e, ...next]);
			if (next.length < PAGE) setExhausted(true);
		} catch (cause) {
			setLoadError(errorText(cause));
		}
	};

	const dismiss = async () => {
		setDismissing(true);
		try {
			await trpcClient.statelock.dismissFailures.mutate();
			await queryClient.invalidateQueries({ queryKey: ["statelock"] });
			await queryClient.invalidateQueries({ queryKey: ["attention"] });
		} finally {
			setDismissing(false);
		}
	};

	const columns: Column<UnlockAttemptView>[] = [
		{
			key: "at",
			label: "When",
			width: "190px",
			render: (r) => <span className="t12">{formatDateTime(r.at)}</span>,
		},
		{
			key: "source",
			label: "From",
			render: (r) => <span className="mono t12">{sourceText(r.source)}</span>,
		},
		{
			key: "result",
			label: "Result",
			width: "170px",
			render: (r) => (
				<Badge kind={RESULT[r.result].kind} sq>
					{RESULT[r.result].label}
				</Badge>
			),
		},
	];

	const last = status.data.lastUnlock;
	return (
		<section aria-label="Unlock log">
			<SectionHead
				title="Unlock log"
				desc={
					last
						? `The encrypted state was last unlocked ${formatDateTime(last.at)} from ${sourceText(last.source)}.`
						: "When the encrypted state was opened or tried. Nothing is logged yet."
				}
				actions={
					status.data.failedSinceLast > 0 ? (
						<Button
							size="sm"
							disabled={dismissing}
							onClick={() => void dismiss()}
						>
							Dismiss the notice
						</Button>
					) : undefined
				}
			/>
			{status.data.failedSinceLast > 0 ? (
				<Banner
					kind="warn"
					title={`${status.data.failedSinceLast} failed unlock ${status.data.failedSinceLast === 1 ? "try" : "tries"} before the last unlock`}
				>
					Someone entered a wrong password on the lock page or over SSH.
				</Banner>
			) : null}
			{first.isPending ? (
				<Skeleton kind="rows" lines={3} />
			) : first.isError ? (
				<Banner kind="error" title="Could not load the unlock log">
					{errorText(first.error)}
				</Banner>
			) : (
				<ResponsiveTable
					columns={columns}
					rows={rows}
					rowKey={(r) => String(r.id)}
					title={(r) => formatDateTime(r.at)}
					sub={(r) => `${sourceText(r.source)} · ${RESULT[r.result].label}`}
					empty={
						<Empty
							icon="shield"
							title="Nothing logged yet"
							text="Every try to open the encrypted state shows up here, with the time and where it came from."
						/>
					}
				/>
			)}
			{loadError ? (
				<Banner kind="error" title="Could not load more">
					{loadError}
				</Banner>
			) : null}
			{more ? (
				<Button size="sm" onClick={() => void loadMore()}>
					Show older
				</Button>
			) : null}
		</section>
	);
}
