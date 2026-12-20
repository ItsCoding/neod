import { Kv } from "@/components/ui/kv";

/** The split-DNS entry the owner makes in the Tailscale admin console, with this host's live address and zone. */
export function TailscaleSteps({
	ip,
	zone,
}: {
	ip: string | null;
	zone: string;
}) {
	return (
		<div>
			<ol className="set-gw-steps">
				<li>
					Open the Tailscale admin console and go to <b>DNS</b>.
				</li>
				<li>
					Under <b>Nameservers</b> choose <b>Add nameserver</b>, then{" "}
					<b>Custom</b>.
				</li>
				<li>
					Enter the address of this host as the nameserver, switch on{" "}
					<b>Restrict to domain</b> and enter the zone.
				</li>
				<li>Save, then press Verify here. The last check should pass.</li>
			</ol>
			<Kv
				compact
				items={[
					{
						k: "Nameserver",
						value: ip ?? "Log in to Tailscale first",
						mono: true,
						copy: ip ?? undefined,
					},
					{ k: "Restrict to domain", value: zone, mono: true, copy: zone },
				]}
			/>
		</div>
	);
}
