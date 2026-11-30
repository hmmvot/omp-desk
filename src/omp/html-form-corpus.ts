/**
 * Test support: the forms the HTML `ask` parity recording asks OMP about, and the divergences accepted between OMP's DOM and
 * the browser's. Pure data (no imports, no clock, no environment), so the Bun recorder (`html-form-recorder.ts`) and the
 * Chromium test (`src/webview/html-form-parse-ui.test.ts`) read the very same forms.
 *
 * Every rule of the parser has a form of its own whose name says the rule; a form may carry several cases of one rule. A form
 * written for a rule must stay well-formed unless its name says it is not: malformed markup is where the two DOMs differ.
 */

export interface CorpusForm {
	/** Unique; names the rule the form exercises. */
	name: string;
	html: string;
}

/** A JSON value: what a recorded model is made of. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * A form on which the browser's HTML5 parser legitimately does not give OMP's model. The Chromium test does not hide it: it
 * checks that the browser result is `expected(omp)`, the recorded OMP model with the one named difference applied, and
 * that every other form equals the recording exactly.
 */
export interface Divergence {
	/** The {@link CorpusForm.name} it applies to. */
	form: string;
	/** Why the two parsers differ, and why the browser's answer is the right one for Desk. */
	reason: string;
	/** The browser's model, derived from OMP's recorded `form` (a deep copy the function may change and return). */
	expected: (omp: Json) => Json;
}

const FORMS: CorpusForm[] = [
	{
		name: "text inputs: labels by wrapping, for, aria-label, title and name",
		html: `<form>
<label>Project <input name="project" value="desk" placeholder="a name"></label>
<label for="owner">Owner</label><input id="owner" name="owner">
<label for="owner">Second label for the same id</label>
<label for="ghost">Nobody</label>
<input name="aria" aria-label="By aria">
<input name="titled" title="By title">
<input name="sentry_dsn">
<input name="kebab-case-name" type="URL">
<input type="text">
</form>`,
	},
	{
		name: "text inputs: attributes (required, min, max, pattern, minlength, maxlength, rows)",
		html: `<form>
<input name="n" type="number" min="1" max="10.5" required value="3">
<input name="r" type="range" min="" max="abc">
<input name="p" pattern="[a-z]+" minlength="2" maxlength="9" required>
<input name="e" type="email" value="a@b.c">
<input name="u" type="url">
<input name="d" type="date" value="2026-01-01">
<input name="pw" type="PASSWORD">
<textarea name="t1" rows="7" minlength="3" maxlength="50" placeholder="long text" required>
first line
second</textarea>
<textarea name="t2"></textarea>
<textarea name="t3" rows="x"></textarea>
</form>`,
	},
	{
		name: "ignored input types and buttons never appear",
		html: `<form>
<input name="keep">
<input type="submit" name="s" value="Go">
<input type="button" name="b" value="Push">
<input type="reset" name="rs">
<input type="image" name="im" src="x.png">
<input type="file" name="f">
<button name="bt" type="submit">Send</button>
</form>`,
	},
	{
		name: "hidden pairs",
		html: `<form>
<input type="hidden" name="token" value="abc">
<input type="HIDDEN" name="empty">
<input type="hidden" value="unnamed">
<input name="visible">
</form>`,
	},
	{
		name: "radio group with Other offered by the UI",
		html: `<form>
<p>Which database?</p>
<label><input type="radio" name="db" value="pg" checked> PostgreSQL</label>
<label><input type="radio" name="db" value="my"> MySQL</label>
<label><input type="radio" name="db" value="lite" disabled> SQLite</label>
</form>`,
	},
	{
		name: "radio group with its own Other option, matched by /^\\s*other\\b/i",
		html: `<form>
<label><input type="radio" name="a" value="1"> Yes</label>
<label><input type="radio" name="a" value="2">   OTHER thing</label>
<label><input type="radio" name="b" value="1"> Yes</label>
<label><input type="radio" name="b" value="2"> Another</label>
<label><input type="radio" name="c" value="1"> Yes</label>
<label><input type="radio" name="c" value="2"> Otherwise</label>
<label><input type="checkbox" name="d" value="1"> A</label>
<label><input type="checkbox" name="d" value="2"> <b>Other</b>: say</label>
</form>`,
	},
	{
		name: "free text Other: one option is not a group, select never gets Other",
		html: `<form>
<label><input type="radio" name="solo" value="1"> Only</label>
<label><input type="checkbox" name="agree"> I agree</label>
<select name="pick"><option>A</option><option>B</option></select>
<select name="picks" multiple><option>A</option><option>B</option></select>
</form>`,
	},
	{
		name: "checkbox group and checkboxes named alike across types",
		html: `<form>
<fieldset><legend>Topics</legend>
<label><input type="checkbox" name="topic" value="a" checked> Alpha</label>
<label><input type="checkbox" name="topic" value="b" checked required> Beta</label>
<label><input type="checkbox" name="topic" value="c" disabled> Gamma</label>
</fieldset>
<input type="radio" name="topic" value="r1">
<input type="radio" name="topic" value="r2">
</form>`,
	},
	{
		name: "choice labels: fallback to value, then name; default value on",
		html: `<form>
<input type="checkbox" name="plain">
<input type="checkbox" name="valued" value="v">
<input type="radio" name="rr" value="x">
<input type="radio" name="rr" value="y">
<input type="radio" value="unnamed-a">
<input type="radio" value="unnamed-b">
<label for="lab"><b>Bold</b> <em>em</em> <code>code</code></label>
<input type="checkbox" id="lab" name="byfor">
</form>`,
	},
	{
		name: "text between the options of a group (optionsEnd)",
		html: `<form>
<label><input type="radio" name="g" value="1"> One</label>
<p>between</p>
<label><input type="radio" name="g" value="2"> Two</label>
<hr>
<label><input type="radio" name="g" value="3"> Three</label>
<fieldset><legend>Elsewhere</legend>
<label><input type="radio" name="g" value="4"> Four</label>
</fieldset>
</form>`,
	},
	{
		name: "select, select multiple, disabled options, value fallback, first enabled option",
		html: `<form>
<label>Size <select name="size" required>
<option disabled>Pick one</option>
<option value="s">  Small
 size </option>
<option>Medium</option>
<option value="l" selected>Large</option>
</select></label>
<select name="first"><option disabled>x</option><option value="b">B</option><option value="c">C</option></select>
<select name="alldisabled"><option disabled>x</option></select>
<select name="empty"></select>
<select name="multi" multiple aria-label="Many"><option value="1" selected>One</option><option value="2" selected>Two</option><option value="3">Three</option></select>
<select name="grouped"><optgroup label="G"><option>In group</option></optgroup><option>Out</option></select>
</form>`,
	},
	{
		name: "unnamed controls: they are fields but never answer",
		html: `<form>
<input>
<textarea></textarea>
<select><option>A</option></select>
<input type="checkbox">
<input name="named">
</form>`,
	},
	{
		name: "no form element: the whole document is read",
		html: `<h1>No form</h1><p>Just text and <input name="loose"> a control.</p><label><input type="checkbox" name="c"> check</label>`,
	},
	{
		name: "two forms: only the first is read",
		html: `<p>Outside before</p>
<form><p>First</p><input name="one"></form>
<form><p>Second</p><input name="two"><input type="hidden" name="h" value="2"></form>
<p>Outside after</p>`,
	},
	{
		name: "content outside the first form is ignored",
		html: `<h2>Heading outside</h2><form><input name="in"></form><input name="out"><p>after</p>`,
	},
	{
		name: "script, style and the other skipped tags drop with their content",
		html: `<head><title>Titled</title><meta charset="utf-8"><link rel="stylesheet" href="x.css"><style>.a{color:red}</style></head>
<form>
<script>document.write("<input name='injected'>")</script>
<style>p{display:none}</style>
<noscript><input name="nojs"></noscript>
<template><input name="templated"></template>
<iframe src="x.html"><input name="framed"></iframe>
<title>Not shown</title>
<p>Visible</p>
<input name="real">
<button name="go">Go</button>
<script>alert(1)</script>
</form>`,
	},
	{
		name: "an Other free text with its own text field after a script",
		html: `<form>
<script>var other = "<label><input name='boom'></label>";</script>
<p>Pick a color</p>
<label><input type="radio" name="color" value="red"> Red</label>
<label><input type="radio" name="color" value="blue"> Blue</label>
<label>Other color <input type="text" name="color_other"></label>
</form>`,
	},
	{
		name: "text: emphasis spans, br, whitespace, comments, headings and block tags",
		html: `<form>
<!-- a comment -->
<h1>Title <code>x</code></h1>
<h3>Sub</h3>
<p>Plain <strong>bold <em>both</em> bold</strong> <b>b</b> <i>i</i> <code>c</code> <kbd>k</kbd> <samp>s</samp> <tt>t</tt> end.</p>
<p>line one<br>line two<br/> <br> after   gap</p>
<div>Div <span>span</span> text<div>inner div</div>tail</div>
<blockquote>quote</blockquote>
<details><summary>Summary</summary>Detail text</details>
<section><article><aside>nested blocks</aside></article></section>
<dl><dt>Term</dt><dd>Definition</dd></dl>
<figure><figcaption>Caption</figcaption></figure>
<hr>
<address>addr</address><main>main</main><nav>nav</nav><header>head</header><footer>foot</footer>
text before control <input name="t"> text after
<a href="x">link text</a> <u>under</u> <small>small</small>
</form>`,
	},
	{
		name: "lists: unordered, ordered, empty items, nested emphasis, and a list holding controls (layout)",
		html: `<form>
<ul><li>One</li><li><b>Two</b> and <code>2</code></li><li></li><li>Three<br>lines</li></ul>
<ol><li>First</li><li>Second</li></ol>
<ul></ul>
<ul><li>Nested <ul><li>inner</li></ul></li></ul>
<ul><li><label><input type="checkbox" name="l1" value="a"> Item A</label></li><li><label><input type="checkbox" name="l1" value="b"> Item B</label></li></ul>
<ol><li>Pick: <input name="inlist"></li></ol>
</form>`,
	},
	{
		name: "pre: leading newline dropped, trailing trimmed, inner markup flattened",
		html: `<form>
<pre>
line 1
  indented <b>bold</b>
</pre>
<pre></pre>
<pre>one line   </pre>
<input name="x">
</form>`,
	},
	{
		name: "tables without controls: header rows, thead, th/td, empty rows",
		html: `<form>
<table>
<thead><tr><th>Name</th><th>Role</th></tr></thead>
<tbody><tr><td>Ann</td><td><b>Dev</b></td></tr><tr></tr><tr><td>Bob</td><td>Ops<br>team</td></tr></tbody>
</table>
<table><tr><th>A</th><th>B</th></tr><tr><th>C</th><td>D</td></tr></table>
<table></table>
<table><tr><td>Outer <table><tr><td>inner</td></tr></table></td></tr></table>
</form>`,
	},
	{
		name: "table with controls: row text becomes a line, an unlabeled control takes its column header",
		html: `<form>
<table>
<tr><th>Feature</th><th>Need it</th><th>Nice to have</th></tr>
<tr><td>Search</td><td><input type="checkbox" name="search_need"></td><td><input type="checkbox" name="search_nice"></td></tr>
<tr><td>Export <em>CSV</em></td><td><input type="checkbox" name="export_need"></td><td><label><input type="checkbox" name="export_nice"> Own label</label></td></tr>
<tr><td>Note</td><td colspan="2"><input name="note"></td></tr>
<tr><td></td><td><select name="sel"><option>A</option></select></td><td>Words <textarea name="ta"></textarea></td></tr>
<tr><th><label>Heading with control <input name="hc"></label></th><td>x</td></tr>
</table>
</form>`,
	},
	{
		name: "fieldsets: top-level sections titled by their legend, loose content between",
		html: `<form>
<p>Intro</p>
<fieldset><legend>First <b>group</b></legend><p>inside</p><input name="a"></fieldset>
<p>Between</p>
<fieldset><input name="b"></fieldset>
<fieldset><legend>Empty legend group</legend></fieldset>
<fieldset><legend></legend><p>blank legend</p></fieldset>
<p>Tail</p>
</form>`,
	},
	{
		name: "nested fieldsets: the inner legend becomes a heading of the outer section",
		html: `<form>
<fieldset><legend>Outer</legend>
<p>outer text</p>
<fieldset><legend>Inner <i>one</i></legend><input name="x"><fieldset><legend>Deepest</legend><input name="y"></fieldset></fieldset>
<fieldset><input name="z"></fieldset>
<input name="after">
</fieldset>
</form>`,
	},
	{
		name: "legend outside a fieldset reads as a heading",
		html: `<form><legend>Stray legend</legend><input name="x"></form>`,
	},
	{
		name: "img: block with trimmed src and alt, no src dropped",
		html: `<form>
<p>Before</p>
<img src="  https://example.com/a.png " alt=" A picture ">
<img src="">
<img alt="no source">
<img src="data:image/png;base64,AAAA">
<img src="file:///tmp/x.png">
<img src="relative/local.png">
<p>After <img src="inline.png" alt="inline"> inline in text</p>
<input name="x">
</form>`,
	},
	{
		name: "img in label: reads as its alt, in a list item, a table cell and a top-level legend",
		html: `<form>
<label><input type="radio" name="logo" value="a"> <img src="a.png" alt="Logo A"> first</label>
<label><input type="radio" name="logo" value="b"> <img src="b.png"> second</label>
<ul><li>Item <img src="i.png" alt="icon"></li></ul>
<table><tr><td>Cell <img src="c.png" alt="pic"></td></tr></table>
<fieldset><legend><img src="l.png" alt="Legend pic"> Title</legend><input name="x"></fieldset>
<fieldset><legend>Outer</legend><fieldset><legend><img src="n.png" alt="nested alt"></legend><input name="y"></fieldset></fieldset>
</form>`,
	},
	{
		name: "inline svg: block with aria-label or title as its alt, and inside a label it is skipped",
		html: `<form>
<svg width="10" height="10" aria-label=" Dot "><circle cx="5" cy="5" r="4"/></svg>
<svg viewBox="0 0 4 4"><title> A  titled
 figure </title><rect width="4" height="4"/></svg>
<svg><rect/></svg>
<label><input type="checkbox" name="s"> with svg <svg width="4" height="4"><rect/></svg></label>
<input name="x">
</form>`,
	},
	{
		name: "label wrapping several controls and nested markup",
		html: `<form>
<label>Range <input name="lo" type="number"> to <input name="hi" type="number"></label>
<label><span>Wrapped <b>bold</b></span><select name="s"><option>A</option></select><textarea name="t"></textarea></label>
<label>Just text, no control</label>
<label for="x">For <em>x</em></label><div><input id="x" name="x"></div>
<label for="x">Duplicate for</label>
</form>`,
	},
	{
		name: "form with no named control",
		html: `<form><p>Nothing to answer</p><input><button>Go</button></form>`,
	},
	{
		name: "empty document and text only",
		html: `just text`,
	},
	{
		name: "entities and unicode",
		html: `<form><p>Fish &amp; chips &lt;3 &eacute; &#x1F600; &nbsp;nbsp</p><label>L&amp;L <input name="a&amp;b" value="&quot;q&quot;"></label><input name="日本語" value="値"></form>`,
	},
	{
		name: "malformed: a stray tr outside a table",
		html: `<form><tr><td>cell</td></tr><input name="x"></form>`,
	},
	{
		name: "malformed: unclosed paragraphs and a div inside a paragraph",
		html: `<form><p>one<p>two <div>block in p</div> tail<input name="x"></form>`,
	},
	{
		name: "malformed: a nested form inside a form",
		html: `<form><input name="a"><form><input name="b"></form><input name="c"></form>`,
	},
];

/** The corpus, in a fixed order. */
export function buildCorpus(): CorpusForm[] {
	const names = new Set<string>();
	for (const form of FORMS) {
		if (names.has(form.name)) throw new Error(`Duplicate corpus form name: ${form.name}`);
		names.add(form.name);
	}
	return FORMS;
}

function record(value: Json | undefined): { [key: string]: Json } {
	if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) throw new Error("a recorded object was expected");
	return value;
}

function list(value: Json | undefined): Json[] {
	if (!Array.isArray(value)) throw new Error("a recorded array was expected");
	return value;
}

/**
 * The accepted divergences, each named by its form, with why the browser's HTML5 parser (or its serializer) legitimately gives another
 * model and exactly what differs. Every other form must equal the recording.
 */
export const DIVERGENCES: readonly Divergence[] = [
	{
		form: "inline svg: block with aria-label or title as its alt, and inside a label it is skipped",
		reason: "OMP writes the svg block's markup as HTML (`outerHTML` of its DOM: no namespace, `<rect></rect>`); the page writes it with XMLSerializer, which the figure sanitizer reads as XML: the SVG namespace is declared and an empty element is self-closed. Nothing else about the block differs.",
		expected(omp) {
			const model = record(omp);
			for (const section of list(record(model.form).sections)) {
				for (const block of list(record(section).blocks)) {
					const svg = record(block);
					if (svg.kind !== "svg" || typeof svg.markup !== "string") continue;
					svg.markup = svg.markup.replace(/^<svg/, '<svg xmlns="http://www.w3.org/2000/svg"').replace(/<([a-z]+)((?:\s[^<>]*)?)><\/\1>/g, "<$1$2/>");
				}
			}
			return model;
		},
	},
	{
		form: "malformed: a nested form inside a form",
		reason: "A form start tag inside an open form is ignored by the HTML5 tree builder, so the first `</form>` closes the outer form and the control after it lies outside it; OMP's lightweight DOM nests the inner form, so the first `<form>` still holds that control. Only the control after the first `</form>` differs. A model that nests forms is malformed, and a browser's form would not submit that control either.",
		expected(omp) {
			const model = record(omp);
			const form = record(model.form);
			const fields = list(form.fields);
			const dropped = record(fields.pop());
			const name = dropped.name;
			if (typeof name !== "string") throw new Error("the dropped field has a name");
			const [section] = list(form.sections);
			list(record(section).blocks).pop();
			delete record(model.defaults)[name];
			list(model.errors).pop();
			return model;
		},
	},
];

/** The structure of a field `probeValues` needs, so the corpus imports nothing. */
interface ProbedField {
	kind: string;
}

/**
 * The values `fieldError` is asked about for a field: the recorder asks OMP's, the Chromium test asks Desk's `data.ts`. A choice gets
 * nothing, an empty array and values; a text field gets blanks, numbers on both sides of typical bounds, address shapes and lengths.
 */
export function probeValues(field: ProbedField): (string | number | string[] | undefined)[] {
	if (field.kind === "choice") return [undefined, [], ["x"], "x"];
	return [undefined, "", "   ", "x", "ab", "abc-123", "a".repeat(60), "-1", "0", "5", "10", "10.5", "99999", 7, "a@b.c", "a b", "https://example.com", "nourl"];
}
