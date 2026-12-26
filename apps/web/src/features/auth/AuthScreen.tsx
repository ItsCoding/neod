import { PROJECT, repoUrl } from "@neo/shared";
import type { ReactNode } from "react";
import { Mark, Wordmark } from "@/components/brand";
import "./auth-screen.css";

/**
 * The visual layer of every screen before the desktop (sign-in, device approval, the signed-out cover, first-run setup): variant
 * B of `docs/design/login-mocks/`. The flows (SignInFlow, routes/setup) only say what to show; swapping in another
 * variant means replacing this file and its stylesheet.
 */

/** One line of the host panel: "Network: LAN". */
export type AuthFact = {
	label: string;
	value: ReactNode;
	/** A dot before the value: green when all is well, amber when something waits. */
	dot?: "ok" | "warn";
};

/** The host as it looks in the picture: at rest, or with its power button lit (the device waits to be approved). */
export type HostState = "idle" | "power";

function HostArt({ state }: { state: HostState }) {
	const lit = state === "power";
	return (
		<svg
			className="auth-host"
			viewBox="0 0 400 190"
			role="img"
			aria-label={lit ? "The host, power button highlighted" : "The host, idle"}
		>
			<defs>
				<linearGradient id="auth-top" x1="0" y1="0" x2="0" y2="1">
					<stop offset="0" stopColor="#1a1b1f" />
					<stop offset="1" stopColor="#101114" />
				</linearGradient>
				<linearGradient id="auth-face" x1="0" y1="0" x2="0" y2="1">
					<stop offset="0" stopColor="#17181c" />
					<stop offset="1" stopColor="#0c0d0f" />
				</linearGradient>
			</defs>
			<path
				d="M40 58 L74 22 H326 L360 58 Z"
				fill="url(#auth-top)"
				stroke="#2c2d33"
			/>
			<rect
				x="30"
				y="58"
				width="340"
				height="104"
				rx="14"
				fill="url(#auth-face)"
				stroke="#34353c"
			/>
			<rect
				x="30"
				y="152"
				width="340"
				height="10"
				rx="5"
				fill="#08090a"
				opacity=".7"
			/>
			<g fill="#050506" stroke="#2a2b30">
				<rect x="236" y="96" width="34" height="9" rx="2" />
				<rect x="278" y="96" width="34" height="9" rx="2" />
				<rect x="320" y="96" width="22" height="9" rx="2" />
			</g>
			<g stroke="#26272c" strokeWidth="2" strokeLinecap="round">
				<path d="M236 124h106M236 132h106M236 140h106" />
			</g>
			<circle cx="88" cy="100" r="3.2" fill="#3fc57a" opacity=".85" />
			{lit ? (
				<>
					<circle
						className="auth-halo"
						cx="88"
						cy="128"
						r="15"
						fill="none"
						stroke="#4f95ff"
						strokeWidth="2"
					/>
					<circle
						cx="88"
						cy="128"
						r="15"
						fill="#0b1426"
						stroke="#4f95ff"
						strokeWidth="1.5"
					/>
					<path
						d="M88 120v8M82.5 123.5a8 8 0 1 0 11 0"
						fill="none"
						stroke="#7db4ff"
						strokeWidth="2"
						strokeLinecap="round"
					/>
					<path
						d="M88 154v22"
						stroke="#4f95ff"
						strokeWidth="1.5"
						strokeDasharray="3 3"
					/>
					<text
						x="88"
						y="188"
						textAnchor="middle"
						fill="#7db4ff"
						fontFamily="ui-monospace,Menlo,monospace"
						fontSize="12"
					>
						power button
					</text>
				</>
			) : (
				<>
					<circle cx="88" cy="128" r="15" fill="#08090a" stroke="#3a3b42" />
					<circle
						cx="88"
						cy="128"
						r="5"
						fill="none"
						stroke="#6a6b73"
						strokeWidth="2"
					/>
				</>
			)}
		</svg>
	);
}

/** The first-load screen: the mark alone, so a cold start never shows an empty page. Announces "Loading". */
export function Splash() {
	return (
		<div className="auth-splash" role="status">
			<span className="auth-mark">
				<Mark />
			</span>
			<span className="sr-only">Loading…</span>
		</div>
	);
}

export function AuthScreen({
	title,
	subtitle,
	host = "idle",
	caption,
	facts,
	overlay = false,
	lead,
	children,
}: {
	title: string;
	subtitle?: ReactNode;
	/** A mark above the title, which centres the page: an end state. */
	lead?: ReactNode;
	host?: HostState;
	/** Under the picture: the host's name. */
	caption?: string;
	facts: readonly AuthFact[];
	/** Inside a cover (the signed-out sign-in): the page is not a page of its own, so no `main` landmark. */
	overlay?: boolean;
	children: ReactNode;
}) {
	const body = (
		<div className={lead ? "auth-in is-centred" : "auth-in"}>
			{lead}
			<h1>{title}</h1>
			{subtitle ? <p className="auth-sub">{subtitle}</p> : null}
			{children}
		</div>
	);
	// The source link is on every sign-in screen: AGPL section 13 reaches the people who are not the owner too.
	const pane = (
		<>
			{body}
			<footer className="auth-foot">
				<a href={repoUrl()} target="_blank" rel="noreferrer">
					Source
				</a>
			</footer>
		</>
	);
	return (
		<div className="auth-screen">
			<aside className="auth-dev">
				<div className="auth-brand">
					<Wordmark name={PROJECT.name} />
				</div>
				<div className="auth-stage">
					<HostArt state={host} />
					{caption ? <p className="auth-cap">{caption}</p> : null}
				</div>
				<dl className="auth-facts">
					{facts.map((fact) => (
						<FactRow key={fact.label} fact={fact} />
					))}
				</dl>
			</aside>
			{overlay ? (
				<div className="auth-pane">{pane}</div>
			) : (
				<main className="auth-pane">{pane}</main>
			)}
		</div>
	);
}

function FactRow({ fact }: { fact: AuthFact }) {
	return (
		<>
			<dt>{fact.label}</dt>
			<dd>
				{fact.dot ? (
					<span
						className={fact.dot === "warn" ? "auth-dot is-warn" : "auth-dot"}
						aria-hidden="true"
					/>
				) : null}
				{fact.value}
			</dd>
		</>
	);
}
