import {
	LOGO_LETTERS,
	LOGO_LETTERS_AT,
	LOGO_PLUG,
	LOGO_SYMBOL,
	LOGO_VIEW_BOX,
} from "@neo/shared";

/**
 * The neod logo: the symbol (an arch with a plug) and the symbol with its lettering. The shapes are in `@neo/shared`
 * (`logo.ts`), where the pages the server writes take them from too. The dark parts take `currentColor`; the plug takes
 * `--logo-plug`, which the theme sets (a purple that fits each background).
 */

function Shapes() {
	return (
		<>
			<path fill="currentColor" d={LOGO_SYMBOL} />
			<rect className="logo-plug" {...LOGO_PLUG} />
		</>
	);
}

/** The symbol alone, for places that name the app next to it (menu bar, About, the splash). */
export function Mark({ className = "logo-mark" }: { className?: string }) {
	return (
		<svg className={className} viewBox="0 0 64 64" aria-hidden="true">
			<Shapes />
		</svg>
	);
}

/** The symbol with the lettering, for places where the logo stands alone (sign-in, setup). */
export function Wordmark({
	className = "wordmark",
	name,
}: {
	className?: string;
	/** The accessible name: the product's name, written once by the caller. */
	name: string;
}) {
	return (
		<svg
			className={className}
			viewBox={LOGO_VIEW_BOX}
			role="img"
			aria-label={name}
		>
			<title>{name}</title>
			<Shapes />
			<g transform={LOGO_LETTERS_AT} fill="currentColor" fillRule="evenodd">
				{LOGO_LETTERS.map((d) => (
					<path key={d} d={d} />
				))}
			</g>
		</svg>
	);
}
