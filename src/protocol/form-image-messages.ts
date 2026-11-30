/**
 * The picture exchange of an `ask` HTML form on the `omp:chat-*` wire (docs/designs/2026-11-27-chat-ask-html-form.md, "Pictures").
 *
 * The page's policy allows only `img-src data:` and the extension's own origin, so a form's remote, `file:` and session-relative
 * pictures are read by the host and handed over as `data:` URIs:
 *
 * | message | direction | content |
 * | --- | --- | --- |
 * | `omp:chat-form-image-read` | page → host | `requestId` (page-minted, correlates the answer), `formId` (the form's request id), `src` (one source of that form) |
 * | `omp:chat-form-image` | host → page | `requestId`, `formId`, then `ok: true` with the `dataUri`, or `ok: false` with a `reason` from the fixed list |
 *
 * A read-only query like `omp:chat-magic-keywords-read`: no mutation slot, no writer authority, answered to the asking page alone,
 * not bound to a conversation epoch (the `formId` is the fence: an answer for a form the page no longer shows is dropped there).
 * A failure reason is one of a fixed list, never the operating system's error text or a path (ADR-0017).
 *
 * `chat-messages.ts` calls the parsers here after it has checked the page's `requestId`, so this module imports nothing from it.
 */

/** Longest `src` a read may carry (the scan of `src/host/form-images.ts` lists no longer one). */
export const MAX_FORM_IMAGE_SRC_CHARS = 4096;
/** Longest form id (the bound of a dialog id on this wire). */
const MAX_FORM_ID_CHARS = 256;
/** Characters of the data URI of the largest picture (10 MiB as base64) and its `data:` head. */
const MAX_FORM_IMAGE_DATA_URI_CHARS = Math.ceil((10 * 1024 * 1024) / 3) * 4 + 64;
/** A page-minted request id: 128 random bits as lowercase hex. */
const REQUEST_ID = /^[0-9a-f]{32}$/;
const DATA_URI_HEAD = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml);base64,/;
const STATUS_REASON = /^HTTP [1-9][0-9]{2}$/;

/** The reasons a picture is not served, but for `HTTP <status>`: the host's loader's list and the one the route adds itself. */
const FIXED_REASONS = [
	"not an image of this form",
	"no working directory",
	"not found",
	"timed out after 10 s",
	"larger than 10 MiB",
	"not a PNG, JPEG, GIF, WebP or SVG image",
	"blocked path",
	"address not public",
	"could not be read",
	"form image budget used up",
	"too large for this connection",
] as const;

export type ChatFormImageReason = (typeof FIXED_REASONS)[number] | `HTTP ${number}`;

/** What the runtime posts when the route refuses the picture's reply as too large (the bridge route's frame ceiling). */
export const FORM_IMAGE_TOO_LARGE_REASON: ChatFormImageReason = "too large for this connection";

function isReason(value: unknown): value is ChatFormImageReason {
	return typeof value === "string" && ((FIXED_REASONS as readonly string[]).includes(value) || STATUS_REASON.test(value));
}

function isFormId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_FORM_ID_CHARS;
}

/** Page → host: the picture one source of the open form names. */
export interface ChatFormImageReadMessage {
	type: "omp:chat-form-image-read";
	requestId: string;
	formId: string;
	src: string;
}

/** Host → page: the answer to one read, to the asking page only. */
export type ChatFormImageMessage =
	| { type: "omp:chat-form-image"; requestId: string; formId: string; ok: true; dataUri: string }
	| { type: "omp:chat-form-image"; requestId: string; formId: string; ok: false; reason: ChatFormImageReason };

/** The page's read, whose `requestId` the caller already validated, or `null`. An empty or unknown `src` is parsed and answered as not of the form. */
export function parseFormImageRead(value: Record<string, unknown>, requestId: string): ChatFormImageReadMessage | null {
	const { formId, src } = value;
	if (!isFormId(formId) || typeof src !== "string" || src.length > MAX_FORM_IMAGE_SRC_CHARS) return null;
	return { type: "omp:chat-form-image-read", requestId, formId, src };
}

/** The host's answer, or `null` when its shape is wrong. */
export function parseFormImageHostMessage(value: Record<string, unknown>): ChatFormImageMessage | null {
	const { requestId, formId } = value;
	if (typeof requestId !== "string" || !REQUEST_ID.test(requestId) || !isFormId(formId)) return null;
	if (value.ok === true) {
		const { dataUri } = value;
		if (typeof dataUri !== "string" || dataUri.length > MAX_FORM_IMAGE_DATA_URI_CHARS || !DATA_URI_HEAD.test(dataUri)) return null;
		return { type: "omp:chat-form-image", requestId, formId, ok: true, dataUri };
	}
	return value.ok === false && isReason(value.reason) ? { type: "omp:chat-form-image", requestId, formId, ok: false, reason: value.reason } : null;
}
