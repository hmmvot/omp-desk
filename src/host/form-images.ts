/**
 * The host's picture loader for an `ask` form (design 2026-11-27-chat-ask-html-form, "Pictures"; ADR-0086).
 *
 * The Chat page's policy allows only `img-src data:` and the extension's own origin, so a form's remote, `file:` and
 * session-relative pictures reach the page as `data:` URIs that this module makes, under limits of size (10 MiB each, 64 MiB
 * a form), time (10 s a read), type (PNG, JPEG, GIF, WebP or SVG text, by the bytes) and address (global unicast http(s)
 * addresses, a local file on a fixed drive). It knows nothing of the page's protocol: the runtime asks, this answers.
 *
 * Why it requests an IP literal with `node:http`/`node:https` and neither `fetch` nor a `lookup` hook: VS Code replaces the
 * global `fetch` with Electron's `net.fetch` (its own resolver), and its proxy patch can replace a request's agent and send it
 * through a proxy that resolves the name itself, so a hook would not run. The host resolves the name, judges every address,
 * and connects to one it judged, with the name in `Host` (and in `servername` for https, so SNI and the certificate check
 * still use the name).
 *
 * A failure is one of a fixed list of short reasons, never the operating system's error text or a path (ADR-0017).
 */
import { Buffer, isUtf8 } from "node:buffer";
import { promises as dnsPromises } from "node:dns";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sniffImageMimeType } from "../shared/image-sniff.ts";
import { win32Native } from "../wire/win32-native.ts";

/** Distinct sources the scan lists for one form, and the longest one it lists. */
export const MAX_FORM_IMAGE_SOURCES = 64;
export const MAX_FORM_IMAGE_SOURCE_CHARS = 4096;
/** The most one picture may be, whatever the way it is read. */
export const MAX_FORM_IMAGE_BYTES = 10 * 1024 * 1024;
/** The most image bytes one form is served in total; each distinct source is charged once, when its bytes have been read. */
export const FORM_IMAGE_BUDGET_BYTES = 64 * 1024 * 1024;
/** Reads that run at once for one form; further ones wait their turn, first in first out. */
export const FORM_IMAGE_CONCURRENCY = 4;
/** Redirects followed for one picture, each judged again. */
export const FORM_IMAGE_MAX_REDIRECTS = 5;
/** The whole read, DNS and body included. */
export const FORM_IMAGE_TIMEOUT_MS = 10_000;
/** How far into an SVG's text its `<svg` start tag may begin, after the byte order mark, XML declaration and comments. */
const SVG_START_WINDOW = 4096;
const READ_CHUNK_BYTES = 1024 * 1024;

/** Why a picture was not served: the design's fixed list (the runtime adds `too large for this connection` itself). */
export type FormImageReason =
	| "not an image of this form"
	| "no working directory"
	| "not found"
	| `HTTP ${number}`
	| "timed out after 10 s"
	| "larger than 10 MiB"
	| "not a PNG, JPEG, GIF, WebP or SVG image"
	| "blocked path"
	| "address not public"
	| "could not be read"
	| "form image budget used up";

export type FormImageResult =
	| { readonly ok: true; readonly dataUri: string }
	| { readonly ok: false; readonly reason: FormImageReason };

// ---------------------------------------------------------------------------------------------------------------------
// The scan

/** `<img` followed by what ends a tag name in HTML: a space character, `/` or `>`. */
const IMG_START_TAG = /<img(?=[\t\n\f\r />])/gi;
const DATA_SOURCE = /^data:/i;
const PREDEFINED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", AMP: "&", lt: "<", LT: "<", gt: ">", GT: ">", quot: '"', QUOT: '"', apos: "'" };
// Numeric references (with or without the semicolon), predefined ones with it, and the legacy forms of amp, lt, gt and quot
// without it, which HTML does not decode in an attribute when `=` or a letter or digit follows.
const CHARACTER_REFERENCE = /&(?:#([0-9]+);?|#[xX]([0-9a-fA-F]+);?|(amp|AMP|lt|LT|gt|GT|quot|QUOT|apos);|(amp|AMP|lt|LT|gt|GT|quot|QUOT)(?![=A-Za-z0-9]))/g;

function isTagSpace(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

function decodeReferences(value: string): string {
	if (!value.includes("&")) return value;
	return value.replace(CHARACTER_REFERENCE, (_match, decimal: string | undefined, hex: string | undefined, named: string | undefined, legacy: string | undefined) => {
		if (decimal !== undefined || hex !== undefined) {
			const code = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex as string, 16);
			return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\ufffd" : String.fromCodePoint(code);
		}
		return PREDEFINED_ENTITIES[(named ?? legacy) as string] as string;
	});
}

/**
 * Reads one start tag from just after `<img` and returns its first `src` (decoded and trimmed as the page's parser takes it,
 * `null` when it has none) and where the tag ends. An attribute is a name, then optionally `=` and a quoted or bare value;
 * a tag that ends with the text keeps what it found, since the scan over-approximates on purpose.
 */
function readImgTag(html: string, from: number): { readonly src: string | null; readonly end: number } {
	const length = html.length;
	let src: string | null = null;
	let at = from;
	for (;;) {
		while (at < length && (isTagSpace(html.charCodeAt(at)) || html.charCodeAt(at) === 0x2f)) at++;
		if (at >= length) return { src, end: length };
		if (html.charCodeAt(at) === 0x3e) return { src, end: at + 1 };
		const nameStart = at++;
		for (; at < length; at++) {
			const code = html.charCodeAt(at);
			if (isTagSpace(code) || code === 0x2f || code === 0x3e || code === 0x3d) break;
		}
		const name = html.slice(nameStart, at).toLowerCase();
		while (at < length && isTagSpace(html.charCodeAt(at))) at++;
		let value = "";
		if (html.charCodeAt(at) === 0x3d) {
			at++;
			while (at < length && isTagSpace(html.charCodeAt(at))) at++;
			const quote = html.charAt(at);
			if (quote === '"' || quote === "'") {
				const close = html.indexOf(quote, at + 1);
				if (close < 0) return { src, end: length };
				value = html.slice(at + 1, close);
				at = close + 1;
			} else {
				const valueStart = at;
				while (at < length && !isTagSpace(html.charCodeAt(at)) && html.charCodeAt(at) !== 0x3e) at++;
				value = html.slice(valueStart, at);
			}
		}
		if (name === "src" && src === null) src = decodeReferences(value).trim();
	}
}

/**
 * The picture sources a form's HTML names: the `src` of each `<img>` start tag, in document order, at most
 * {@link MAX_FORM_IMAGE_SOURCES} distinct ones of at most {@link MAX_FORM_IMAGE_SOURCE_CHARS} characters. A `data:` source is
 * left out (it never goes to the host, and inline icons must not push a web picture out of the list), and so is an empty one.
 * One linear pass; it over-approximates (an `<img>` in a comment or a template is listed), and a source it does not list is
 * one the loader refuses.
 */
export function formImageSources(html: string): string[] {
	const found = new Set<string>();
	const start = new RegExp(IMG_START_TAG.source, IMG_START_TAG.flags);
	for (let match = start.exec(html); match !== null && found.size < MAX_FORM_IMAGE_SOURCES; match = start.exec(html)) {
		const tag = readImgTag(html, match.index + match[0].length);
		start.lastIndex = tag.end;
		const src = tag.src;
		if (src === null || src === "" || src.length > MAX_FORM_IMAGE_SOURCE_CHARS || DATA_SOURCE.test(src)) continue;
		found.add(src);
	}
	return [...found];
}

// ---------------------------------------------------------------------------------------------------------------------
// The type of the bytes

const SVG_START_TAG = /^<svg[\t\n\f\r />]/;
const SVG_START_TAG_LENGTH = 5;

function skipXmlSpace(text: string, from: number): number {
	let at = from;
	while (at < text.length && isTagSpace(text.charCodeAt(at))) at++;
	return at;
}

/**
 * Whether `bytes` are the text of an SVG document: valid UTF-8 without a NUL, whose first 4 KiB hold an `<svg` start tag
 * preceded by nothing but white space, an optional byte order mark, an XML declaration and comments. A small check, not a
 * parse; the page's sanitiser is what makes the SVG safe, and text that passes here but is no figure only shows as one the
 * page cannot draw.
 */
export function looksLikeSvgText(bytes: Uint8Array): boolean {
	if (bytes.includes(0) || !isUtf8(bytes)) return false;
	// A multi-byte character cut at the window's end decodes to U+FFFD, which no rule below looks past.
	const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, SVG_START_WINDOW + SVG_START_TAG_LENGTH)).toString("utf8");
	let at = head.charCodeAt(0) === 0xfeff ? 1 : 0;
	for (;;) {
		at = skipXmlSpace(head, at);
		if (head.startsWith("<?xml", at) && isTagSpace(head.charCodeAt(at + 5))) {
			const end = head.indexOf("?>", at + 5);
			if (end < 0) return false;
			at = end + 2;
		} else if (head.startsWith("<!--", at)) {
			const end = head.indexOf("-->", at + 4);
			if (end < 0) return false;
			at = end + 3;
		} else break;
	}
	return at < SVG_START_WINDOW && SVG_START_TAG.test(head.slice(at, at + SVG_START_TAG_LENGTH));
}

function imageType(bytes: Uint8Array): string | null {
	return sniffImageMimeType(bytes) ?? (looksLikeSvgText(bytes) ? "image/svg+xml" : null);
}

// ---------------------------------------------------------------------------------------------------------------------
// Addresses

// The special-purpose IPv4 ranges (the 240.0.0.0/4 block holds 255.255.255.255), and the special-purpose prefixes that lie
// inside the IPv6 global unicast space 2000::/3: 2001::/23 (Teredo and friends), documentation, 6to4 and 3fff::/20.
const REFUSED_ADDRESSES = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
	["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) REFUSED_ADDRESSES.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) REFUSED_ADDRESSES.addSubnet(network, prefix, "ipv6");
const GLOBAL_UNICAST_V6 = new BlockList();
GLOBAL_UNICAST_V6.addSubnet("2000::", 3, "ipv6");

/**
 * The one allow-list: whether `address` (a literal IPv4 or IPv6 address) is a global unicast address. Everything outside
 * 2000::/3 is refused for IPv6, which covers loopback, unspecified, link-local, unique-local, multicast, IPv4-mapped and NAT64
 * addresses; anything that is not an address is refused.
 */
export function isPublicAddress(address: string): boolean {
	const family = isIP(address);
	try {
		if (family === 4) return !REFUSED_ADDRESSES.check(address, "ipv4");
		if (family === 6) return GLOBAL_UNICAST_V6.check(address, "ipv6") && !REFUSED_ADDRESSES.check(address, "ipv6");
	} catch {
		return false;
	}
	return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// Paths

// The UNC and device-prefix patterns of `wire/private-storage.ts` (`UNC_PREFIX_RE`, `DEVICE_PREFIX_RE`, not exported there):
// a `\\server\share`, `//server/share`, `\\?\` or `\\.\` spelling. Copied on purpose; the rest of `inspectLocalRoot`
// (a 240-character limit) and `onLocalFixedNtfs` (NTFS only) are rules for private storage and do not apply to a picture.
const UNC_PREFIX_RE = /^[\\/]{2}/;
const DEVICE_PREFIX_RE = /^[\\/]{2}[.?][\\/]/;
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const DRIVE_LETTER = /^[A-Za-z]:/;
/** Reserved DOS device names; one is a device whatever follows its first dot, and whatever spaces end it. */
const DOS_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[1-9\u00b9\u00b2\u00b3])$/i;
/** `GetDriveType`'s answer for a fixed drive. */
const DRIVE_FIXED = 3;

function hasDosDeviceComponent(target: string): boolean {
	return target.split(/[\\/]+/).slice(1).some(component => DOS_DEVICE_NAME.test(component.split(".")[0]!.replace(/ +$/, "")));
}

// ---------------------------------------------------------------------------------------------------------------------
// The loader

/** A refusal with its fixed reason; anything else that goes wrong becomes `could not be read`. */
class Refusal extends Error {
	readonly reason: FormImageReason;
	constructor(reason: FormImageReason) {
		super(reason);
		this.reason = reason;
	}
}

const NOT_THIS_FORM: FormImageResult = { ok: false, reason: "not an image of this form" };

function failure(reason: FormImageReason): FormImageResult {
	return { ok: false, reason };
}

/** A name's addresses; `dns.lookup(name, { all: true })` by default. */
export type FormImageLookup = (name: string) => Promise<readonly { readonly address: string; readonly family: number }[]>;
/** What Windows says of a drive root such as `C:\`: `driveType` 3 is a fixed drive; `null` when it cannot be judged. */
export type FormImageVolumeQuery = (root: string) => { readonly driveType: number } | null | Promise<{ readonly driveType: number } | null>;
/** Starts a timer and returns what stops it. */
export type FormImageSchedule = (callback: () => void, milliseconds: number) => () => void;
export interface FormImageTransport {
	readonly http: typeof http.request;
	readonly https: typeof https.request;
}

export interface FormImageLoaderOptions {
	/** The sources of the form's pictures (`formImageSources`); a read of any other source is refused. */
	readonly sources: Iterable<string>;
	/** The conversation's working directory, the base of a relative path; none when the conversation has none. */
	readonly workingDirectory: string | null | undefined;
	/** Name resolution; tests inject. */
	readonly lookup?: FormImageLookup;
	/** The volume query; defaults to the native module's `volumeOf`, and fails closed without it. */
	readonly volumeOf?: FormImageVolumeQuery;
	/** The clock the 10 s limit runs on; defaults to `setTimeout`. */
	readonly schedule?: FormImageSchedule;
	/** Replaces `fs.realpath`; tests inject. */
	readonly realpath?: (target: string) => Promise<string>;
	/** Replaces `node:http`/`node:https` `request`; tests inject. */
	readonly transport?: FormImageTransport;
}

const systemLookup: FormImageLookup = name => dnsPromises.lookup(name, { all: true });
const nativeVolumeOf: FormImageVolumeQuery = async root => (await win32Native())?.volumeOf(root) ?? null;
const systemSchedule: FormImageSchedule = (callback, milliseconds) => {
	const timer = setTimeout(callback, milliseconds);
	return () => clearTimeout(timer);
};
const systemTransport: FormImageTransport = { http: http.request, https: https.request };

/** Rejects with the signal's reason as soon as it aborts, whatever `work` is doing; `work`'s own late outcome is dropped. */
function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
	if (signal.aborted) {
		work.catch(() => undefined);
		return Promise.reject(signal.reason);
	}
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const onAbort = (): void => reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	return promise;
}

function readFailure(error: unknown): Refusal {
	const code = (error as { code?: unknown } | null)?.code;
	return new Refusal(code === "ENOENT" || code === "ENOTDIR" ? "not found" : "could not be read");
}

interface Job {
	readonly src: string;
	readonly resolve: (result: FormImageResult) => void;
}

/**
 * The pictures of one form: created when the form is received, asked with {@link read}, freed with {@link dispose} when the
 * form is answered or withdrawn. Reads wait in a first-in first-out queue and run {@link FORM_IMAGE_CONCURRENCY} at a time
 * (a fifth is queued, never refused: after a Reload Window the old page's reads may still be running); a source asked again
 * while it is being read shares that read, and one already served is served from the form's own results.
 */
export class FormImageLoader {
	readonly #sources: ReadonlySet<string>;
	readonly #workingDirectory: string;
	readonly #lookup: FormImageLookup;
	readonly #volumeOf: FormImageVolumeQuery;
	readonly #schedule: FormImageSchedule;
	readonly #realpath: (target: string) => Promise<string>;
	readonly #transport: FormImageTransport;
	readonly #stored = new Map<string, string>();
	readonly #pending = new Map<string, Promise<FormImageResult>>();
	readonly #queue: Job[] = [];
	readonly #controllers = new Set<AbortController>();
	#running = 0;
	#charged = 0;
	#disposed = false;

	constructor(options: FormImageLoaderOptions) {
		this.#sources = new Set(options.sources);
		this.#workingDirectory = options.workingDirectory ?? "";
		this.#lookup = options.lookup ?? systemLookup;
		this.#volumeOf = options.volumeOf ?? nativeVolumeOf;
		this.#schedule = options.schedule ?? systemSchedule;
		this.#realpath = options.realpath ?? (target => fs.realpath(target));
		this.#transport = options.transport ?? systemTransport;
	}

	/** The picture `src` names, as a `data:` URI, or the reason it was not served. Never rejects. */
	read(src: string): Promise<FormImageResult> {
		if (this.#disposed || !this.#sources.has(src)) return Promise.resolve(NOT_THIS_FORM);
		const stored = this.#stored.get(src);
		if (stored !== undefined) return Promise.resolve({ ok: true, dataUri: stored });
		const pending = this.#pending.get(src);
		if (pending !== undefined) return pending;
		const { promise, resolve } = Promise.withResolvers<FormImageResult>();
		this.#pending.set(src, promise);
		this.#queue.push({ src, resolve });
		this.#pump();
		return promise;
	}

	/** Frees the stored results, answers the queued reads as not of this form and aborts the running ones. */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#stored.clear();
		this.#pending.clear();
		for (const job of this.#queue.splice(0)) job.resolve(NOT_THIS_FORM);
		for (const controller of this.#controllers) controller.abort(new Refusal("not an image of this form"));
	}

	#pump(): void {
		while (this.#running < FORM_IMAGE_CONCURRENCY && this.#queue.length > 0) {
			const job = this.#queue.shift() as Job;
			this.#running++;
			void this.#run(job.src).then(result => {
				this.#running--;
				this.#pending.delete(job.src);
				job.resolve(result);
				this.#pump();
			});
		}
	}

	async #run(src: string): Promise<FormImageResult> {
		if (this.#charged >= FORM_IMAGE_BUDGET_BYTES) return failure("form image budget used up");
		const controller = new AbortController();
		this.#controllers.add(controller);
		const stop = this.#schedule(() => controller.abort(new Refusal("timed out after 10 s")), FORM_IMAGE_TIMEOUT_MS);
		try {
			const bytes = await untilAborted(controller.signal, /^https?:/i.test(src) ? this.#fetch(src, controller.signal) : this.#readFile(src, controller.signal));
			const type = imageType(bytes);
			if (type === null) throw new Refusal("not a PNG, JPEG, GIF, WebP or SVG image");
			if (this.#charged + bytes.length > FORM_IMAGE_BUDGET_BYTES) throw new Refusal("form image budget used up");
			if (this.#disposed) throw new Refusal("not an image of this form");
			this.#charged += bytes.length;
			const dataUri = `data:${type};base64,${bytes.toString("base64")}`;
			this.#stored.set(src, dataUri);
			return { ok: true, dataUri };
		} catch (error) {
			return failure(error instanceof Refusal ? error.reason : "could not be read");
		} finally {
			stop();
			this.#controllers.delete(controller);
			controller.abort(new Refusal("could not be read"));
		}
	}

	// -- http(s) ----------------------------------------------------------------------------------------------------

	async #fetch(src: string, signal: AbortSignal): Promise<Buffer> {
		let url = parseUrl(src);
		for (let followed = 0; ; followed++) {
			const response = await this.#get(url, await this.#publicAddresses(url), signal);
			const status = response.statusCode ?? 0;
			if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
				response.destroy();
				const location = response.headers.location;
				if (location === undefined || location === "") throw new Refusal(`HTTP ${status}`);
				if (followed === FORM_IMAGE_MAX_REDIRECTS) throw new Refusal("could not be read");
				url = parseUrl(location, url);
				continue;
			}
			if (status < 200 || status > 299) {
				response.destroy();
				throw new Refusal(`HTTP ${status}`);
			}
			return readBody(response);
		}
	}

	/** Every address of the URL's host, which must all be global unicast: a literal is judged as it is, a name is resolved. */
	async #publicAddresses(url: URL): Promise<string[]> {
		const host = hostOf(url);
		let addresses: string[];
		if (isIP(host) !== 0) addresses = [host];
		else {
			try {
				addresses = (await this.#lookup(host)).map(entry => entry.address);
			} catch (error) {
				const code = (error as { code?: unknown } | null)?.code;
				throw new Refusal(code === "ENOTFOUND" || code === "ENODATA" ? "not found" : "could not be read");
			}
			if (addresses.length === 0) throw new Refusal("not found");
		}
		if (!addresses.every(isPublicAddress)) throw new Refusal("address not public");
		return addresses;
	}

	/** One GET to the first of the checked addresses that answers; the name travels as `Host` (and `servername`), not as the target. */
	async #get(url: URL, addresses: readonly string[], signal: AbortSignal): Promise<http.IncomingMessage> {
		const secure = url.protocol === "https:";
		const name = hostOf(url);
		for (const address of addresses) {
			const options: https.RequestOptions = {
				host: address,
				port: url.port === "" ? (secure ? 443 : 80) : Number(url.port),
				method: "GET",
				path: `${url.pathname}${url.search}`,
				headers: {
					Host: url.host,
					Accept: "image/png,image/jpeg,image/gif,image/webp,image/svg+xml;q=0.9,*/*;q=0.1",
					"Accept-Encoding": "identity",
					Connection: "close",
				},
				agent: false,
				signal,
			};
			// SNI carries a name, never an IP literal.
			if (secure && isIP(name) === 0) options.servername = name;
			try {
				const { promise, resolve, reject } = Promise.withResolvers<http.IncomingMessage>();
				const request = (secure ? this.#transport.https : this.#transport.http)(options, resolve);
				request.once("error", reject);
				request.end();
				return await promise;
			} catch {
				if (signal.aborted) throw signal.reason;
			}
		}
		throw new Refusal("could not be read");
	}

	// -- file: URLs and paths ---------------------------------------------------------------------------------------

	/** The path `src` names, judged by its spelling and made absolute against the working directory when it is relative. */
	#localPath(src: string): string {
		let candidate = src;
		if (/^file:/i.test(src)) {
			const url = parseUrl(src);
			if (url.hostname !== "") throw new Refusal("blocked path");
			try {
				candidate = fileURLToPath(url);
			} catch {
				throw new Refusal("blocked path");
			}
		}
		if (UNC_PREFIX_RE.test(candidate) || DEVICE_PREFIX_RE.test(candidate) || candidate.includes("\0")) throw new Refusal("blocked path");
		const drive = DRIVE_LETTER.test(candidate);
		// A colon past the drive is a stream name (`a.png:name`) or another URL scheme; `C:name` is relative to a drive's own directory.
		if (candidate.indexOf(":", drive ? 2 : 0) >= 0 || (drive && !DRIVE_PATH.test(candidate))) throw new Refusal("blocked path");
		let target: string;
		if (drive) target = path.resolve(candidate);
		else if (this.#workingDirectory === "") throw new Refusal("no working directory");
		else target = path.resolve(this.#workingDirectory, candidate);
		if (hasDosDeviceComponent(target)) throw new Refusal("blocked path");
		return target;
	}

	async #readFile(src: string, signal: AbortSignal): Promise<Buffer> {
		const target = this.#localPath(src);
		let resolved: string;
		try {
			resolved = await this.#realpath(target);
		} catch (error) {
			throw readFailure(error);
		}
		await this.#requireFixedDrive(resolved);
		let handle: fs.FileHandle | undefined;
		try {
			const link = await fs.lstat(resolved);
			if (link.isSymbolicLink() || !link.isFile()) throw new Refusal("blocked path");
			handle = await fs.open(resolved, "r");
			const info = await handle.stat();
			if (!info.isFile()) throw new Refusal("blocked path");
			if (info.size > MAX_FORM_IMAGE_BYTES) throw new Refusal("larger than 10 MiB");
			const chunks: Buffer[] = [];
			let total = 0;
			for (;;) {
				if (signal.aborted) throw signal.reason;
				// One byte past the size read from the handle, to see the end; the size is checked again as the bytes come.
				const chunk = Buffer.allocUnsafe(total < info.size ? Math.min(READ_CHUNK_BYTES, info.size - total + 1) : READ_CHUNK_BYTES);
				const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
				if (bytesRead === 0) break;
				total += bytesRead;
				if (total > MAX_FORM_IMAGE_BYTES) throw new Refusal("larger than 10 MiB");
				chunks.push(chunk.subarray(0, bytesRead));
			}
			return Buffer.concat(chunks, total);
		} catch (error) {
			throw error instanceof Refusal ? error : error === signal.reason ? error : readFailure(error);
		} finally {
			await handle?.close().catch(() => undefined);
		}
	}

	/** The resolved path must be a drive-letter path on a fixed drive; a volume that cannot be judged fails closed. */
	async #requireFixedDrive(resolved: string): Promise<void> {
		if (!DRIVE_PATH.test(resolved)) throw new Refusal("blocked path");
		let volume: { readonly driveType: number } | null;
		try {
			volume = await this.#volumeOf(`${resolved.slice(0, 2).toUpperCase()}\\`);
		} catch {
			volume = null;
		}
		if (volume === null || volume.driveType !== DRIVE_FIXED) throw new Refusal("blocked path");
	}
}

/** A new loader for one form (see {@link FormImageLoader}). */
export function createFormImageLoader(options: FormImageLoaderOptions): FormImageLoader {
	return new FormImageLoader(options);
}

function parseUrl(value: string, base?: URL): URL {
	let url: URL;
	try {
		url = new URL(value, base);
	} catch {
		throw new Refusal("could not be read");
	}
	if (base !== undefined && url.protocol !== "http:" && url.protocol !== "https:") throw new Refusal("could not be read");
	return url;
}

/** The URL's host as WHATWG normalised it (`127.1` and `0x7f.1` are `127.0.0.1`), without the brackets of an IPv6 literal. */
function hostOf(url: URL): string {
	return url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
}

/** The body of an answer, refused as soon as `Content-Length` or the bytes read pass the cap. */
function readBody(response: http.IncomingMessage): Promise<Buffer> {
	const declared = Number(response.headers["content-length"]);
	if (Number.isFinite(declared) && declared > MAX_FORM_IMAGE_BYTES) {
		response.destroy();
		return Promise.reject(new Refusal("larger than 10 MiB"));
	}
	const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
	const chunks: Buffer[] = [];
	let total = 0;
	response.on("data", (chunk: Buffer) => {
		total += chunk.length;
		if (total > MAX_FORM_IMAGE_BYTES) {
			chunks.length = 0;
			response.destroy();
			reject(new Refusal("larger than 10 MiB"));
			return;
		}
		chunks.push(chunk);
	});
	response.once("end", () => resolve(Buffer.concat(chunks, total)));
	response.once("error", () => reject(new Refusal("could not be read")));
	response.once("close", () => reject(new Refusal("could not be read")));
	return promise;
}
