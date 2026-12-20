import type { RouterKind } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Kv } from "@/components/ui/kv";
import { Segmented } from "@/components/ui/segmented";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";

const KINDS = [
	{ value: "unifi", label: "UniFi / UCG" },
	{ value: "generic", label: "Other router" },
];

/**
 * The LAN-mode router guide: UniFi (UCG) first, a generic page as the fallback. The steps come from the server with this
 * host's zone, LAN address and router address filled in; they are plain text and rendered as text.
 */
export function RouterGuide() {
	const [kind, setKind] = useState<RouterKind>("unifi");
	const guide = useQuery({
		queryKey: ["network", "router-guide", kind],
		queryFn: () => trpcClient.network.dns.routerGuide.query({ kind }),
	});
	return (
		<div className="set-gw-guide">
			<Segmented
				label="Router"
				options={KINDS}
				value={kind}
				onValueChange={(next) => setKind(next as RouterKind)}
			/>
			{guide.isError ? (
				<Banner kind="warn" title="The guide needs the names and a LAN address">
					{errorText(guide.error)}
				</Banner>
			) : null}
			<ol className="set-gw-steps" aria-label="Router steps">
				{guide.data?.steps.map((step) => (
					<li key={step.title} className="set-gw-gs">
						<h5>{step.title}</h5>
						<p>{step.body}</p>
						{step.values.length > 0 ? (
							<Kv
								compact
								items={step.values.map((v) => ({
									k: v.label,
									value: v.value,
									mono: true,
									copy: v.value,
								}))}
							/>
						) : null}
						{step.caution ? (
							<p className="set-gw-caution">
								<b>Careful: </b>
								{step.caution}
							</p>
						) : null}
					</li>
				))}
			</ol>
		</div>
	);
}
