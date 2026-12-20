import type { AptPackage } from "@neo/shared";
import { Badge } from "@/components/ui/badge";
import { ResponsiveTable } from "@/components/ui/table";

const versionOf = (p: AptPackage) =>
	p.from ? `${p.from} to ${p.to}` : `new: ${p.to}`;

function Flags({ p }: { p: AptPackage }) {
	return (
		<span className="mx-chips">
			{p.security ? (
				<Badge kind="warn" icon="shield-check">
					Security
				</Badge>
			) : null}
			{p.restarts ? (
				<Badge kind="outline" icon="alert-triangle">
					Restarts services
				</Badge>
			) : null}
		</span>
	);
}

/** The packages a target would install: name, version change, and the security and restart flags. */
export function PackageTable({ packages }: { packages: AptPackage[] }) {
	return (
		<div className="mx-pkgs">
			<ResponsiveTable
				rows={packages}
				rowKey={(p) => p.name}
				columns={[
					{
						key: "name",
						label: "Package",
						render: (p) => (
							<>
								<b className="mono">{p.name}</b>
								<Flags p={p} />
							</>
						),
					},
					{
						key: "version",
						label: "Installed → available",
						render: (p) => <span className="mx-ver">{versionOf(p)}</span>,
					},
				]}
				title={(p) => (
					<>
						<b className="mono">{p.name}</b>
						<Flags p={p} />
					</>
				)}
				sub={(p) => <span className="mx-ver">{versionOf(p)}</span>}
				// the version is in the sub line; without this the list row would also take the second column as its trailing part
				trail={() => null}
			/>
		</div>
	);
}
