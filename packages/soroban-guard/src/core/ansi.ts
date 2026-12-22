/**
 * The smallest colour layer that does the job: raw SGR codes, no
 * dependency.
 *
 * A palette package would be one more thing to audit in a tool that signs
 * transactions, and the surface actually needed here is five colours and a
 * dim. `style` is the only entry point, so a caller cannot forget the
 * reset that leaks colour into the next line.
 */

/** SGR codes, resolved by name so call sites read as intent. */
const CODES = {
	green: 32,
	red: 31,
	yellow: 33,
	blue: 34,
	grey: 90,
	bold: 1,
	dim: 2,
} as const;

export type StyleName = keyof typeof CODES;

/**
 * Wrap text in one style, or return it untouched when colour is off.
 *
 * The `enabled` flag is a parameter rather than a module-level check so the
 * renderer stays pure: a test asserts both the coloured and the plain form
 * without touching `process.stdout` or the environment.
 */
export function style(text: string, name: StyleName, enabled: boolean): string {
	return enabled ? `\u001B[${CODES[name]}m${text}\u001B[0m` : text;
}

/**
 * Code points that take no cell of their own: combining marks, variation
 * selectors, joiners and other format characters, and the zero-width space.
 */
const ZERO_WIDTH = /^(?:\p{Mn}|\p{Me}|\p{Cf})$/u;

/** Emoji drawn two cells wide without a variation selector. */
const EMOJI_PRESENTATION = /^\p{Emoji_Presentation}$/u;

/** Skin-tone modifiers combine with the emoji before them. */
const EMOJI_MODIFIER = /^\p{Emoji_Modifier}$/u;

/** One half of a flag; a pair draws a single glyph. */
const REGIONAL_INDICATOR = /^\p{Regional_Indicator}$/u;

const ZERO_WIDTH_JOINER = 0x200d;
const EMOJI_VARIATION_SELECTOR = 0xfe0f;

/**
 * Columns one code point occupies in a terminal cell grid.
 *
 * A wcwidth-style approximation, not a Unicode database: the cases that
 * actually occur in this tool's output are combining marks (zero), CJK
 * (two), and emoji (two). Ranges rather than a dependency because a table
 * shipped in the repo is auditable, while a package is one more thing to
 * trust in a tool that signs transactions. Emoji presentation comes from
 * Unicode's own property, so a symbol such as ✓ stays one cell while ⚽ is
 * two.
 */
function codePointWidth(point: string): number {
	const cp = point.codePointAt(0) ?? 0;
	if (
		cp < 32 ||
		(cp >= 0x7f && cp < 0xa0) ||
		ZERO_WIDTH.test(point) ||
		EMOJI_MODIFIER.test(point)
	) {
		return 0;
	}
	if (EMOJI_PRESENTATION.test(point)) {
		return 2;
	}
	if (
		(cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals, Kangxi, symbols
		(cp >= 0x3041 && cp <= 0x33ff) || // kana through CJK compatibility
		(cp >= 0x3400 && cp <= 0x4dbf) || // CJK extension A
		(cp >= 0x4e00 && cp <= 0x9fff) || // CJK unified ideographs
		(cp >= 0xa000 && cp <= 0xa4cf) || // Yi
		(cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo extended-A
		(cp >= 0xac00 && cp <= 0xd7a3) || // Hangul syllables
		(cp >= 0xf900 && cp <= 0xfaff) || // CJK compatibility ideographs
		(cp >= 0xfe10 && cp <= 0xfe19) || // vertical forms
		(cp >= 0xfe30 && cp <= 0xfe6f) || // CJK compatibility forms
		(cp >= 0xff00 && cp <= 0xff60) || // fullwidth forms
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1f64f) || // emoji: pictographs and symbols
		(cp >= 0x1f680 && cp <= 0x1f6ff) || // emoji: transport
		(cp >= 0x1f900 && cp <= 0x1f9ff) || // emoji: supplemental
		(cp >= 0x1fa70 && cp <= 0x1faff) || // emoji: extended-A
		(cp >= 0x20000 && cp <= 0x3fffd) // CJK extensions B and beyond
	) {
		return 2;
	}
	return 1;
}

/**
 * Printable width in terminal columns.
 *
 * East Asian wide characters and emoji take two cells, combining marks
 * none. A sequence draws as one glyph: a ZWJ join adds no width, a U+FE0F
 * selector promotes its base to emoji presentation, a skin-tone modifier
 * rides on the emoji before it, and a pair of regional indicators is one
 * flag.
 */
export function displayWidth(text: string): number {
	let width = 0;
	// Width of the last base, which a variation selector or joiner can
	// still extend, and its code point for pairing regional indicators.
	let lastWidth = 0;
	let lastCp = 0;
	let joined = false;
	for (const point of text) {
		const cp = point.codePointAt(0) ?? 0;
		if (cp === ZERO_WIDTH_JOINER) {
			joined = true;
			continue;
		}
		if (cp === EMOJI_VARIATION_SELECTOR) {
			// Emoji presentation: a one-cell base is drawn two cells wide.
			if (lastWidth === 1) {
				width += 1;
				lastWidth = 2;
			}
			continue;
		}
		if (joined) {
			// The joined glyph is one cluster; its base is already counted.
			joined = false;
			lastCp = cp;
			continue;
		}
		const pointWidth = codePointWidth(point);
		if (pointWidth === 0) {
			continue;
		}
		if (
			REGIONAL_INDICATOR.test(point) &&
			REGIONAL_INDICATOR.test(String.fromCodePoint(lastCp))
		) {
			// A pair of regional indicators is a single flag.
			lastCp = 0;
			continue;
		}
		width += pointWidth;
		lastWidth = pointWidth;
		lastCp = cp;
	}
	return width;
}

/**
 * Printable width, ignoring the SGR sequences `style` inserts.
 *
 * Padding a coloured string with `padEnd` would count the escape bytes and
 * under-pad by about ten columns per cell, which is what turns a table into
 * a staircase. Every alignment decision measures with this instead.
 */
export function visibleWidth(text: string): number {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matching SGR escapes is the point
	return displayWidth(text.replace(/\u001B\[[0-9;]*m/g, ""));
}

/**
 * Text from outside the tool (contract strings, RPC diagnostics) made safe
 * to print. C0/C1 controls (ESC starts colour and cursor sequences, and a
 * newline would split one check across lines), line and paragraph
 * separators, and bidi overrides that reorder what follows become a space.
 */
export function terminalText(text: string): string {
	return text.replace(/(?:\p{Cc}|\p{Zl}|\p{Zp}|\p{Bidi_Control})+/gu, " ");
}

/** `padEnd` that measures printable width rather than raw length. */
export function padVisible(text: string, width: number): string {
	const gap = width - visibleWidth(text);
	return gap > 0 ? text + " ".repeat(gap) : text;
}

/**
 * Whether this stream should get colour.
 *
 * `NO_COLOR` is honoured because it is the de facto standard for exactly
 * this, and a piped stream gets none: a report redirected to a file should
 * be greppable, not full of escape bytes. `hasColors` is asked rather than
 * assumed since it exists only on a real TTY stream.
 */
export function supportsColor(stream: {
	isTTY?: boolean;
	hasColors?: () => boolean;
}): boolean {
	// Present means off, even empty: that is the NO_COLOR standard, and an
	// empty export (`NO_COLOR= command`) is the common way to set it. A
	// browser has no `process` at all, and that is not an error: it just has
	// no environment preference to honour.
	if (typeof process !== "undefined" && process.env?.NO_COLOR !== undefined) {
		return false;
	}
	if (stream.isTTY !== true) {
		return false;
	}
	return stream.hasColors?.() ?? true;
}
