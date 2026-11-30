/**
 * The pictures of an HTML `ask` form's card: what the page does with each `image` block
 * (docs/designs/2026-11-27-chat-ask-html-form.md, "Pictures": "What the page does").
 *
 * A `data:` source is checked and shown without the host; any other source is read by the host (`omp:chat-form-image-read`), at
 * most {@link MAX_OUTSTANDING_READS} outstanding per form and the next only when an answer arrives (a form of 64 pictures must
 * not send 64 requests at once: on the bridge route each stays outstanding until answered). The answer is matched by the page's
 * `requestId` and by the form's id; one for a form that is closed, or for a read this card never sent, is dropped. A source is
 * asked once per card and not again after a failure. The state lives in the card's hook only.
 *
 * Neither the model's string nor the host's reaches an `<img>` as it is: a `data:` source or a reply is accepted only when its media
 * type is PNG, JPEG, GIF, WebP or SVG and, for a raster type, `sniffImageMimeType` agrees with the decoded bytes; the picture handed
 * to the card is a `data:` URI the page rebuilds from those bytes with the sniffed type. SVG text is returned as text, for the figure
 * sanitiser (`svg-figure.ts`) to make safe.
 */
import { useEffect, useMemo, useState } from "react";
import { sniffImageMimeType, type SniffedImageMimeType } from "../../shared/image-sniff.ts";
import { guestTransport } from "../bridge.ts";
import type { FormBlock, HtmlForm } from "./html-form/data.ts";
import { newChatRequestId } from "./chat-client.ts";

/** The host's own running limit per form; the page never has more reads outstanding than the host runs. */
export const MAX_OUTSTANDING_READS = 4;

/** A reason of the fixed list (`protocol/form-image-messages.ts`). */
const NOT_AN_IMAGE = "not a PNG, JPEG, GIF, WebP or SVG image";
const UNREACHABLE = "could not be read";

/** What the card draws for one source. */
export type FormPicture =
	| { readonly kind: "loading" }
	| { readonly kind: "failed"; readonly reason: string }
	/** A raster picture, as a `data:` URI the page rebuilt from its sniffed bytes. */
	| { readonly kind: "image"; readonly src: string }
	/** SVG text, still to go through `prepareSvgFigure`. */
	| { readonly kind: "svg"; readonly text: string };

type Outcome = Exclude<FormPicture, { kind: "loading" }>;

const LOADING: FormPicture = { kind: "loading" };
const DATA_SOURCE = /^data:/i;
const RASTER_TYPES: Readonly<Record<string, SniffedImageMimeType>> = {
	"image/png": "image/png",
	"image/jpeg": "image/jpeg",
	"image/gif": "image/gif",
	"image/webp": "image/webp",
};
const SVG_TYPE = "image/svg+xml";
const STRIP_BYTE_ORDER_MARK = /^\uFEFF/;

function failed(reason: string): Outcome {
	return { kind: "failed", reason };
}

/** The bytes of a `%XX`-escaped text (an unescaped `data:` body): escapes become their byte, any other character its UTF-8. */
function percentDecoded(text: string): Uint8Array {
	const encoder = new TextEncoder();
	const out: number[] = [];
	for (let at = 0; at < text.length; ) {
		const hex = text[at] === "%" ? text.slice(at + 1, at + 3) : "";
		if (/^[0-9a-fA-F]{2}$/.test(hex)) {
			out.push(Number.parseInt(hex, 16));
			at += 3;
			continue;
		}
		const point = text.codePointAt(at)!;
		out.push(...encoder.encode(String.fromCodePoint(point)));
		at += point > 0xffff ? 2 : 1;
	}
	return Uint8Array.from(out);
}

function base64Of(bytes: Uint8Array): string {
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	return btoa(binary);
}

/** A `data:` URI (a model's source or the host's reply) as a picture of the card, or why it is not one. */
export function readPictureDataUri(uri: string): Outcome {
	const comma = uri.indexOf(",");
	if (!DATA_SOURCE.test(uri) || comma < 0) return failed(NOT_AN_IMAGE);
	const parameters = uri.slice("data:".length, comma).split(";").map(part => part.trim().toLowerCase());
	const mediaType = parameters[0] ?? "";
	const base64 = parameters.length > 1 && parameters.at(-1) === "base64";
	const raster = Object.hasOwn(RASTER_TYPES, mediaType) ? RASTER_TYPES[mediaType] : undefined;
	if (raster === undefined && mediaType !== SVG_TYPE) return failed(NOT_AN_IMAGE);
	let bytes: Uint8Array;
	try {
		bytes = base64 ? Uint8Array.from(atob(uri.slice(comma + 1)), character => character.charCodeAt(0)) : percentDecoded(uri.slice(comma + 1));
	} catch {
		return failed(NOT_AN_IMAGE);
	}
	if (raster !== undefined) {
		const sniffed = sniffImageMimeType(bytes);
		return sniffed === raster ? { kind: "image", src: `data:${sniffed};base64,${base64Of(bytes)}` } : failed(NOT_AN_IMAGE);
	}
	try {
		return { kind: "svg", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(STRIP_BYTE_ORDER_MARK, "") };
	} catch {
		return failed(NOT_AN_IMAGE);
	}
}

/** The distinct sources of the form's `image` blocks, in document order. */
function imageSources(form: HtmlForm): string[] {
	const sources = new Set<string>();
	for (const section of form.sections) {
		for (const block of section.blocks as readonly FormBlock[]) if (block.kind === "image") sources.add(block.src);
	}
	return [...sources];
}

/**
 * What to draw for each source of `form`'s image blocks, by source. `formId` is the form's request id: it goes on every read, and an
 * answer for another form is not this card's.
 */
export function useFormPictures(formId: string, form: HtmlForm): (src: string) => FormPicture {
	const sources = useMemo(() => imageSources(form), [form]);
	const local = useMemo(() => new Map(sources.filter(src => DATA_SOURCE.test(src)).map(src => [src, readPictureDataUri(src)] as const)), [sources]);
	const remote = useMemo(() => sources.filter(src => !DATA_SOURCE.test(src)), [sources]);
	const [answers, setAnswers] = useState<ReadonlyMap<string, Outcome>>(() => new Map());

	useEffect(() => {
		const queue = [...remote];
		/** The reads sent and not yet answered: page-minted request id to source. */
		const outstanding = new Map<string, string>();
		const settle = (src: string, outcome: Outcome): void => setAnswers(previous => new Map(previous).set(src, outcome));
		const pump = (): void => {
			while (outstanding.size < MAX_OUTSTANDING_READS && queue.length > 0) {
				const src = queue.shift()!;
				const requestId = newChatRequestId();
				outstanding.set(requestId, src);
				let posted: boolean | void;
				try {
					posted = guestTransport.post({ type: "omp:chat-form-image-read", requestId, formId, src });
				} catch {
					posted = false;
				}
				if (posted === false) {
					outstanding.delete(requestId);
					settle(src, failed(UNREACHABLE));
				}
			}
		};
		const stop = guestTransport.subscribe(message => {
			if (message.type !== "omp:chat-form-image" || message.formId !== formId) return;
			const src = outstanding.get(message.requestId);
			if (src === undefined) return;
			outstanding.delete(message.requestId);
			settle(src, message.ok ? readPictureDataUri(message.dataUri) : failed(message.reason));
			pump();
		});
		pump();
		return () => {
			stop();
			queue.length = 0;
			outstanding.clear();
		};
	}, [formId, remote]);

	return src => local.get(src) ?? answers.get(src) ?? LOADING;
}
