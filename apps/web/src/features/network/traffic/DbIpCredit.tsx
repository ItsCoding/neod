import clsx from "clsx";

/** The credit the DB-IP Lite licence (CC BY 4.0) asks for, with its link. */
export function DbIpCredit({ className }: { className?: string }) {
	return (
		<span className={clsx("nf-credit", className)}>
			<a href="https://db-ip.com" target="_blank" rel="noopener noreferrer">
				IP geolocation by DB-IP
			</a>
		</span>
	);
}
