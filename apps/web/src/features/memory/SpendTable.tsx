import type { MemorySpend } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { useWideLayout } from "@/features/native/app-host";
import { Swatch } from "./DayBars";
import { money } from "./ProjectNumbers";
import { tokensText } from "./timeline-model";

// Who used it: tokens per computer, project or model, and each one's part of the limit (an estimate).

const partOf = (part: number | null) =>
	part === null ? "—" : part < 0.5 ? "under 1 %" : `≈ ${Math.round(part)} %`;

export function SpendTable({
	spend,
	dimension,
	name,
	slot,
	percent,
	partShown,
}: {
	spend: MemorySpend;
	/** "Computer", "Project" or "Model". */
	dimension: string;
	name: (key: string | null) => string;
	slot: (key: string | null) => number;
	/** How much of the period's limit is used; null: not known. */
	percent: number | null;
	/** The period is a window of a limit. */
	partShown: boolean;
}) {
	const wide = useWideLayout();
	const { rows, total } = spend;
	const cost = total.costUsd !== null;
	const share = (tokens: number) =>
		total.tokens > 0 ? (100 * tokens) / total.tokens : 0;
	const partHead = `Part of the ${percent === null ? "limit" : `${Math.round(percent)} %`} (estimate)`;

	if (rows.length === 0)
		return (
			<p className="empty-line">
				<Icon name="info" size="sm" />
				No tokens in this time.
			</p>
		);
	const bar = (tokens: number) => (
		<span className="us-bar" aria-hidden="true">
			<i style={{ width: `${share(tokens)}%` }} />
		</span>
	);
	return (
		<>
			{wide ? (
				<div className="tbl-scroll">
					<table className="tbl compact">
						<thead>
							<tr>
								<th>{dimension}</th>
								<th className="r">Tokens</th>
								<th className="us-colbar">Share of tokens</th>
								<th className="r mm-col-c">From cache</th>
								{partShown ? <th className="r">{partHead}</th> : null}
								{cost ? <th className="r">Cost (estimate)</th> : null}
							</tr>
						</thead>
						<tbody>
							{rows.map((row) => (
								<tr key={row.key ?? ""}>
									<td>
										<span className="us-name">
											<Swatch slot={slot(row.key)} />
											<bdi>{name(row.key)}</bdi>
										</span>
									</td>
									<td className="r num">{tokensText(row.tokens)}</td>
									<td className="us-colbar">
										<span className="us-share">
											{bar(row.tokens)}
											<span className="num">
												{Math.round(share(row.tokens))} %
											</span>
										</span>
									</td>
									<td className="r num mm-col-c">
										{tokensText(row.cacheRead)}
									</td>
									{partShown ? (
										<td className="r num">{partOf(row.limitPart)}</td>
									) : null}
									{cost ? (
										<td className="r num">
											{row.costUsd === null ? "—" : money(row.costUsd)}
										</td>
									) : null}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : (
				<div className="list">
					{rows.map((row) => (
						<div className="lrow us-prow" key={row.key ?? ""}>
							<Swatch slot={slot(row.key)} />
							<div className="name-2">
								<b>
									<bdi>{name(row.key)}</bdi>
								</b>
								<span className="mm-wrap">
									{tokensText(row.tokens)} tokens ·{" "}
									{Math.round(share(row.tokens))} % of them
									{cost && row.costUsd !== null
										? ` · ${money(row.costUsd)}`
										: ""}
								</span>
								{bar(row.tokens)}
							</div>
							{partShown ? (
								<div className="lrow-trail">
									<span className="us-part">
										{partOf(row.limitPart)}
										<small>of limit, estimate</small>
									</span>
								</div>
							) : null}
						</div>
					))}
				</div>
			)}
			<p className="us-total">
				<b className="num">{tokensText(total.tokens)}</b> tokens, plus{" "}
				{tokensText(total.cacheRead)} read from the cache.
				{total.costUsd !== null ? (
					<>
						{" "}
						<b className="num">{money(total.costUsd)}</b> at API list prices{" "}
						<Badge kind="outline">Estimate</Badge> Your plan is not billed per
						token.
						{total.unpriced > 0
							? ` The amount leaves out ${tokensText(total.unpriced)} tokens neod has no price for.`
							: null}
					</>
				) : null}
			</p>
		</>
	);
}
