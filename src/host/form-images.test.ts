/**
 * The host's picture loader for an `ask` form: the source scan, the SVG text check, the address allow-list, the requests to a
 * checked IP literal, the local-path rules, the limits, the queue and the budget.
 *
 * Runner: `node --test src/host/form-images.test.ts`.
 */
import assert from "node:assert/strict";
import * as fsp from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { setWin32NativeForTest, type Win32Native } from "../wire/win32-native.ts";
import {
	FORM_IMAGE_BUDGET_BYTES,
	FORM_IMAGE_TIMEOUT_MS,
	MAX_FORM_IMAGE_BYTES,
	MAX_FORM_IMAGE_SOURCES,
	MAX_FORM_IMAGE_SOURCE_CHARS,
	createFormImageLoader,
	formImageSources,
	isPublicAddress,
	looksLikeSvgText,
	type FormImageLoaderOptions,
	type FormImageTransport,
} from "./form-images.ts";

const MIB = 1024 * 1024;
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PUBLIC_NAME = "pictures.example.test";
const PUBLIC_ADDRESS = "93.184.216.34";
const FIXED_DRIVE = () => ({ driveType: 3 });

function png(size = 32): Buffer {
	const bytes = Buffer.alloc(size, 7);
	Buffer.from(PNG_HEAD).copy(bytes);
	return bytes;
}
const SVG_TEXT = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>');
const pngUri = (bytes: Buffer): string => `data:image/png;base64,${bytes.toString("base64")}`;

// -- scan ---------------------------------------------------------------------------------------------------------------------

describe("formImageSources", () => {
	it("lists the src of each img start tag, quoted or bare, in order and once", () => {
		const html = `<p>x</p><img src="a.png" alt=1><IMG ALT=x SRC='b.png'/><img src=c.png><img\nsrc = "a.png"><imgx src="no.png"><img alt="no src">`;
		assert.deepEqual(formImageSources(html), ["a.png", "b.png", "c.png"]);
	});

	it("decodes the predefined and numeric character references and trims the value", () => {
		const html = `<img src="  https://h.test/p?a=1&amp;b=2&#38;c=3&#x26;d=4  "><img src="x&quot;y&lt;&gt;&apos;"><img src=&#47;tmp&#x2F;q.png>`;
		assert.deepEqual(formImageSources(html), ["https://h.test/p?a=1&b=2&c=3&d=4", `x"y<>'`, "/tmp/q.png"]);
	});

	it("takes the first src of a tag, and does not mistake data-src or an attribute value for it", () => {
		assert.deepEqual(formImageSources(`<img data-src="no.png" alt="src=no2.png" src="yes.png" src="no3.png">`), ["yes.png"]);
	});

	it("leaves data: sources and empty ones out, so inline icons do not push a web picture out of the list", () => {
		const icons = Array.from({ length: 80 }, (_, index) => `<img src="data:image/png;base64,AAAA${index}">`).join("");
		assert.deepEqual(formImageSources(`${icons}<img src="DATA:image/svg+xml,%3Csvg/%3E"><img src=""><img src="https://h.test/web.png">`), ["https://h.test/web.png"]);
	});

	it("keeps at most 64 distinct sources and refuses a source over 4,096 characters", () => {
		const many = Array.from({ length: 100 }, (_, index) => `<img src="p${index % 90}.png">`).join("");
		const sources = formImageSources(many);
		assert.equal(sources.length, MAX_FORM_IMAGE_SOURCES);
		assert.deepEqual(sources.slice(0, 3), ["p0.png", "p1.png", "p2.png"]);
		const longest = "a".repeat(MAX_FORM_IMAGE_SOURCE_CHARS - 4) + ".png";
		assert.deepEqual(formImageSources(`<img src="${longest}"><img src="${longest}x">`), [longest]);
	});

	it("over-approximates: an img in a comment or a template is listed", () => {
		assert.deepEqual(formImageSources(`<!-- <img src="c.png"> --><template><img src="t.png"></template>`), ["c.png", "t.png"]);
	});

	it("is linear on hostile input", () => {
		const started = performance.now();
		formImageSources("<img ".repeat(200_000));
		formImageSources(`<img src="`.repeat(100_000));
		formImageSources("<img a=b ".repeat(100_000) + "src=x.png>");
		assert.ok(performance.now() - started < 2000);
	});
});

// -- svg text -----------------------------------------------------------------------------------------------------------------

describe("looksLikeSvgText", () => {
	const text = (value: string | Uint8Array): Uint8Array => (typeof value === "string" ? Buffer.from(value) : value);

	it("accepts an svg start tag after a BOM, an XML declaration and comments", () => {
		assert.equal(looksLikeSvgText(text("<svg xmlns='http://www.w3.org/2000/svg'/>")), true);
		assert.equal(looksLikeSvgText(text("<svg>")), true);
		assert.equal(looksLikeSvgText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), text('<?xml version="1.0" encoding="UTF-8"?>\n<!-- made by hand -->\n<!-- <svg> in a comment -->\n<svg\n width="1"/>')])), true);
	});

	it("refuses text that is not an svg, a start tag too far in, a NUL and invalid UTF-8", () => {
		assert.equal(looksLikeSvgText(text("hello world")), false);
		assert.equal(looksLikeSvgText(text("<html><body>not an svg</body></html>")), false);
		assert.equal(looksLikeSvgText(text("<svgx/>")), false);
		assert.equal(looksLikeSvgText(text("<!-- never closed <svg>")), false);
		assert.equal(looksLikeSvgText(text("")), false);
		assert.equal(looksLikeSvgText(text(`${" ".repeat(4096)}<svg/>`)), false);
		assert.equal(looksLikeSvgText(text(`${" ".repeat(4090)}<svg/>`)), true);
		assert.equal(looksLikeSvgText(text("<svg/>\0")), false);
		assert.equal(looksLikeSvgText(Buffer.concat([text("<svg>"), Buffer.from([0xc3, 0x28])])), false);
	});
});

// -- addresses ----------------------------------------------------------------------------------------------------------------

describe("isPublicAddress", () => {
	it("allows global unicast addresses", () => {
		for (const address of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "100.63.255.255", "172.32.0.1", "223.255.255.255", "2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001::1", "3fff:1000::1"]) {
			assert.equal(isPublicAddress(address), true, address);
		}
	});

	it("refuses every special-purpose IPv4 range and everything IPv6 outside the global unicast space", () => {
		for (const address of [
			"0.0.0.0", "0.255.255.255", "10.0.0.1", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.255.255.254", "169.254.169.254", "172.16.0.1", "172.31.255.255",
			"192.0.0.8", "192.0.2.1", "192.168.1.1", "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
			"::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::808:808", "2001::1", "2001:1::1", "2001:db8::1", "2002:808:808::1", "3fff::1", "3fff:fff::1",
			"not an address", "",
		]) {
			assert.equal(isPublicAddress(address), false, address);
		}
	});
});

// -- http(s) ------------------------------------------------------------------------------------------------------------------

interface Hub {
	readonly port: number;
	readonly requests: { readonly url: string; readonly host: string | undefined; readonly headers: http.IncomingHttpHeaders }[];
	close(): Promise<void>;
}

async function serve(handler: (request: http.IncomingMessage, response: http.ServerResponse) => void): Promise<Hub> {
	const requests: Hub["requests"][number][] = [];
	const server = http.createServer((request, response) => {
		requests.push({ url: request.url ?? "", host: request.headers.host, headers: request.headers });
		response.on("error", () => undefined);
		handler(request, response);
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	return {
		port: (server.address() as AddressInfo).port,
		requests,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>(resolve => server.close(() => resolve()));
		},
	};
}

/** A transport that records what the loader asked for and sends every request to the local server instead. */
function viaHub(hub: Hub, seen: http.RequestOptions[] = []): FormImageTransport {
	const forward = (options: http.RequestOptions, callback?: (response: http.IncomingMessage) => void): http.ClientRequest => {
		seen.push(options);
		const { servername: _servername, ...rest } = options as http.RequestOptions & { servername?: string };
		return http.request({ ...rest, host: "127.0.0.1", port: hub.port }, callback);
	};
	return { http: forward as typeof http.request, https: forward as typeof http.request };
}

const namesTo = (addresses: Record<string, readonly string[]>): NonNullable<FormImageLoaderOptions["lookup"]> => async name => {
	const found = addresses[name];
	if (found === undefined) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
	return found.map(address => ({ address, family: address.includes(":") ? 6 : 4 }));
};

const publicNames = namesTo({ [PUBLIC_NAME]: [PUBLIC_ADDRESS] });

function httpLoader(hub: Hub, sources: string[], extra: Partial<FormImageLoaderOptions> = {}, seen: http.RequestOptions[] = []) {
	return createFormImageLoader({ sources, workingDirectory: null, lookup: publicNames, transport: viaHub(hub, seen), ...extra });
}

const until = async (condition: () => boolean): Promise<void> => {
	for (let waited = 0; !condition(); waited += 5) {
		if (waited > 5000) assert.fail("condition not reached");
		await new Promise(resolve => setTimeout(resolve, 5));
	}
};
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 60));

describe("form images over http(s)", () => {
	it("requests the checked IP literal with the original Host header, one GET without credentials", async () => {
		const hub = await serve((_request, response) => { response.writeHead(200, { "content-type": "text/plain" }); response.end(png()); });
		try {
			const seen: http.RequestOptions[] = [];
			const src = `http://${PUBLIC_NAME}:8080/dir/p.png?x=1`;
			const result = await httpLoader(hub, [src], {}, seen).read(src);
			assert.deepEqual(result, { ok: true, dataUri: pngUri(png()) }, "the type comes from the bytes, not the content type");
			assert.equal(seen.length, 1);
			assert.equal(seen[0]!.host, PUBLIC_ADDRESS);
			assert.equal(seen[0]!.port, 8080);
			assert.equal(seen[0]!.method, "GET");
			assert.equal(seen[0]!.path, "/dir/p.png?x=1");
			assert.equal(hub.requests[0]!.host, `${PUBLIC_NAME}:8080`);
			assert.equal(hub.requests[0]!.headers.cookie, undefined);
			assert.equal(hub.requests[0]!.headers.authorization, undefined);
		} finally { await hub.close(); }
	});

	it("sets servername to the name for https, the default port, and does not name an IP literal", async () => {
		const hub = await serve((_request, response) => response.end(png()));
		try {
			const seen: http.RequestOptions[] = [];
			const byName = `https://${PUBLIC_NAME}/p.png`;
			const byLiteral = `https://[2606:4700:4700::1111]/p.png`;
			const loader = httpLoader(hub, [byName, byLiteral], {}, seen);
			assert.equal((await loader.read(byName)).ok, true);
			assert.equal((await loader.read(byLiteral)).ok, true);
			assert.equal(seen[0]!.host, PUBLIC_ADDRESS);
			assert.equal(seen[0]!.port, 443);
			assert.equal((seen[0] as { servername?: string }).servername, PUBLIC_NAME);
			assert.equal(seen[1]!.host, "2606:4700:4700::1111");
			assert.equal((seen[1] as { servername?: string }).servername, undefined);
			assert.equal(hub.requests[1]!.host, "[2606:4700:4700::1111]");
		} finally { await hub.close(); }
	});

	it("refuses loopback when nothing is injected, a name that resolves to it and a literal address", async () => {
		const hub = await serve((_request, response) => response.end(png()));
		try {
			const sources = [`http://localhost:${hub.port}/a.png`, `http://127.0.0.1:${hub.port}/a.png`, `http://[::1]:${hub.port}/a.png`];
			const real = createFormImageLoader({ sources, workingDirectory: null });
			for (const src of sources) assert.deepEqual(await real.read(src), { ok: false, reason: "address not public" }, src);
			assert.equal(hub.requests.length, 0);
		} finally { await hub.close(); }
	});

	it("judges the URL as WHATWG parses it: 127.1, 0x7f.1 and 2130706433 are loopback", async () => {
		const hub = await serve((_request, response) => response.end(png()));
		try {
			let lookups = 0;
			const lookup = async () => { lookups++; return [{ address: PUBLIC_ADDRESS, family: 4 }]; };
			const sources = ["http://127.1/a.png", "http://0x7f.1/a.png", "http://2130706433/a.png", "http://0177.0.0.1/a.png", "http://10.1.2.3/a.png", "http://169.254.169.254/latest", "http://[::ffff:127.0.0.1]/a.png", "http://[fe80::1]/a.png", "http://0/a.png", "http://3232235777/a.png"];
			const loader = httpLoader(hub, sources, { lookup });
			for (const src of sources) assert.deepEqual(await loader.read(src), { ok: false, reason: "address not public" }, src);
			assert.equal(lookups, 0, "a literal is judged without a lookup");
			assert.equal(hub.requests.length, 0);
		} finally { await hub.close(); }
	});

	it("refuses a name that resolves to a public and a private address, before any request", async () => {
		const hub = await serve((_request, response) => response.end(png()));
		try {
			const src = "http://mixed.example.test/a.png";
			const loader = httpLoader(hub, [src], { lookup: namesTo({ "mixed.example.test": [PUBLIC_ADDRESS, "192.168.0.9"] }) });
			assert.deepEqual(await loader.read(src), { ok: false, reason: "address not public" });
			assert.equal(hub.requests.length, 0);
		} finally { await hub.close(); }
	});

	it("answers a name that does not resolve as not found, and a lookup failure as could not be read", async () => {
		const hub = await serve((_request, response) => response.end(png()));
		try {
			const gone = "http://gone.example.test/a.png";
			const broken = "http://broken.example.test/a.png";
			const lookup = async (name: string) => { throw Object.assign(new Error("C:\\secret\\path"), { code: name === "gone.example.test" ? "ENOTFOUND" : "ESERVFAIL" }); };
			const loader = httpLoader(hub, [gone, broken], { lookup });
			assert.deepEqual(await loader.read(gone), { ok: false, reason: "not found" });
			assert.deepEqual(await loader.read(broken), { ok: false, reason: "could not be read" });
		} finally { await hub.close(); }
	});

	it("follows a redirect and judges every hop again", async () => {
		const hub = await serve((request, response) => {
			if (request.url === "/start") { response.writeHead(302, { location: "/relative.png" }); response.end(); return; }
			if (request.url === "/relative.png") { response.writeHead(301, { location: `http://other.example.test/final.png` }); response.end(); return; }
			response.end(png());
		});
		try {
			const seen: http.RequestOptions[] = [];
			const src = `http://${PUBLIC_NAME}/start`;
			const loader = httpLoader(hub, [src], { lookup: namesTo({ [PUBLIC_NAME]: [PUBLIC_ADDRESS], "other.example.test": ["8.8.4.4"] }) }, seen);
			assert.equal((await loader.read(src)).ok, true);
			assert.deepEqual(seen.map(options => options.host), [PUBLIC_ADDRESS, PUBLIC_ADDRESS, "8.8.4.4"]);
			assert.deepEqual(hub.requests.map(request => request.host), [PUBLIC_NAME, PUBLIC_NAME, "other.example.test"]);
		} finally { await hub.close(); }
	});

	it("refuses a redirect to a private address or literal, to loopback by name, and to a scheme that is not http(s)", async () => {
		for (const location of ["http://10.0.0.5/secret.png", "http://127.1:80/a.png", "http://[::1]/a.png", "http://internal.example.test/a.png", "file:///C:/Windows/win.ini", "ftp://h.test/a.png", "data:image/png;base64,AAAA"]) {
			const hub = await serve((_request, response) => { response.writeHead(302, { location }); response.end(); });
			try {
				const seen: http.RequestOptions[] = [];
				const src = `http://${PUBLIC_NAME}/start`;
				const loader = httpLoader(hub, [src], { lookup: namesTo({ [PUBLIC_NAME]: [PUBLIC_ADDRESS], "internal.example.test": ["127.0.0.1"] }) }, seen);
				const result = await loader.read(src);
				assert.equal(result.ok, false, location);
				if (!result.ok) assert.equal(result.reason, /^(?:ftp|file|data):/.test(location) ? "could not be read" : "address not public", location);
				assert.equal(seen.length, 1, `${location}: only the first hop was requested`);
			} finally { await hub.close(); }
		}
	});

	it("follows five redirects and refuses the sixth", async () => {
		const hub = await serve((request, response) => {
			const hop = Number(/\/hop\/(\d+)/.exec(request.url ?? "")?.[1]);
			if (hop < 5 || request.url?.startsWith("/endless/")) { response.writeHead(302, { location: `${request.url?.replace(/\d+$/, "")}${hop + 1}` }); response.end(); return; }
			response.end(png());
		});
		try {
			const five = `http://${PUBLIC_NAME}/hop/0`;
			const six = `http://${PUBLIC_NAME}/endless/0`;
			const loader = httpLoader(hub, [five, six]);
			assert.equal((await loader.read(five)).ok, true);
			const before = hub.requests.length;
			assert.deepEqual(await loader.read(six), { ok: false, reason: "could not be read" });
			assert.equal(hub.requests.length - before, 6, "the first request and five hops");
		} finally { await hub.close(); }
	});

	it("names an HTTP status, and a redirect without a location", async () => {
		const hub = await serve((request, response) => {
			if (request.url === "/bare") { response.writeHead(302); response.end(); return; }
			response.writeHead(request.url === "/gone" ? 404 : 503); response.end("body");
		});
		try {
			const sources = [`http://${PUBLIC_NAME}/gone`, `http://${PUBLIC_NAME}/down`, `http://${PUBLIC_NAME}/bare`];
			const loader = httpLoader(hub, sources);
			assert.deepEqual(await loader.read(sources[0]!), { ok: false, reason: "HTTP 404" });
			assert.deepEqual(await loader.read(sources[1]!), { ok: false, reason: "HTTP 503" });
			assert.deepEqual(await loader.read(sources[2]!), { ok: false, reason: "HTTP 302" });
		} finally { await hub.close(); }
	});

	it("times out at 10 s on the injected clock, whether the headers or the body stall", async () => {
		const hub = await serve((request, response) => {
			if (request.url === "/body") { response.writeHead(200, { "content-length": "1000" }); response.write(png()); }
		});
		try {
			for (const route of ["/headers", "/body"]) {
				let fire: (() => void) | undefined;
				const delays: number[] = [];
				const schedule = (callback: () => void, milliseconds: number) => { fire = callback; delays.push(milliseconds); return () => { fire = undefined; }; };
				const src = `http://${PUBLIC_NAME}${route}`;
				const before = hub.requests.length;
				const pending = httpLoader(hub, [src], { schedule }).read(src);
				await until(() => hub.requests.length > before);
				await settle();
				assert.deepEqual(delays, [FORM_IMAGE_TIMEOUT_MS]);
				assert.equal(FORM_IMAGE_TIMEOUT_MS, 10_000);
				fire!();
				assert.deepEqual(await pending, { ok: false, reason: "timed out after 10 s" }, route);
			}
		} finally { await hub.close(); }
	});

	it("times out while the name is still being resolved", async () => {
		const hub = await serve((_request, response) => response.end(png()));
		try {
			let fire: (() => void) | undefined;
			const schedule = (callback: () => void) => { fire = callback; return () => undefined; };
			const lookup = () => new Promise<never>(() => undefined);
			const src = `http://${PUBLIC_NAME}/a.png`;
			const pending = httpLoader(hub, [src], { schedule, lookup }).read(src);
			await settle();
			fire!();
			assert.deepEqual(await pending, { ok: false, reason: "timed out after 10 s" });
		} finally { await hub.close(); }
	});

	it("refuses more than 10 MiB as soon as Content-Length says so", async () => {
		const hub = await serve((_request, response) => { response.writeHead(200, { "content-length": String(10 * MIB + 1) }); response.write(png()); });
		try {
			const src = `http://${PUBLIC_NAME}/big.png`;
			assert.deepEqual(await httpLoader(hub, [src]).read(src), { ok: false, reason: "larger than 10 MiB" });
		} finally { await hub.close(); }
	});

	it("refuses more than 10 MiB as the bytes stream in, and accepts exactly 10 MiB", async () => {
		const hub = await serve((request, response) => {
			const total = request.url === "/exact" ? MAX_FORM_IMAGE_BYTES : MAX_FORM_IMAGE_BYTES + 1;
			response.writeHead(200);
			const first = Buffer.alloc(MIB, 1);
			Buffer.from(PNG_HEAD).copy(first);
			let sent = 0;
			const next = (): void => {
				while (sent < total && !response.destroyed) {
					const chunk = sent === 0 ? first : Buffer.alloc(Math.min(MIB, total - sent), 1);
					sent += chunk.length;
					if (sent >= total) { response.end(chunk.subarray(0, chunk.length - Math.max(0, sent - total))); return; }
					if (!response.write(chunk)) { response.once("drain", next); return; }
				}
			};
			next();
		});
		try {
			const over = `http://${PUBLIC_NAME}/over`;
			const exact = `http://${PUBLIC_NAME}/exact`;
			const loader = httpLoader(hub, [over, exact]);
			assert.deepEqual(await loader.read(over), { ok: false, reason: "larger than 10 MiB" });
			const result = await loader.read(exact);
			assert.equal(result.ok, true);
		} finally { await hub.close(); }
	});

	it("refuses a body that is not an image, whatever the content type says", async () => {
		const hub = await serve((request, response) => {
			response.writeHead(200, { "content-type": "image/png" });
			response.end(request.url === "/html" ? "<html><body>hello</body></html>" : SVG_TEXT);
		});
		try {
			const html = `http://${PUBLIC_NAME}/html`;
			const svg = `http://${PUBLIC_NAME}/svg`;
			const loader = httpLoader(hub, [html, svg]);
			assert.deepEqual(await loader.read(html), { ok: false, reason: "not a PNG, JPEG, GIF, WebP or SVG image" });
			assert.deepEqual(await loader.read(svg), { ok: true, dataUri: `data:image/svg+xml;base64,${SVG_TEXT.toString("base64")}` });
		} finally { await hub.close(); }
	});

	it("serves a source that is not one of the form's as not an image of this form, without a lookup or request", async () => {
		const hub = await serve((_request, response) => response.end(png()));
		try {
			const loader = httpLoader(hub, [`http://${PUBLIC_NAME}/listed.png`]);
			assert.deepEqual(await loader.read(`http://${PUBLIC_NAME}/other.png`), { ok: false, reason: "not an image of this form" });
			assert.deepEqual(await loader.read("C:\\Windows\\win.ini"), { ok: false, reason: "not an image of this form" });
			assert.equal(hub.requests.length, 0);
		} finally { await hub.close(); }
	});
});

// -- queue, budget, dispose ---------------------------------------------------------------------------------------------------

describe("the form's queue", () => {
	it("runs four reads at once, queues a fifth first in first out and never refuses it", async () => {
		const held = new Map<string, http.ServerResponse>();
		const hub = await serve((request, response) => { held.set(request.url ?? "", response); });
		try {
			const sources = Array.from({ length: 6 }, (_, index) => `http://${PUBLIC_NAME}/${index + 1}`);
			const loader = httpLoader(hub, sources);
			let settled = 0;
			const reads = sources.map(src => loader.read(src).then(result => { settled++; return result; }));
			await until(() => hub.requests.length === 4);
			await settle();
			assert.deepEqual(hub.requests.map(request => request.url).sort(), ["/1", "/2", "/3", "/4"]);
			assert.equal(settled, 0, "the fifth and sixth wait, they are not refused");
			held.get("/2")!.end(png());
			await until(() => hub.requests.length === 5);
			assert.equal(hub.requests[4]!.url, "/5");
			await settle();
			assert.equal(hub.requests.length, 5);
			held.get("/1")!.end(png());
			await until(() => hub.requests.length === 6);
			assert.equal(hub.requests[5]!.url, "/6");
			for (const url of ["/3", "/4", "/5", "/6"]) { await until(() => held.has(url)); held.get(url)!.end(png()); }
			const results = await Promise.all(reads);
			assert.ok(results.every(result => result.ok), "all six are served");
		} finally { await hub.close(); }
	});

	it("shares one read between askers of the same source and serves a repeat from the stored result", async () => {
		const hub = await serve((_request, response) => response.end(png()));
		try {
			const src = `http://${PUBLIC_NAME}/once.png`;
			const loader = httpLoader(hub, [src]);
			const [first, second] = await Promise.all([loader.read(src), loader.read(src)]);
			const third = await loader.read(src);
			assert.deepEqual(first, second);
			assert.deepEqual(first, third);
			assert.equal(hub.requests.length, 1);
		} finally { await hub.close(); }
	});

	it("dispose frees the results, aborts the reads in flight and answers later reads as not of this form", async () => {
		const hub = await serve((request, response) => { if (request.url !== "/quick") return; response.end(png()); });
		try {
			const quick = `http://${PUBLIC_NAME}/quick`;
			const slow = `http://${PUBLIC_NAME}/slow`;
			const loader = httpLoader(hub, [quick, slow]);
			assert.equal((await loader.read(quick)).ok, true);
			const pending = loader.read(slow);
			await until(() => hub.requests.some(request => request.url === "/slow"));
			loader.dispose();
			assert.deepEqual(await pending, { ok: false, reason: "not an image of this form" });
			assert.deepEqual(await loader.read(quick), { ok: false, reason: "not an image of this form" });
			loader.dispose();
		} finally { await hub.close(); }
	});
});

// -- local files --------------------------------------------------------------------------------------------------------------

describe("form images from files", () => {
	let folder = "";
	let outside = "";
	const file = (...parts: string[]): string => join(folder, ...parts);
	const loaderFor = (sources: string[], extra: Partial<FormImageLoaderOptions> = {}) => createFormImageLoader({ sources, workingDirectory: folder, volumeOf: FIXED_DRIVE, ...extra });
	const blocked = { ok: false, reason: "blocked path" } as const;

	before(async () => {
		folder = await fsp.mkdtemp(join(tmpdir(), "omp-desk-form-images-"));
		outside = await fsp.mkdtemp(join(tmpdir(), "omp-desk-form-images-out-"));
		await fsp.mkdir(file("pics", "nested"), { recursive: true });
		await fsp.writeFile(file("pics", "small.png"), png());
		await fsp.writeFile(file("pics", "with space #1.png"), png(40));
		await fsp.writeFile(file("pics", "nested", "figure.svg"), SVG_TEXT);
		await fsp.writeFile(file("pics", "notes.txt"), "hello");
		await fsp.writeFile(file("jpeg.bin"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
		await fsp.writeFile(file("gif.bin"), Buffer.from("GIF89a\x01\x00\x01\x00", "latin1"));
		await fsp.writeFile(file("webp.bin"), Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPVP8 ")]));
		await fsp.writeFile(file("exact.png"), Buffer.concat([Buffer.from(PNG_HEAD), Buffer.alloc(MAX_FORM_IMAGE_BYTES - PNG_HEAD.length, 1)]));
		await fsp.writeFile(file("over.png"), Buffer.concat([Buffer.from(PNG_HEAD), Buffer.alloc(MAX_FORM_IMAGE_BYTES - PNG_HEAD.length + 1, 1)]));
		await fsp.writeFile(join(outside, "secret.png"), png(50));
	});
	after(async () => {
		setWin32NativeForTest(undefined);
		await fsp.rm(folder, { recursive: true, force: true });
		await fsp.rm(outside, { recursive: true, force: true });
	});

	it("reads a path relative to the working directory, a file: URL and an absolute path", async () => {
		const relative = "pics/small.png";
		const spaced = "pics\\with space #1.png";
		const url = pathToFileURL(file("pics", "small.png")).href;
		const absolute = file("pics", "with space #1.png");
		const loader = loaderFor([relative, spaced, url, absolute]);
		assert.deepEqual(await loader.read(relative), { ok: true, dataUri: pngUri(png()) });
		assert.deepEqual(await loader.read(spaced), { ok: true, dataUri: pngUri(png(40)) });
		assert.deepEqual(await loader.read(url), { ok: true, dataUri: pngUri(png()) });
		assert.deepEqual(await loader.read(absolute), { ok: true, dataUri: pngUri(png(40)) });
	});

	it("decides the type by the bytes alone: PNG, JPEG, GIF, WebP and SVG text pass, other text is refused", async () => {
		const sources = ["jpeg.bin", "gif.bin", "webp.bin", "pics/nested/figure.svg", "pics/notes.txt"];
		const loader = loaderFor(sources);
		const types = await Promise.all(sources.map(async src => { const result = await loader.read(src); return result.ok ? /^data:([^;]+);base64,/.exec(result.dataUri)![1] : result.reason; }));
		assert.deepEqual(types, ["image/jpeg", "image/gif", "image/webp", "image/svg+xml", "not a PNG, JPEG, GIF, WebP or SVG image"]);
	});

	it("refuses a file over 10 MiB, and reads exactly 10 MiB", async () => {
		const loader = loaderFor(["over.png", "exact.png"]);
		assert.deepEqual(await loader.read("over.png"), { ok: false, reason: "larger than 10 MiB" });
		const exact = await loader.read("exact.png");
		assert.equal(exact.ok && exact.dataUri.length, `data:image/png;base64,`.length + Math.ceil(MAX_FORM_IMAGE_BYTES / 3) * 4);
	});

	it("answers a missing file as not found, a directory as blocked, and a relative path with no working directory", async () => {
		const loader = loaderFor(["pics/missing.png", "pics", "nothing/at/all.png"]);
		assert.deepEqual(await loader.read("pics/missing.png"), { ok: false, reason: "not found" });
		assert.deepEqual(await loader.read("nothing/at/all.png"), { ok: false, reason: "not found" });
		assert.deepEqual(await loader.read("pics"), blocked);
		const none = createFormImageLoader({ sources: ["pics/small.png", file("pics", "small.png")], workingDirectory: undefined, volumeOf: FIXED_DRIVE });
		assert.deepEqual(await none.read("pics/small.png"), { ok: false, reason: "no working directory" });
		assert.equal((await none.read(file("pics", "small.png"))).ok, true, "an absolute path needs no working directory");
	});

	it("refuses UNC, extended and device spellings, a file: URL with a host, a stream name and a drive-relative path", async () => {
		const sources = [
			"\\\\host\\share\\a.png", "//host/share/a.png", "\\\\?\\C:\\a.png", "\\\\.\\C:\\a.png", "//?/C:/a.png", "\\\\?\\UNC\\host\\share\\a.png",
			"file://host/share/a.png", "file:////host/share/a.png", "pics/small.png:stream", "C:a.png", "ftp://host/a.png", "javascript:alert(1)", "pics/\0.png",
		];
		const loader = loaderFor(sources, { volumeOf: () => { throw new Error("no volume query for a spelling that is refused"); } });
		for (const src of sources) assert.deepEqual(await loader.read(src), blocked, JSON.stringify(src));
	});

	it("refuses a reserved DOS device name in any component, with or without an extension", async () => {
		const names = ["CON", "con.png", "PRN", "aux.txt.png", "NUL", "nul.", "CONIN$", "conout$.png", "CLOCK$", "COM1", "com9.png", "LPT1", "lpt9.svg", "COM\u00b9", "COM\u00b2.png", "LPT\u00b3", "LPT\u00b9.png", "CON .png"];
		const sources = [...names.map(name => `pics/${name}`), ...names.map(name => `${name}/small.png`), `pics/${names[1]}/deeper/a.png`, file("pics", "COM3.png"), pathToFileURL(file("pics", "NUL.png")).href];
		const loader = loaderFor(sources, { realpath: async () => { throw new Error("the spelling is judged before realpath"); } });
		for (const src of sources) assert.deepEqual(await loader.read(src), blocked, src);
		const fine = loaderFor(["pics/console.png", "pics/COM0.png", "pics/COM10.png", "pics/CONX", "pics/small.png"]);
		assert.deepEqual(await fine.read("pics/console.png"), { ok: false, reason: "not found" });
		assert.deepEqual(await fine.read("pics/COM0.png"), { ok: false, reason: "not found" });
		assert.deepEqual(await fine.read("pics/COM10.png"), { ok: false, reason: "not found" });
		assert.deepEqual(await fine.read("pics/CONX"), { ok: false, reason: "not found" });
		assert.equal((await fine.read("pics/small.png")).ok, true);
	});

	it("judges the resolved path: it must be a drive-letter path on a fixed drive, and fails closed when it cannot be judged", async () => {
		const asked: string[] = [];
		const resolvedTo = (target: string) => async () => target;
		const cases: { readonly name: string; readonly options: Partial<FormImageLoaderOptions>; readonly ok: boolean }[] = [
			{ name: "a symlink to a UNC path", options: { realpath: resolvedTo("\\\\host\\share\\a.png") }, ok: false },
			{ name: "a device path", options: { realpath: resolvedTo("\\\\?\\GLOBALROOT\\Device\\x") }, ok: false },
			{ name: "a removable drive", options: { realpath: resolvedTo("E:\\a.png"), volumeOf: root => { asked.push(root); return { driveType: 2 }; } }, ok: false },
			{ name: "a mapped network drive", options: { realpath: resolvedTo("Z:\\a.png"), volumeOf: root => { asked.push(root); return { driveType: 4 }; } }, ok: false },
			{ name: "a volume that cannot be judged", options: { realpath: resolvedTo("E:\\a.png"), volumeOf: () => null }, ok: false },
			{ name: "a volume query that throws", options: { realpath: resolvedTo("E:\\a.png"), volumeOf: () => { throw new Error("native failure"); } }, ok: false },
			{ name: "a volume query that rejects", options: { realpath: resolvedTo("E:\\a.png"), volumeOf: async () => { throw new Error("native failure"); } }, ok: false },
		];
		for (const { name, options, ok } of cases) {
			const result = await loaderFor(["pics/small.png"], options).read("pics/small.png");
			assert.equal(result.ok, ok, name);
			if (!result.ok) assert.equal(result.reason, "blocked path", name);
		}
		assert.deepEqual(asked, ["E:\\", "Z:\\"], "the query is made on the drive root of the resolved path");
	});

	it("uses the native module's volumeOf by default and fails closed without the module", async () => {
		try {
			setWin32NativeForTest(null);
			assert.deepEqual(await createFormImageLoader({ sources: ["pics/small.png"], workingDirectory: folder }).read("pics/small.png"), blocked);
			const roots: string[] = [];
			setWin32NativeForTest({ volumeOf: (root: string) => { roots.push(root); return { driveType: 3, fileSystem: "ReFS" }; } } as unknown as Win32Native);
			assert.equal((await createFormImageLoader({ sources: ["pics/small.png"], workingDirectory: folder }).read("pics/small.png")).ok, true, "the file system type does not matter");
			assert.match(roots[0]!, /^[A-Z]:\\$/);
		} finally {
			setWin32NativeForTest(undefined);
		}
	});

	it("follows a junction through realpath and judges the volume of where it leads", async t => {
		const junction = file("linked");
		try {
			await fsp.symlink(outside, junction, "junction");
		} catch {
			t.skip("a junction could not be made here");
			return;
		}
		const roots: string[] = [];
		const refused = loaderFor(["linked/secret.png"], { volumeOf: root => { roots.push(root); return { driveType: 4 }; } });
		assert.deepEqual(await refused.read("linked/secret.png"), blocked);
		assert.equal(roots.length, 1);
		assert.deepEqual(await loaderFor(["linked/secret.png"]).read("linked/secret.png"), { ok: true, dataUri: pngUri(png(50)) }, "a fixed drive is allowed wherever the link leads");
	});

	it("refuses a link or a non-regular file that realpath leaves in place", async () => {
		const loader = loaderFor(["pics/small.png"], { realpath: async () => file("pics") });
		assert.deepEqual(await loader.read("pics/small.png"), blocked);
	});
});

// -- budget -------------------------------------------------------------------------------------------------------------------

describe("the form's image budget", () => {
	let folder = "";
	const big = (size: number): Buffer => Buffer.concat([Buffer.from(PNG_HEAD), Buffer.alloc(size - PNG_HEAD.length, 2)]);

	before(async () => {
		folder = await fsp.mkdtemp(join(tmpdir(), "omp-desk-form-budget-"));
		for (let index = 0; index < 7; index++) await fsp.writeFile(join(folder, `ten-${index}.png`), big(10 * MIB));
		await fsp.writeFile(join(folder, "four.png"), big(4 * MIB));
		await fsp.writeFile(join(folder, "one.png"), big(MIB));
		await fsp.writeFile(join(folder, "text.png"), "plain text, not an image");
	});
	after(async () => { await fsp.rm(folder, { recursive: true, force: true }); });

	it("charges each distinct source once, serves a repeat from the stored result and does not charge a failure", async () => {
		assert.equal(FORM_IMAGE_BUDGET_BYTES, 64 * MIB);
		const tens = Array.from({ length: 7 }, (_, index) => `ten-${index}.png`);
		const loader = createFormImageLoader({ sources: [...tens, "four.png", "one.png", "text.png", "missing.png"], workingDirectory: folder, volumeOf: FIXED_DRIVE });
		assert.equal((await loader.read("text.png")).ok, false);
		assert.equal((await loader.read("missing.png")).ok, false);
		for (const src of tens.slice(0, 6)) assert.equal((await loader.read(src)).ok, true, src);
		const again = await loader.read(tens[0]!);
		assert.equal(again.ok, true, "a source already served is served again, without a second charge");
		assert.equal((await loader.read(tens[0]!)).ok, true);
		assert.deepEqual(await loader.read(tens[6]!), { ok: false, reason: "form image budget used up" }, "60 MiB used, 10 MiB more does not fit");
		assert.equal((await loader.read("four.png")).ok, true, "60 + 4 MiB is exactly the budget: nothing was charged for the repeats or the failures");
		assert.deepEqual(await loader.read("one.png"), { ok: false, reason: "form image budget used up" });
		assert.equal((await loader.read("ten-3.png")).ok, true, "stored results are still served when the budget is used up");
	});

	it("keeps a form's budget apart from another form's", async () => {
		const options = { sources: ["ten-0.png"], workingDirectory: folder, volumeOf: FIXED_DRIVE };
		const one = createFormImageLoader(options);
		const two = createFormImageLoader(options);
		assert.equal((await one.read("ten-0.png")).ok, true);
		assert.equal((await two.read("ten-0.png")).ok, true);
	});
});
