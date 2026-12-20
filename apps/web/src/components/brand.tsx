/**
 * The neod logo: the symbol (an arch with a plug) and the symbol with its lettering. The shapes are the owner's, drawn once
 * here. The dark parts take `currentColor`; the plug takes `--logo-plug`, which the theme sets (a purple that fits each
 * background). Sources: `docs/brand/`.
 */

const SYMBOL =
	"M0 48V23A17 17 0 0 1 17 6H47A17 17 0 0 1 64 23V48Q64 54 58 54H52V36H41V28H23V36H12V54H6Q0 54 0 48Z";

const LETTERS = [
	"M0 53V36A17 17 0 0 1 34 36V53Q34 54 33 54H25Q24 54 24 53V36A7 7 0 0 0 10 36V53Q10 54 9 54H1Q0 54 0 53Z",
	"M47 39C48.7 46 56.9 48 62 42Q62.4 41.5 63 41.8L69.5 45.6C63 57 45 58 38.5 44C32.5 31 42.6 19 54.5 19C66 19 73.5 28 72 38Q71.8 39 71 39ZM47.5 32.5H62C60 25 50 25 47.5 32.5Z",
	"M92.5 19A17.75 17.75 0 1 1 92.5 54.5A17.75 17.75 0 1 1 92.5 19ZM92.5 29A7.75 7.75 0 1 1 92.5 44.5A7.75 7.75 0 1 1 92.5 29Z",
	"M138 21V9Q138 8 139 8H147Q148 8 148 9V37C148 47 140 54.5 130.3 54.5A17.75 17.75 0 1 1 138 21ZM130.3 29A7.75 7.75 0 1 1 130.3 44.5A7.75 7.75 0 1 1 130.3 29Z",
];

function Shapes() {
	return (
		<>
			<path fill="currentColor" d={SYMBOL} />
			<rect className="logo-plug" x="17" y="41" width="30" height="22" rx="4" />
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
			viewBox="0 0 224 64"
			role="img"
			aria-label={name}
		>
			<title>{name}</title>
			<Shapes />
			<g transform="translate(75 1)" fill="currentColor" fillRule="evenodd">
				{LETTERS.map((d) => (
					<path key={d} d={d} />
				))}
			</g>
		</svg>
	);
}
