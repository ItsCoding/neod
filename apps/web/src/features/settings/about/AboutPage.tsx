import { docsUrl, PROJECT, sourceUrl } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { Kv } from "@/components/ui/kv";
import { SectionHead } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { useHostInfo } from "@/lib/host";
import { errorText } from "../format";
import { SettingsHead } from "../SettingsHead";
import { JobsHistory } from "../system/JobsHistory";
import { FeaturesCard } from "./FeaturesCard";
import { ServerCard } from "./ServerCard";
import "../settings.css";

/** The licence name as the page shows it; the full text is `LICENSE` (served next to the app). */
const LICENCE_NAME = "GNU AGPL v3 or later";

/**
 * Settings > About: the running version, its licence, where its source is (AGPL section 13), this server's facts, the features
 * that are on, the recent jobs and the notices.
 */
export function AboutPage() {
	const info = useHostInfo();
	return (
		<div className="set">
			<SettingsHead current="about" />
			<div className="set-sections">
				{info.isPending ? (
					<Skeleton kind="rows" lines={3} />
				) : info.isError ? (
					<Banner
						kind="error"
						title="Could not read the host"
						action={
							<RetryButton
								loading={info.isFetching}
								onClick={() => void info.refetch()}
							/>
						}
					>
						{errorText(info.error)}
					</Banner>
				) : (
					<>
						<AboutNeod version={info.data.neoVersion} />
						<ServerCard host={info.data} />
					</>
				)}
				<FeaturesCard />
				<JobsHistory />
				<Documents />
			</div>
		</div>
	);
}

function AboutNeod({ version }: { version: string }) {
	const source = sourceUrl(version);
	return (
		<section aria-label="About neod">
			<SectionHead
				title="About neod"
				desc="The version this server runs, and the terms it is shared under."
			/>
			<div className="card card-b">
				<Kv
					items={[
						{ k: "neod version", value: version, mono: true },
						{ k: "Licence", value: LICENCE_NAME },
						{ k: "Copyright", value: PROJECT.copyright },
						{
							k: "Source code of this version",
							value: (
								<a href={source} target="_blank" rel="noreferrer">
									{source}
								</a>
							),
						},
					]}
				/>
			</div>
		</section>
	);
}

function Documents() {
	return (
		<section aria-label="Documents">
			<SectionHead title="Documents" />
			<div className="card card-b">
				<ul>
					<li>
						<a href="/LICENSE">Licence text (LICENSE)</a>
					</li>
					<li>
						<a href="/THIRD-PARTY-NOTICES.md">Third-party notices</a>
					</li>
					<li>
						<a href={docsUrl()} target="_blank" rel="noreferrer">
							Documentation
						</a>
					</li>
				</ul>
			</div>
		</section>
	);
}
