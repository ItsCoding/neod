import { NEO_SELF_CONTENTS } from "@neo/shared";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/** neo's own backup: the fixed list, what is not in it and what to do after losing the host. */
export function NeoIncluded() {
	const go = useGo();
	return (
		<div className="bk-inc">
			<Card
				title="Always in a backup of neod"
				subtitle="The list is fixed. neod cannot leave a part out."
			>
				<ul className="bk-fixed">
					{NEO_SELF_CONTENTS.included.map((entry) => (
						<li key={entry.id}>
							<Icon name="check-circle" size="sm" />
							<div>
								<b>{entry.label}</b>
								<span>{entry.detail}</span>
							</div>
						</li>
					))}
				</ul>
			</Card>
			<Card title="Not in it">
				<ul className="bk-fixed is-no">
					<li>
						<Icon name="lock" size="sm" />
						<div>
							<b>The repository password</b>
							<span>
								It is kept apart on purpose: whoever has the backup must not
								also have the password. Store it outside neod.
							</span>
						</div>
					</li>
					{NEO_SELF_CONTENTS.excluded.map((entry) => (
						<li key={entry.id}>
							<Icon name="monitor" size="sm" />
							<div>
								<b>{entry.label}</b>
								<span>{entry.detail}</span>
							</div>
						</li>
					))}
				</ul>
			</Card>
			<Card title="After losing the host">
				<ol className="bk-flow">
					<li>
						<div>
							<b>Install neod again</b>
							<span>On the same or a new computer, as the first time.</span>
						</div>
					</li>
					<li>
						<div>
							<b>Connect the NAS share</b>
							<span>
								Disk, NAS shares, then the share the repository is on.
							</span>
						</div>
					</li>
					<li>
						<div>
							<b>Restore neod from the repository</b>
							<span>
								You need the repository password. The commands are under
								“Restoring without neod” in Storage.
							</span>
						</div>
					</li>
				</ol>
				<Button icon="database" onClick={() => go("/backups/storage")}>
					Open Storage
				</Button>
			</Card>
		</div>
	);
}
