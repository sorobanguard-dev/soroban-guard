/**
 * The message of a thrown or rejected value, for a report or the terminal.
 *
 * An `Error` gives its message unchanged. The Stellar SDK also rejects with
 * plain objects, such as a JSON-RPC error `{ code, message }`, which
 * `String()` turns into "[object Object]"; those give their `message`, with
 * the `code` when there is one. An object with no string message is named by
 * its field names only: its values can hold request data such as headers or
 * an endpoint carrying an API key. Never throws, since it runs inside the
 * handlers that record a failure: a throwing getter yields a fixed message.
 */
export function errorText(error: unknown): string {
	try {
		return describe(error);
	} catch {
		return "an error whose details could not be read";
	}
}

/**
 * A Stellar secret seed: `S` and 55 base32 characters, standing alone. The
 * boundaries matter: a muxed address (`M…`, 69 characters) or another long
 * base32 run can contain `S` followed by 55 base32 characters, and must not
 * be cut into.
 */
const SECRET_SEED = /(?<![A-Z2-7])S[A-Z2-7]{55}(?![A-Z2-7])/g;

/**
 * Replace anything shaped like a Stellar secret seed.
 *
 * The last line of defence at an output boundary: a key pasted into the
 * wrong argument can reach a message built elsewhere, and a message is
 * easier to scrub than every path that might quote it.
 */
export function redactSecretSeeds(text: string): string {
	return text.replace(SECRET_SEED, "<redacted secret key>");
}

function describe(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	if (typeof error !== "object" || error === null) {
		return String(error);
	}
	const { message, code } = error as { message?: unknown; code?: unknown };
	if (typeof message === "string") {
		return typeof code === "number" || typeof code === "string"
			? `${message} (code ${code})`
			: message;
	}
	const fields = Object.keys(error);
	const listed = fields.slice(0, 5).join(", ");
	const more = fields.length > 5 ? `, and ${fields.length - 5} more` : "";
	return fields.length === 0
		? "an error object with no message"
		: `an error object with no message (fields: ${listed}${more})`;
}
