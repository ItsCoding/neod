import { type BrowserApproval, browserNetworkName } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { SectionHead } from "@/components/ui/page-header";
import { type Column, ResponsiveTable } from "@/components/ui/table";
import { historyKey } from "@/features/approvals/useApprovals";
import { formatShortDateTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "./format";

const OUTCOME: Record<
	BrowserApproval["outcome"],
	{ label: string; kind: BadgeKind }
> = {
	approved: { label: "Approved", kind: "success" },
	unused: { label: "Approved, not used", kind: "outline" },
	refused: { label: "Refused, not you", kind: "error" },
	expired: { label: "Ran out", kind: "outline" },
	"too-many": { label: "3 wrong codes", kind: "warn" },
	waiting: { label: "Waiting", kind: "neutral" },
};

const answeredBy = ({ answeredBy, outcome }: BrowserApproval) => {
	if (answeredBy?.via === "button") return "Power button";
	if (answeredBy?.via === "cli") return "Command on the server";
	if (answeredBy) return answeredBy.device ?? "A device that was removed";
	return outcome === "waiting" ? "No one yet" : "No one";
};

/** The same inside a sentence, without a capital; a device keeps its own name. */
const byWhom = (by: NonNullable<BrowserApproval["answeredBy"]>) => {
	if (by.via === "button") return "By the power button";
	if (by.via === "cli") return "By the command on the server";
	return `By ${by.device ?? "a device that was removed"}`;
};

const outcome = (line: BrowserApproval) => (
	<Badge kind={OUTCOME[line.outcome].kind} sq>
		{OUTCOME[line.outcome].label}
	</Badge>
);

const columns: Column<BrowserApproval>[] = [
	{
		key: "when",
		label: "When",
		render: (l) => formatShortDateTime(l.createdAt),
	},
	{ key: "browser", label: "New browser", render: (l) => l.browser },
	{
		key: "network",
		label: "Network",
		render: (l) => (
			<>
				{browserNetworkName(l.network)}
				<div className="muted mono t12">{l.address}</div>
			</>
		),
	},
	{ key: "outcome", label: "What happened", render: outcome },
	{ key: "by", label: "Answered by", render: answeredBy },
];

/** Settings > Sign-in security > Browser approvals: who asked to be let in, and who answered. The code is never in it. */
export function BrowserApprovalsCard() {
	const history = useQuery({
		queryKey: historyKey,
		queryFn: () => trpcClient.approvals.history.query(),
	});
	return (
		<section>
			<SectionHead
				title="Browser approvals"
				desc="Who asked to be let in, and who answered."
			/>
			{history.isPending ? (
				<Skeleton kind="rows" lines={3} />
			) : history.isError ? (
				<Banner kind="error" title="Could not load the browser approvals">
					{errorText(history.error)}
				</Banner>
			) : (
				<ResponsiveTable
					columns={columns}
					rows={history.data}
					rowKey={(l) => l.id}
					title={(l) => l.browser}
					// a line each: a long line is cut on a phone, and the address and who answered are what the list is for
					sub={(l) => (
						<>
							<span className="block">
								{`${formatShortDateTime(l.createdAt)}, ${browserNetworkName(l.network)}`}
							</span>
							<span className="block">{l.address}</span>
							<span className="block">
								{l.answeredBy ? byWhom(l.answeredBy) : "No one answered"}
							</span>
						</>
					)}
					trail={outcome}
					empty={
						<Empty
							icon="shield"
							title="Nothing asked yet"
							text="Every new browser that asks to be let in shows up here, with who answered."
						/>
					}
				/>
			)}
		</section>
	);
}
