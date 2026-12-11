/**
 * Structured data as the text of a `<script type="application/ld+json">`
 * element. `<` is written as its JSON escape, so no string value can close
 * the element early; JSON readers decode it back to the same value.
 */
export function jsonLd(value: unknown): string {
	return JSON.stringify(value).replaceAll("<", "\\u003c");
}
