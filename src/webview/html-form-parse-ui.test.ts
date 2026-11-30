/**
 * The HTML `ask` form parser (`lib/html-form/parse.ts`) in an owned headless Chromium, where `DOMParser` is the browser's own:
 * every form of the parity corpus (`src/omp/html-form-corpus.ts`) against the recording of the installed OMP's own parser
 * (`src/omp/fixtures/omp-html-form.json`), each rule of the parser asserted on its own, and a scan of the form modules for
 * the assignments that would insert the model's markup.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import { build } from "esbuild";
import { buildCorpus, DIVERGENCES, probeValues, type Json } from "../omp/html-form-corpus.ts";
import type { ChoiceField, FormBlock, FormField, FormSection, HtmlForm, TextField } from "./lib/html-form/data.ts";

const browserPath = [process.env.OMP_TEST_CHROMIUM,
	"C:/Program Files/Google/Chrome/Application/chrome.exe",
	"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
	"/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((candidate): candidate is string => candidate !== undefined && existsSync(candidate));

class Cdp {
	#next = 0;
	#pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void }>();
	readonly socket: WebSocket;
	constructor(socket: WebSocket) {
		this.socket = socket;
		socket.addEventListener("message", event => {
			const frame = JSON.parse(String(event.data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
			if (frame.id === undefined) return;
			const pending = this.#pending.get(frame.id);
			if (!pending) return;
			this.#pending.delete(frame.id);
			if (frame.error) pending.reject(new Error(frame.error.message)); else pending.resolve(frame.result ?? {});
		});
		socket.addEventListener("close", () => {
			for (const pending of this.#pending.values()) pending.reject(new Error("owned browser connection closed"));
			this.#pending.clear();
		});
	}
	static async connect(url: string): Promise<Cdp> {
		const socket = new WebSocket(url);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error("headless browser connection failed")), { once: true });
		await promise;
		return new Cdp(socket);
	}
	call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
		const id = ++this.#next;
		const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
		this.#pending.set(id, { resolve, reject });
		this.socket.send(JSON.stringify({ id, method, params }));
		return promise;
	}
	async evaluate<T>(expression: string): Promise<T> {
		const result = await this.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
		if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
		const remote = result.result;
		assert.ok(remote !== null && typeof remote === "object");
		return ("value" in remote ? remote.value : undefined) as T;
	}
}

/** The page script: the parser and the rules of `data.ts` over the corpus, written to a global the test reads back as JSON. */
const entry = `
import { parseHtmlForm, readHtmlForm } from "./lib/html-form/parse.ts";
import { defaultFormData, fieldError } from "./lib/html-form/data.ts";
import { buildCorpus, probeValues } from "../omp/html-form-corpus.ts";
window.formKit = {
	corpus() {
		return JSON.stringify(buildCorpus().map(({ name, html }) => {
			try {
				const form = parseHtmlForm(html);
				return { name, form, defaults: defaultFormData(form), errors: form.fields.map(field => probeValues(field).map(value => fieldError(field, value) ?? null)) };
			} catch (error) { return { name, error: String(error) }; }
		}));
	},
	parse(html) { return JSON.stringify(parseHtmlForm(html)); },
	read(html) { const outcome = readHtmlForm(html); return JSON.stringify(outcome.ok ? { ok: true, fields: outcome.form.fields.length } : outcome); },
};
`;

interface Recorded { name: string; form?: HtmlForm; defaults?: Json; errors?: Json; error?: string }

const recording = JSON.parse(readFileSync(new URL("../omp/fixtures/omp-html-form.json", import.meta.url), "utf8")) as { version: string; forms: Recorded[] };

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** OMP's recorded answer for a corpus form as the page produces it: a deep copy, without the `html` the recording carries for reading. */
function recordedModel(name: string): Omit<Recorded, "name"> & { name: string } {
	const { html: _html, ...rest } = clone(recording.forms.find(form => form.name === name)!) as Recorded & { html: string };
	return rest;
}

// Skipped when no Chromium-based browser is found; set OMP_TEST_CHROMIUM to point at one.
test("html form parser: parity with the recorded OMP parser and every rule, in the browser's DOMParser", { skip: browserPath === undefined, timeout: 160_000 }, async t => {
	const bundled = await build({ stdin: { contents: entry, loader: "ts", resolveDir: join(process.cwd(), "src/webview") },
		bundle: true, write: false, format: "iife", platform: "browser" });
	const script = bundled.outputFiles[0]!.text;
	const profile = await mkdtemp(join(tmpdir(), "omp-html-form-parse-ui-"));
	const child = spawn(browserPath!, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
		"--disable-extensions", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
	let browser: Cdp | undefined;
	let page: Cdp | undefined;
	try {
		const readiness = Promise.withResolvers<string>();
		let stderr = "";
		const timer = setTimeout(() => readiness.reject(new Error("owned headless browser did not publish a DevTools endpoint")), 60_000);
		child.once("error", error => { clearTimeout(timer); readiness.reject(error); });
		child.stderr!.on("data", data => {
			stderr += String(data);
			const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
			if (match) { clearTimeout(timer); readiness.resolve(match[1]!); }
		});
		const endpoint = await readiness.promise;
		browser = await Cdp.connect(endpoint);
		const target = await browser.call("Target.createTarget", { url: "about:blank" });
		const targets = await (await fetch(`http://${new URL(endpoint).host}/json/list`)).json() as { id: string; webSocketDebuggerUrl: string }[];
		page = await Cdp.connect(targets.find(row => row.id === target.targetId)!.webSocketDebuggerUrl);
		const ui = page;
		await ui.call("Runtime.enable");
		await ui.evaluate(script);

		const parse = async (html: string): Promise<HtmlForm> => JSON.parse(await ui.evaluate<string>(`window.formKit.parse(${JSON.stringify(html)})`)) as HtmlForm;
		const sections = async (html: string): Promise<FormSection[]> => (await parse(html)).sections;
		const fieldsOf = async (html: string): Promise<FormField[]> => (await parse(html)).fields;
		const choice = (field: FormField | undefined): ChoiceField => { assert.ok(field?.kind === "choice", "a choice field"); return field; };
		const text = (field: FormField | undefined): TextField => { assert.ok(field?.kind === "text", "a text field"); return field; };
		const blocksOf = (section: FormSection | undefined, kind: FormBlock["kind"]): FormBlock[] => (section?.blocks ?? []).filter(block => block.kind === kind);
		const plain = (spans: { text: string }[]): string => spans.map(span => span.text).join("");

		const live = JSON.parse(await ui.evaluate<string>("window.formKit.corpus()")) as Recorded[];
		const corpus = buildCorpus();

		await t.test("the corpus and the recording hold the same forms in the same order", () => {
			assert.deepEqual(recording.forms.map(form => form.name), corpus.map(form => form.name));
			assert.deepEqual(live.map(form => form.name), corpus.map(form => form.name));
			for (const entry of recording.forms) assert.equal(entry.error, undefined, `OMP parsed ${entry.name}`);
		});

		await t.test("every divergence names a corpus form once, with a reason, and is still needed", () => {
			const seen = new Set<string>();
			for (const divergence of DIVERGENCES) {
				assert.ok(corpus.some(form => form.name === divergence.form), `no corpus form ${divergence.form}`);
				assert.ok(!seen.has(divergence.form), `${divergence.form} listed twice`);
				seen.add(divergence.form);
				assert.ok(divergence.reason.trim().length > 20, `${divergence.form} needs a reason`);
				const omp = recordedModel(divergence.form);
				const browserModel = live.find(form => form.name === divergence.form)!;
				assert.notDeepEqual(clone(browserModel), omp, `${divergence.form} no longer differs from OMP: remove the divergence`);
			}
		});

		for (const form of corpus) {
			await t.test(`parity: ${form.name}`, () => {
				const omp = recordedModel(form.name) as unknown as Json;
				const divergence = DIVERGENCES.find(entry => entry.form === form.name);
				const expected = divergence ? divergence.expected(omp) : omp;
				const actual = clone(live.find(entry => entry.name === form.name)!);
				assert.deepEqual(actual, expected, divergence ? `${form.name} (accepted divergence: ${divergence.reason})` : `${form.name} differs from OMP's recorded model`);
			});
		}

		await t.test("the probe values cover every message of fieldError the recording can show", () => {
			const messages = new Set<string>();
			for (const entry of recording.forms) for (const row of (entry.errors ?? []) as (string | null)[][]) for (const message of row) if (message !== null) messages.add(message.replace(/\d+(\.\d+)?/g, "N"));
			for (const expected of ["Required", "Select at least one", "Enter a number", "Must be at least N", "Must be at most N", "Needs at least N characters", "At most N characters", "Enter an email address", "Enter a full URL", "Must match [a-z]+"]) {
				assert.ok(messages.has(expected), `no probe reached "${expected}"`);
			}
			assert.equal(probeValues({ kind: "choice" }).length, 4);
		});

		await t.test("first <form> else the whole document; content outside the first form is ignored", async () => {
			const two = await parse(`<p>before</p><form><p>First</p><input name="one"></form><form><p>Second</p><input name="two"></form><p>after</p>`);
			assert.deepEqual(two.fields.map(field => field.name), ["one"]);
			assert.deepEqual(two.sections.flatMap(section => blocksOf(section, "text")).map(block => block.kind === "text" ? plain(block.spans) : ""), ["First"]);
			const whole = await parse(`<h1>No form</h1><p>text</p><input name="loose">`);
			assert.deepEqual(whole.fields.map(field => field.name), ["loose"]);
			assert.deepEqual(whole.sections[0]!.blocks.map(block => block.kind), ["text", "text", "field"]);
		});

		await t.test("script, style, template, iframe, noscript, head and buttons drop; scripts never run", async () => {
			await ui.evaluate(`window.ran = false`);
			const form = await parse(`<head><title>T</title><style>p{}</style></head><form><script>window.ran = true; document.write("<input name='x'>")</script><style>x{}</style><noscript><input name="a"></noscript><template><input name="b"></template><iframe><input name="c"></iframe><button name="go">Go</button><input type="submit" name="s"><input type="button"><input type="reset"><input type="image"><input type="file" name="f"><p>Visible</p><input name="real"></form>`);
			assert.deepEqual(form.fields.map(field => field.name), ["real"]);
			assert.deepEqual(form.sections[0]!.blocks.map(block => block.kind), ["text", "field"]);
			assert.equal(await ui.evaluate("window.ran"), false);
			assert.equal(await ui.evaluate("document.querySelector('input') === null && document.body.children.length"), 0, "nothing of the form reached the page");
		});

		await t.test("text spans keep code, strong and em; br is a newline; headings, hr and block tags flush", async () => {
			const [section] = await sections(`<form><h2>Head</h2><p>a <b>b</b> <i>i</i> <code>c</code> <kbd>k</kbd>x<br>y</p><hr><div>one<div>two</div></div></form>`);
			assert.deepEqual(section!.blocks, [
				{ kind: "text", spans: [{ text: "Head" }], heading: true },
				{ kind: "text", spans: [{ text: "a " }, { text: "b", style: "strong" }, { text: " " }, { text: "i", style: "em" }, { text: " " }, { text: "c", style: "code" }, { text: " " }, { text: "k", style: "code" }, { text: "x\ny" }], heading: false },
				{ kind: "text", spans: [{ text: "one" }], heading: false },
				{ kind: "text", spans: [{ text: "two" }], heading: false },
			]);
		});

		await t.test("lists and pre; a list holding controls is layout", async () => {
			const [section] = await sections(`<form><ul><li>One</li><li><b>Two</b></li></ul><ol><li>A</li></ol><pre>
 x <b>y</b>
</pre><ul><li><label><input type="checkbox" name="c" value="a"> A</label></li><li><label><input type="checkbox" name="c" value="b"> B</label></li></ul></form>`);
			assert.deepEqual(section!.blocks.slice(0, 3), [
				{ kind: "list", items: [[{ text: "One" }], [{ text: "Two", style: "strong" }]], ordered: false },
				{ kind: "list", items: [[{ text: "A" }]], ordered: true },
				{ kind: "pre", text: " x y" },
			]);
			assert.deepEqual(section!.blocks.map(block => block.kind), ["list", "list", "pre", "field"]);
		});

		await t.test("tables: header rows; with controls the row text is a line and an unlabeled control takes its column header", async () => {
			const [plainTable] = await sections(`<form><table><thead><tr><th>N</th><th>R</th></tr></thead><tr><td>Ann</td><td>Dev</td></tr></table></form>`);
			assert.deepEqual(plainTable!.blocks, [{ kind: "table", headerRows: 1, rows: [[[{ text: "N" }], [{ text: "R" }]], [[{ text: "Ann" }], [{ text: "Dev" }]]] }]);
			const form = await parse(`<form><table><tr><th>Feature</th><th>Need</th><th>Nice</th></tr><tr><td>Search</td><td><input type="checkbox" name="need"></td><td><label><input type="checkbox" name="nice"> Own</label></td></tr></table></form>`);
			assert.deepEqual(form.sections[0]!.blocks.map(block => block.kind), ["text", "field", "field"]);
			assert.equal(choice(form.fields[0]).options[0]!.label[0]!.text, "Need");
			assert.equal(choice(form.fields[1]).options[0]!.label[0]!.text, "Own");
		});

		await t.test("label wrapping, label for and the first label of an id; fallbacks by control type", async () => {
			const fields = await fieldsOf(`<form><label>Wrapped <input name="a"></label><label for="b">For b</label><input id="b" name="b"><label for="b">Second</label><input name="aria_label_x" aria-label="Aria"><input name="sentry_dsn"><textarea name="long-text"></textarea><input type="checkbox" name="cb"><input type="checkbox" name="cv" value="v"><select name="s"><option>A</option></select></form>`);
			assert.equal(plain(text(fields[0]).label), "Wrapped");
			assert.equal(plain(text(fields[1]).label), "For b");
			assert.equal(plain(text(fields[2]).label), "Aria");
			assert.equal(plain(text(fields[3]).label), "sentry dsn", "name as words, text inputs only");
			assert.equal(plain(text(fields[4]).label), "long text", "name as words, textareas too");
			assert.equal(choice(fields[5]).options[0]!.label[0]!.text, "cb", "an option falls back to name");
			assert.equal(choice(fields[6]).options[0]!.label[0]!.text, "v", "an option falls back to value before name");
			assert.deepEqual(choice(fields[7]).label, [], "a select has no name fallback");
		});

		await t.test("fieldsets: top-level sections with legend title; a nested legend is a heading of the outer section", async () => {
			const result = await sections(`<form><p>Intro</p><fieldset><legend>Outer <b>one</b></legend><fieldset><legend>Inner</legend><input name="x"></fieldset></fieldset><p>Tail</p></form>`);
			assert.deepEqual(result.map(section => section.fieldset), [false, true, false]);
			assert.deepEqual(result[1]!.title, [{ text: "Outer " }, { text: "one", style: "strong" }]);
			assert.deepEqual(result[1]!.blocks.map(block => block.kind === "text" ? [block.kind, block.heading, plain(block.spans)] : [block.kind]), [["text", true, "Inner"], ["field"]]);
		});

		await t.test("radio and checkbox groups by type and name; optionsEnd; disabled and checked options", async () => {
			const form = await parse(`<form><label><input type="radio" name="g" value="1" checked> One</label><p>between</p><label><input type="radio" name="g" value="2" disabled> Two</label><input type="checkbox" name="g" value="c"></form>`);
			assert.deepEqual(form.fields.map(field => [field.kind, field.name]), [["choice", "g"], ["choice", "g"]]);
			const radios = choice(form.fields[0]);
			assert.equal(radios.multi, false);
			assert.deepEqual(radios.options.map(option => [option.value, option.checked, option.disabled]), [["1", true, false], ["2", false, true]]);
			const block = form.sections[0]!.blocks[0]!;
			assert.ok(block.kind === "field");
			assert.equal(block.optionsEnd, 2);
			assert.equal(choice(form.fields[1]).multi, true);
		});

		await t.test("the Other rule: /^\\s*other\\b/i on label text, non-select groups of two or more", async () => {
			const fields = await fieldsOf(`<form><input type="radio" name="a" value="1"><input type="radio" name="a" value="2"><label><input type="radio" name="b" value="1"> Yes</label><label><input type="radio" name="b" value="2">  OTHER: say</label><label><input type="radio" name="c" value="1"> Yes</label><label><input type="radio" name="c" value="2"> Otherwise</label><input type="checkbox" name="d"><select name="e"><option>A</option><option>B</option></select></form>`);
			assert.deepEqual(fields.map(field => choice(field).other), [true, false, true, false, false]);
		});

		await t.test("select and select multiple: value falls back to the text, the first enabled option is chosen, disabled options stay disabled", async () => {
			const fields = await fieldsOf(`<form><select name="s"><option disabled>x</option><option value="b">  B  b </option><option>C</option></select><select name="m" multiple><option>A</option><option selected>B</option></select></form>`);
			const single = choice(fields[0]);
			assert.deepEqual([single.select, single.multi, single.other], [true, false, false]);
			assert.deepEqual(single.options, [
				{ value: "x", label: [{ text: "x" }], checked: false, disabled: true },
				{ value: "b", label: [{ text: "B b" }], checked: true, disabled: false },
				{ value: "C", label: [{ text: "C" }], checked: false, disabled: false },
			]);
			const multiple = choice(fields[1]);
			assert.deepEqual([multiple.multi, multiple.options.map(option => option.checked)], [true, [false, true]]);
		});

		await t.test("textareas and text-like inputs: value, placeholder and attribute bounds; hidden pairs", async () => {
			const form = await parse(`<form><textarea name="t" rows="9" minlength="2" maxlength="5" required placeholder="p">
first</textarea><input name="n" type="NUMBER" min="1" max="2.5" value="2" pattern="\\d"><input type="hidden" name="h" value="v"><input type="hidden" name="e"><input type="hidden" value="unnamed"></form>`);
			assert.deepEqual(text(form.fields[0]), { kind: "text", name: "t", type: "textarea", multiline: true, label: [{ text: "t" }], value: "first", placeholder: "p", required: true, minLength: 2, maxLength: 5, rows: 9 });
			const number = text(form.fields[1]);
			assert.deepEqual([number.type, number.min, number.max, number.value, number.pattern, number.rows], ["number", 1, 2.5, "2", "\\d", 1]);
			assert.deepEqual(form.hidden, [["h", "v"], ["e", ""]]);
		});

		await t.test("unnamed controls are fields with an empty name (they never answer)", async () => {
			const form = await parse(`<form><input><textarea></textarea><select><option>A</option></select><input name="n"></form>`);
			assert.deepEqual(form.fields.map(field => field.name), ["", "", "", "n"]);
		});

		await t.test("img blocks; an img inside a label, list item, table cell or top-level legend reads as its alt", async () => {
			const result = await parse(`<form><img src=" https://example.com/a.png " alt=" A "><img src=""><img alt="no src"><label><input type="radio" name="r" value="1"><img src="x.png" alt="Logo"> one</label><ul><li>Item <img src="i.png" alt="icon"></li></ul><table><tr><td>Cell <img src="c.png" alt="pic"></td></tr></table><fieldset><legend><img src="l.png" alt="Legend"> T</legend><input name="x"></fieldset></form>`);
			const [loose, fieldset] = result.sections;
			assert.deepEqual(blocksOf(loose, "image"), [{ kind: "image", src: "https://example.com/a.png", alt: "A" }]);
			assert.equal(plain(choice(result.fields[0]).options[0]!.label), "Logo one");
			assert.deepEqual(blocksOf(loose, "list"), [{ kind: "list", ordered: false, items: [[{ text: "Item icon" }]] }]);
			assert.deepEqual(blocksOf(loose, "table"), [{ kind: "table", headerRows: 0, rows: [[[{ text: "Cell pic" }]]] }]);
			assert.equal(plain(fieldset!.title), "Legend T");
		});

		await t.test("inline svg: serialized by XMLSerializer, alt from aria-label or title; never inserted", async () => {
			const result = await parse(`<form><svg width="4" height="4" aria-label=" Dot "><circle cx="2" cy="2" r="1"/></svg><svg><title> A  figure </title><rect/></svg><label><input type="checkbox" name="c"> x <svg><rect/></svg></label></form>`);
			const [first, second] = blocksOf(result.sections[0], "svg");
			assert.ok(first?.kind === "svg" && second?.kind === "svg");
			assert.match(first.markup, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="4" height="4" aria-label=" Dot ">.*<circle cx="2" cy="2" r="1"\s*\/>.*<\/svg>$/s);
			assert.equal(first.alt, "Dot");
			assert.equal(second.alt, "A figure");
			assert.equal(blocksOf(result.sections[0], "svg").length, 2, "an svg inside a label is skipped");
			assert.equal(await ui.evaluate("document.querySelector('svg') === null"), true);
		});

		await t.test("readHtmlForm: a parse is an outcome; a form with no named field is refused", async () => {
			assert.deepEqual(JSON.parse(await ui.evaluate<string>(`window.formKit.read(${JSON.stringify("<form><input name='a'><input></form>")})`)), { ok: true, fields: 2 });
			assert.deepEqual(JSON.parse(await ui.evaluate<string>(`window.formKit.read(${JSON.stringify("<form><p>x</p><input><button>Go</button></form>")})`)), { ok: false, reason: "no-named-field" });
			assert.deepEqual(JSON.parse(await ui.evaluate<string>(`window.formKit.read(${JSON.stringify("")})`)), { ok: false, reason: "no-named-field" });
		});
	} finally {
		page?.socket.close(); browser?.socket.close();
		child.kill();
		await once(child, "exit").catch(() => undefined);
		await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	}
});

test("the form modules never insert markup: no innerHTML, outerHTML, insertAdjacentHTML or dangerouslySetInnerHTML assignment", () => {
	const directory = new URL("./lib/html-form/", import.meta.url);
	const files = readdirSync(directory).filter(name => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name));
	assert.ok(files.includes("parse.ts") && files.includes("data.ts"));
	const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML)\b/;
	for (const name of files) {
		const code = readFileSync(new URL(name, directory), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
		assert.doesNotMatch(code, forbidden, `${name} writes markup into the DOM`);
	}
});
