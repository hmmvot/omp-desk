import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asciiJsonText } from "../../../protocol/bridge-protocol.ts";
import {
	type ChoiceField,
	type ChoiceOption,
	choiceValue,
	defaultFormData,
	fieldError,
	fieldQuestions,
	fitsFormData,
	type FormField,
	formDataBytes,
	type HtmlForm,
	type HtmlFormData,
	isArrayChoice,
	MAX_FORM_DATA_BYTES,
	spansText,
	type TextField,
	textValue,
} from "./data.ts";
import { FormState } from "./state.ts";

// Rules and answer shapes are ports of OMP v19.2.1 `tools/html-form/data.ts` and the answer state of
// `ui/forms/html-form/model.ts`; every expectation below is what those sources compute.

const option = (value: string, extra: Partial<ChoiceOption> = {}): ChoiceOption => ({
	value,
	label: [{ text: value }],
	checked: false,
	disabled: false,
	...extra,
});

const choice = (name: string, values: (string | ChoiceOption)[], extra: Partial<ChoiceField> = {}): ChoiceField => ({
	kind: "choice",
	name,
	multi: false,
	select: false,
	other: values.length > 1,
	label: [],
	options: values.map((value) => (typeof value === "string" ? option(value) : value)),
	required: false,
	...extra,
});

const text = (name: string, extra: Partial<TextField> = {}): TextField => ({
	kind: "text",
	name,
	type: "text",
	multiline: false,
	label: [],
	value: "",
	placeholder: "",
	required: false,
	rows: 1,
	...extra,
});

function form(fields: FormField[], hidden: [string, string][] = []): HtmlForm {
	return {
		sections: [{ title: [], blocks: fields.map((field) => ({ kind: "field" as const, field })), fieldset: false }],
		fields,
		hidden,
	};
}

/** Data as a plain object with an ordinary prototype, for deepStrictEqual against literals. */
const plain = (data: HtmlFormData): Record<string, unknown> => ({ ...data });

describe("spansText and isArrayChoice", () => {
	it("joins span text without separators", () => {
		assert.equal(spansText([{ text: "a" }, { text: "b", style: "code" }, { text: "\nc" }]), "ab\nc");
		assert.equal(spansText([]), "");
	});

	it("reports an array only for a multi group of two or more options", () => {
		assert.equal(isArrayChoice(choice("a", ["x", "y"], { multi: true })), true);
		assert.equal(isArrayChoice(choice("a", ["x"], { multi: true })), false);
		assert.equal(isArrayChoice(choice("a", ["x", "y"])), false);
	});
});

describe("choiceValue", () => {
	it("gives a radio or single select one value, or nothing", () => {
		const radio = choice("r", ["a", "b"]);
		assert.equal(choiceValue(radio, new Set([1])), "b");
		assert.equal(choiceValue(radio, new Set()), undefined);
		const select = choice("s", ["a", "b"], { select: true, other: false });
		assert.equal(choiceValue(select, new Set([0])), "a");
	});

	it("gives a checkbox group or multi-select an array, empty when nothing is checked", () => {
		const group = choice("g", ["a", "b", "c"], { multi: true });
		assert.deepEqual(choiceValue(group, new Set([2, 0])), ["a", "c"]);
		assert.deepEqual(choiceValue(group, new Set()), []);
	});

	it("gives a lone checkbox its value or nothing, never an array", () => {
		const lone = choice("agree", ["yes"], { multi: true });
		assert.equal(choiceValue(lone, new Set([0])), "yes");
		assert.equal(choiceValue(lone, new Set()), undefined);
	});

	it("never submits a disabled option, even one that is checked", () => {
		const radio = choice("r", ["a", option("b", { disabled: true })]);
		assert.equal(choiceValue(radio, new Set([1])), undefined);
		const group = choice("g", ["a", option("b", { disabled: true }), "c"], { multi: true });
		assert.deepEqual(choiceValue(group, new Set([0, 1, 2])), ["a", "c"]);
	});

	it("lets trimmed Other text stand in for a radio's value and join a group's array", () => {
		const radio = choice("r", ["a", "b"]);
		assert.equal(choiceValue(radio, new Set([0]), "  mine  "), "mine");
		const group = choice("g", ["a", "b"], { multi: true });
		assert.deepEqual(choiceValue(group, new Set([1]), " mine "), ["b", "mine"]);
	});

	it("treats blank Other text as no answer", () => {
		const radio = choice("r", ["a", "b"]);
		assert.equal(choiceValue(radio, new Set([0]), "   "), "a");
		assert.equal(choiceValue(radio, new Set(), ""), undefined);
		const group = choice("g", ["a", "b"], { multi: true });
		assert.deepEqual(choiceValue(group, new Set([0]), " \n "), ["a"]);
	});

	it("ignores Other text on a field that does not offer Other", () => {
		const radio = choice("r", ["a", "b"], { other: false });
		assert.equal(choiceValue(radio, new Set([0]), "mine"), "a");
		const lone = choice("agree", ["yes"], { multi: true });
		assert.equal(choiceValue(lone, new Set(), "mine"), undefined);
	});
});

describe("textValue", () => {
	it("gives a number for a parseable number or range input", () => {
		assert.equal(textValue(text("n", { type: "number" }), "42"), 42);
		assert.equal(textValue(text("n", { type: "number" }), " 3.5 "), 3.5);
		assert.equal(textValue(text("n", { type: "range" }), "7"), 7);
		assert.equal(textValue(text("n", { type: "number" }), "1e3"), 1000);
	});

	it("keeps the text when it is not a finite number or is blank", () => {
		assert.equal(textValue(text("n", { type: "number" }), "abc"), "abc");
		assert.equal(textValue(text("n", { type: "number" }), "Infinity"), "Infinity");
		assert.equal(textValue(text("n", { type: "number" }), ""), "");
		assert.equal(textValue(text("n", { type: "number" }), "  "), "  ");
	});

	it("keeps the text of every other type, even a numeric one", () => {
		assert.equal(textValue(text("t"), "42"), "42");
		assert.equal(textValue(text("t", { type: "textarea", multiline: true }), "42"), "42");
		assert.equal(textValue(text("t", { type: "email" }), " a@b "), " a@b ");
	});
});

describe("fieldError", () => {
	it("flags an empty required choice 'Required', a group or multi-select 'Select at least one'", () => {
		assert.equal(fieldError(choice("r", ["a", "b"], { required: true }), undefined), "Required");
		assert.equal(fieldError(choice("r", ["a", "b"], { required: true }), "a"), undefined);
		assert.equal(fieldError(choice("g", ["a", "b"], { required: true, multi: true }), []), "Select at least one");
		assert.equal(fieldError(choice("g", ["a", "b"], { required: true, multi: true }), undefined), "Select at least one");
		assert.equal(fieldError(choice("g", ["a", "b"], { required: true, multi: true }), ["a"]), undefined);
		// A lone required checkbox is not an array choice.
		assert.equal(fieldError(choice("c", ["yes"], { required: true, multi: true }), undefined), "Required");
		assert.equal(fieldError(choice("r", ["a", "b"]), undefined), undefined);
	});

	it("flags an empty or blank required text 'Required' and lets an optional one pass", () => {
		assert.equal(fieldError(text("t", { required: true }), ""), "Required");
		assert.equal(fieldError(text("t", { required: true }), "   "), "Required");
		assert.equal(fieldError(text("t", { required: true }), undefined), "Required");
		assert.equal(fieldError(text("t", { required: true }), "x"), undefined);
		assert.equal(fieldError(text("t", { type: "email", minLength: 5 }), ""), undefined);
		assert.equal(fieldError(text("t", { type: "number", min: 5 }), undefined), undefined);
	});

	it("flags 'Enter a number' for a number or range text that is not finite", () => {
		assert.equal(fieldError(text("n", { type: "number" }), "abc"), "Enter a number");
		assert.equal(fieldError(text("n", { type: "range" }), "Infinity"), "Enter a number");
		assert.equal(fieldError(text("n", { type: "number" }), 12), undefined);
		assert.equal(fieldError(text("n", { type: "number" }), "12"), undefined);
	});

	it("flags 'Must be at least' and 'Must be at most' with the bound as written", () => {
		const field = text("n", { type: "number", min: 1.5, max: 10 });
		assert.equal(fieldError(field, 1), "Must be at least 1.5");
		assert.equal(fieldError(field, 1.5), undefined);
		assert.equal(fieldError(field, 11), "Must be at most 10");
		assert.equal(fieldError(field, 10), undefined);
		assert.equal(fieldError(text("n", { type: "range", min: 0 }), "-1"), "Must be at least 0");
		// min and max do not apply to other types.
		assert.equal(fieldError(text("t", { min: 5 }), "1"), undefined);
	});

	it("flags 'Needs at least n characters' and 'At most n characters' by string length", () => {
		assert.equal(fieldError(text("t", { minLength: 3 }), "ab"), "Needs at least 3 characters");
		assert.equal(fieldError(text("t", { minLength: 3 }), "abc"), undefined);
		assert.equal(fieldError(text("t", { maxLength: 3 }), "abcd"), "At most 3 characters");
		assert.equal(fieldError(text("t", { maxLength: 3 }), "abc"), undefined);
		// Length counts UTF-16 code units, as OMP's `text.length` does.
		assert.equal(fieldError(text("t", { maxLength: 1 }), "\u{1F600}"), "At most 1 characters");
		// A number's text is measured too.
		assert.equal(fieldError(text("n", { type: "number", maxLength: 1 }), 12), "At most 1 characters");
	});

	it("flags 'Enter an email address' unless the text is local@domain without spaces", () => {
		const field = text("e", { type: "email" });
		assert.equal(fieldError(field, "a@b"), undefined);
		assert.equal(fieldError(field, "ab"), "Enter an email address");
		assert.equal(fieldError(field, "a b@c"), "Enter an email address");
		assert.equal(fieldError(field, "a@@b"), "Enter an email address");
		assert.equal(fieldError(field, "@b"), "Enter an email address");
	});

	it("flags 'Enter a full URL' unless the text parses as a URL", () => {
		const field = text("u", { type: "url" });
		assert.equal(fieldError(field, "https://example.com/x"), undefined);
		assert.equal(fieldError(field, "example.com"), "Enter a full URL");
		assert.equal(fieldError(field, "not a url"), "Enter a full URL");
	});

	it("anchors a pattern as HTML does and says 'Must match <pattern>'", () => {
		const field = text("p", { pattern: "[a-z]+" });
		assert.equal(fieldError(field, "abc"), undefined);
		assert.equal(fieldError(field, "abc1"), "Must match [a-z]+");
		assert.equal(fieldError(field, "1abc"), "Must match [a-z]+");
		// An alternation is grouped, so the anchors cover both branches.
		assert.equal(fieldError(text("p", { pattern: "a|b" }), "ab"), "Must match a|b");
		assert.equal(fieldError(text("p", { pattern: "a|b" }), "b"), undefined);
	});

	it("shortens a pattern over 40 characters to 39 and an ellipsis", () => {
		const forty = "a".repeat(40);
		assert.equal(fieldError(text("p", { pattern: forty }), "b"), `Must match ${forty}`);
		const long = "a".repeat(41);
		assert.equal(fieldError(text("p", { pattern: long }), "b"), `Must match ${"a".repeat(39)}\u2026`);
	});

	it("ignores an invalid pattern, and uses the v flag", () => {
		assert.equal(fieldError(text("p", { pattern: "(" }), "anything"), undefined);
		assert.equal(fieldError(text("p", { pattern: "[a-z" }), "anything"), undefined);
		// Set intersection exists only under the `v` flag, so `[[a-z]&&[^b]]` compiles and is judged, while `[a-z&&[^b]]` (a range as an operand) is a syntax error there and ignored.
		assert.equal(fieldError(text("p", { pattern: "[a-z&&[^b]]+" }), "ab"), undefined);
		assert.equal(fieldError(text("p", { pattern: "[(]" }), "x"), undefined);
		assert.equal(fieldError(text("p", { pattern: "[[a-z]&&[^b]]+" }), "ab"), "Must match [[a-z]&&[^b]]+");
		assert.equal(fieldError(text("p", { pattern: "[[a-z]&&[^b]]+" }), "ac"), undefined);
	});

	it("reports the first broken rule in OMP's order", () => {
		const all = text("n", { type: "number", required: true, min: 5, max: 10, minLength: 3, maxLength: 4, pattern: "9" });
		assert.equal(fieldError(all, ""), "Required");
		assert.equal(fieldError(all, "x"), "Enter a number");
		assert.equal(fieldError(all, "2"), "Must be at least 5");
		assert.equal(fieldError(all, "50"), "Must be at most 10");
		const length = text("t", { type: "email", minLength: 8, maxLength: 4, pattern: "z" });
		assert.equal(fieldError(length, "abc"), "Needs at least 8 characters");
		assert.equal(fieldError({ ...length, minLength: undefined }, "abcdefgh"), "At most 4 characters");
		assert.equal(fieldError({ ...length, minLength: undefined, maxLength: undefined }, "abc"), "Enter an email address");
		assert.equal(fieldError({ ...length, minLength: undefined, maxLength: undefined }, "a@b"), "Must match z");
		const url = text("u", { type: "url", pattern: "z" });
		assert.equal(fieldError(url, "nope"), "Enter a full URL");
		assert.equal(fieldError(url, "https://a.b"), "Must match z");
	});

	it("never blocks: it only returns text and the empty optional field has none", () => {
		assert.equal(fieldError(text("t"), ""), undefined);
		assert.equal(fieldError(choice("r", ["a", "b"]), []), undefined);
		assert.equal(typeof fieldError(text("t", { required: true }), ""), "string");
	});
});

describe("defaultFormData", () => {
	it("holds hidden pairs, preselected options and prefilled text, and omits what has no value", () => {
		const fields: FormField[] = [
			choice("radio", ["a", option("b", { checked: true })]),
			choice("none", ["a", "b"]),
			choice("group", [option("a", { checked: true }), "b", option("c", { checked: true })], { multi: true }),
			choice("emptygroup", ["a", "b"], { multi: true }),
			choice("lone", [option("yes", { checked: true })], { multi: true }),
			choice("lonenone", ["yes"], { multi: true }),
			choice("select", ["a", option("b", { checked: true })], { select: true, other: false }),
			text("name", { value: "Ann" }),
			text("blank"),
			text("count", { type: "number", value: "3" }),
			text("", { value: "unnamed" }),
		];
		const data = defaultFormData(form(fields, [["token", "t1"]]));
		assert.equal(Object.getPrototypeOf(data), null);
		assert.deepEqual(plain(data), {
			token: "t1",
			radio: "b",
			group: ["a", "c"],
			emptygroup: [],
			lone: "yes",
			select: "b",
			name: "Ann",
			blank: "",
			count: 3,
		});
	});

	it("never submits a preselected disabled option", () => {
		const data = defaultFormData(form([choice("r", [option("a", { checked: true, disabled: true }), "b"])]));
		assert.deepEqual(plain(data), {});
	});

	it("keeps a control named __proto__ an ordinary key", () => {
		const data = defaultFormData(form([text("__proto__", { value: "x" })], [["constructor", "c"]]));
		assert.equal(Object.getPrototypeOf(data), null);
		assert.equal(Object.hasOwn(data, "__proto__"), true);
		assert.equal(data["__proto__"], "x");
		assert.equal(data["constructor"], "c");
		// It survives JSON the way the reply is written.
		assert.equal(asciiJsonText(data), '{"constructor":"c","__proto__":"x"}');
	});

	it("lets a later field of the same name overwrite an earlier one, and a field overwrite a hidden pair", () => {
		const data = defaultFormData(form([text("a", { value: "1" }), text("a", { value: "2" }), text("h", { value: "field" })], [["h", "hidden"]]));
		assert.deepEqual(plain(data), { h: "field", a: "2" });
	});
});

describe("fieldQuestions", () => {
	it("takes the label, else the text before the field, else the section title, else a lone option, else the name", () => {
		const labelled = text("a", { label: [{ text: "Own " }, { text: "label", style: "strong" }] });
		const captioned = choice("b", ["x", "y"]);
		const titled = text("c");
		const lone = choice("d", [option("d1", { label: [{ text: "  I   agree " }] })], { multi: true });
		const bare = text("e");
		const fields = [labelled, captioned, titled, lone, bare];
		const html: HtmlForm = {
			fields,
			hidden: [],
			sections: [
				{
					title: [{ text: "Section" }],
					fieldset: true,
					blocks: [
						{ kind: "field", field: labelled },
						{ kind: "text", spans: [{ text: "Which\n  one?" }], heading: false },
						{ kind: "field", field: captioned },
						{ kind: "field", field: titled },
					],
				},
				{
					title: [],
					fieldset: false,
					blocks: [
						{ kind: "field", field: lone },
						{ kind: "pre", text: "ignored" },
						{ kind: "field", field: bare },
					],
				},
			],
		};
		const questions = fieldQuestions(html);
		assert.equal(questions.get(labelled), "Own label");
		assert.equal(questions.get(captioned), "Which one?");
		assert.equal(questions.get(titled), "Section");
		assert.equal(questions.get(lone), "I agree");
		assert.equal(questions.get(bare), "e");
	});
});

describe("the size of an answer", () => {
	const answer = (value: string): HtmlFormData => {
		const data: HtmlFormData = Object.create(null);
		data["t"] = value;
		return data;
	};

	it("is the length of asciiJsonText(data) and the bound is 192 KiB", () => {
		assert.equal(MAX_FORM_DATA_BYTES, 192 * 1024);
		const data = answer("hello \u201cworld\u201d \u{1F600}");
		assert.equal(formDataBytes(data), asciiJsonText(data).length);
	});

	it("counts ASCII as one per character", () => {
		const overhead = formDataBytes(answer(""));
		assert.equal(formDataBytes(answer("a".repeat(1000))) - overhead, 1000);
		assert.equal(fitsFormData(answer("a".repeat(MAX_FORM_DATA_BYTES - overhead))), true);
		assert.equal(fitsFormData(answer("a".repeat(MAX_FORM_DATA_BYTES - overhead + 1))), false);
	});

	it("counts a CJK character as six, which UTF-8 bytes (three) would undercount", () => {
		const overhead = formDataBytes(answer(""));
		assert.equal(formDataBytes(answer("\u4e2d".repeat(10))) - overhead, 60);
		assert.equal(new TextEncoder().encode("\u4e2d").length, 3);
		const fits = Math.floor((MAX_FORM_DATA_BYTES - overhead) / 6);
		assert.equal(fitsFormData(answer("\u4e2d".repeat(fits))), true);
		assert.equal(fitsFormData(answer("\u4e2d".repeat(fits + 1))), false);
		// 64,000 CJK characters are 192,000 UTF-8 bytes yet well past the bound once escaped.
		assert.equal(fitsFormData(answer("\u4e2d".repeat(64_000))), false);
	});

	it("counts an astral character as twelve (a surrogate pair of two escapes)", () => {
		const overhead = formDataBytes(answer(""));
		assert.equal(formDataBytes(answer("\u{1F600}".repeat(10))) - overhead, 120);
		const fits = Math.floor((MAX_FORM_DATA_BYTES - overhead) / 12);
		assert.equal(fitsFormData(answer("\u{1F600}".repeat(fits))), true);
		assert.equal(fitsFormData(answer("\u{1F600}".repeat(fits + 1))), false);
	});

	it("counts the keys and array entries as well, and escapes quotes and backslashes", () => {
		const data: HtmlFormData = Object.create(null);
		data["k\u4e2d"] = ["a\"b", "\\"];
		assert.equal(formDataBytes(data), asciiJsonText({ "k\u4e2d": ["a\"b", "\\"] }).length);
		assert.equal(asciiJsonText(data), '{"k\\u4e2d":["a\\"b","\\\\"]}');
	});

	it("is reported by the state for the data it would send", () => {
		const big = form([text("t")]);
		const state = FormState.create(big);
		assert.equal(state.fits(), true);
		const over = state.setText(0, "\u4e2d".repeat(MAX_FORM_DATA_BYTES / 6));
		assert.equal(over.fits(), false);
		assert.equal(over.setText(0, "ok").fits(), true);
	});
});

describe("FormState: seeding and value", () => {
	it("seeds preselected options and prefilled text as OMP's emptyAnswer does", () => {
		const state = FormState.create(
			form([
				choice("r", [option("a", { checked: true }), "b", option("c", { checked: true })]),
				choice("g", [option("a", { checked: true }), "b", option("c", { checked: true })], { multi: true }),
				text("t", { value: "pre" }),
			]),
		);
		// Several checked radios: the last one, as in a browser.
		assert.deepEqual([...state.checked(0)], [2]);
		assert.equal(state.value(0), "c");
		assert.deepEqual(state.value(1), ["a", "c"]);
		assert.equal(state.value(2), "pre");
		assert.equal(state.otherChosen(0), false);
		assert.equal(state.otherText(0), "");
		assert.equal(state.text(2), "pre");
	});

	it("builds the same data as defaultFormData when untouched", () => {
		const html = form(
			[
				choice("r", [option("a", { checked: true }), "b"]),
				choice("g", ["a", option("b", { checked: true })], { multi: true }),
				choice("emptyradio", ["a", "b"]),
				choice("lone", [option("yes", { checked: true })], { multi: true }),
				choice("select", ["a", option("b", { checked: true }), "c"], { select: true, other: false }),
				choice("off", [option("x", { checked: true, disabled: true }), "y"]),
				text("t", { value: "pre" }),
				text("n", { type: "number", value: "4" }),
				text("__proto__", { value: "p" }),
				text("", { value: "unnamed" }),
			],
			[["h", "1"]],
		);
		const data = FormState.create(html).data();
		assert.deepEqual(data, defaultFormData(html));
		assert.deepEqual(Object.keys(data), Object.keys(defaultFormData(html)));
		assert.equal(Object.getPrototypeOf(data), null);
	});

	it("tells answered from unanswered and acceptable from breaking", () => {
		const state = FormState.create(
			form([
				choice("r", ["a", "b"], { required: true }),
				text("t", { type: "email", value: "nope" }),
				text("u"),
			]),
		);
		assert.equal(state.answered(0), false);
		assert.equal(state.pick(0, 0).answered(0), true);
		assert.equal(state.answered(1), false);
		assert.equal(state.setText(1, "a@b").answered(1), true);
		assert.equal(state.answered(2), false);
	});
});

describe("FormState: pick, Other and text", () => {
	it("a radio pick replaces the choice and clears Other", () => {
		let state = FormState.create(form([choice("r", ["a", "b"])]));
		state = state.typeOther(0, "mine");
		assert.equal(state.value(0), "mine");
		state = state.pick(0, 1);
		assert.equal(state.value(0), "b");
		assert.equal(state.otherChosen(0), false);
		// The typed text is kept, as OMP keeps it, but no longer chosen.
		assert.equal(state.otherText(0), "mine");
		state = state.pick(0, 0);
		assert.equal(state.value(0), "a");
		assert.deepEqual([...state.checked(0)], [0]);
	});

	it("a checkbox pick toggles and keeps Other", () => {
		let state = FormState.create(form([choice("g", ["a", "b", "c"], { multi: true })]));
		state = state.pick(0, 0).pick(0, 2);
		assert.deepEqual(state.value(0), ["a", "c"]);
		state = state.typeOther(0, "mine");
		assert.deepEqual(state.value(0), ["a", "c", "mine"]);
		state = state.pick(0, 0);
		assert.deepEqual(state.value(0), ["c", "mine"]);
		state = state.pick(0, 2).pick(0, 2);
		assert.deepEqual(state.value(0), ["c", "mine"]);
	});

	it("picking a disabled or missing option, or on a text field, changes nothing", () => {
		const state = FormState.create(form([choice("r", ["a", option("b", { disabled: true })]), text("t")]));
		assert.equal(state.pick(0, 1), state);
		assert.equal(state.pick(0, 9), state);
		assert.equal(state.pick(1, 0), state);
		assert.equal(state.chooseOther(1), state);
		assert.equal(state.typeOther(1, "x"), state);
		assert.equal(state.setText(0, "x"), state);
	});

	it("choosing Other for a radio unchecks the options; blank text is no answer", () => {
		let state = FormState.create(form([choice("r", [option("a", { checked: true }), "b"])]));
		state = state.chooseOther(0);
		assert.equal(state.otherChosen(0), true);
		assert.equal(state.checked(0).size, 0);
		assert.equal(state.value(0), undefined);
		assert.deepEqual(state.data(), Object.create(null));
		state = state.typeOther(0, "   ");
		assert.equal(state.value(0), undefined);
		state = state.typeOther(0, " typed ");
		assert.equal(state.value(0), "typed");
	});

	it("choosing Other for a checkbox group keeps the checked options; blank text adds nothing", () => {
		let state = FormState.create(form([choice("g", [option("a", { checked: true }), "b"], { multi: true })]));
		state = state.chooseOther(0);
		assert.equal(state.otherChosen(0), true);
		assert.deepEqual(state.value(0), ["a"]);
		state = state.typeOther(0, "x");
		assert.deepEqual(state.value(0), ["a", "x"]);
	});

	it("typed text chooses Other for a radio (unchecking the options) and checks it for a group", () => {
		const radio = FormState.create(form([choice("r", [option("a", { checked: true }), "b"])])).typeOther(0, "x");
		assert.equal(radio.otherChosen(0), true);
		assert.equal(radio.checked(0).size, 0);
		const group = FormState.create(form([choice("g", [option("a", { checked: true }), "b"], { multi: true })])).typeOther(0, "x");
		assert.equal(group.otherChosen(0), true);
		assert.deepEqual([...group.checked(0)], [0]);
		// Clearing the text of a group's Other leaves it checked but blank: no entry.
		assert.deepEqual(group.typeOther(0, "").value(0), ["a"]);
		assert.equal(group.typeOther(0, "").otherChosen(0), true);
	});

	it("Other on a field that does not offer it changes nothing", () => {
		const state = FormState.create(form([choice("r", ["a", "b"], { other: false }), choice("one", ["only"])]));
		assert.equal(state.chooseOther(0), state);
		assert.equal(state.typeOther(0, "x"), state);
		assert.equal(state.chooseOther(1), state);
	});

	it("text edits give numbers for number and range inputs when parseable", () => {
		let state = FormState.create(form([text("n", { type: "number" }), text("r", { type: "range" })]));
		state = state.setText(0, "12").setText(1, "abc");
		assert.equal(state.value(0), 12);
		assert.equal(state.value(1), "abc");
		assert.deepEqual({ ...state.data() }, { n: 12, r: "abc" });
	});

	it("does not mutate an earlier state", () => {
		const first = FormState.create(form([choice("g", ["a", "b"], { multi: true })]));
		const second = first.pick(0, 0);
		assert.deepEqual(first.value(0), []);
		assert.deepEqual(second.value(0), ["a"]);
	});
});

describe("FormState: data()", () => {
	it("omits an empty choice, always sends text, and puts hidden pairs first", () => {
		const html = form(
			[
				choice("radio", ["a", "b"]),
				choice("group", ["a", "b"], { multi: true }),
				choice("lone", ["yes"], { multi: true }),
				text("t"),
				choice("disabled", [option("x", { disabled: true }), "y"]),
			],
			[["h", "1"]],
		);
		const data = FormState.create(html).data();
		assert.deepEqual(Object.keys(data), ["h", "group", "t"]);
		assert.deepEqual({ ...data }, { h: "1", group: [], t: "" });
	});

	it("builds a mixed form as the user filled it", () => {
		const html = form(
			[
				choice("db", ["pg", "mysql", "sqlite"], { required: true }),
				choice("features", ["a", "b", "c"], { multi: true }),
				choice("agree", ["yes"], { multi: true }),
				choice("size", ["s", "m", "l"], { select: true, other: false }),
				text("name"),
				text("age", { type: "number" }),
				text("notes", { type: "textarea", multiline: true, rows: 4 }),
				choice("skip", ["x", "y"]),
			],
			[["session", "s-1"]],
		);
		const state = FormState.create(html)
			.typeOther(0, "duckdb")
			.pick(1, 1)
			.typeOther(1, "other thing")
			.pick(2, 0)
			.pick(3, 2)
			.setText(4, "Ann")
			.setText(5, "41")
			.setText(6, "line1\nline2");
		assert.deepEqual({ ...state.data() }, {
			session: "s-1",
			db: "duckdb",
			features: ["b", "other thing"],
			agree: "yes",
			size: "l",
			name: "Ann",
			age: 41,
			notes: "line1\nline2",
		});
	});

	it("lets later fields of one name overwrite earlier ones, the terminal form's rule", () => {
		const html = form([text("a"), choice("a", ["x", "y"]), text("a")], [["a", "hidden"]]);
		let state = FormState.create(html).setText(0, "first").pick(1, 1);
		assert.equal(state.data()["a"], "");
		state = state.setText(2, "last");
		assert.equal(state.data()["a"], "last");
		// A later field with no value does not erase an earlier one.
		const radio = form([text("b"), choice("b", ["x", "y"])]);
		assert.equal(FormState.create(radio).setText(0, "kept").data()["b"], "kept");
	});

	it("never sends a disabled option, checked or not", () => {
		const html = form([choice("r", [option("a", { checked: true, disabled: true }), "b"])]);
		const state = FormState.create(html);
		assert.deepEqual({ ...state.data() }, {});
		assert.equal(state.pick(0, 0), state);
		assert.deepEqual({ ...state.pick(0, 1).data() }, { r: "b" });
	});

	it("keeps a control named __proto__ an ordinary key in the reply", () => {
		const html = form([text("__proto__"), choice("hasOwnProperty", ["a", "b"])], [["toString", "t"]]);
		const data = FormState.create(html).setText(0, "x").pick(1, 0).data();
		assert.equal(Object.getPrototypeOf(data), null);
		assert.deepEqual(Object.keys(data), ["toString", "__proto__", "hasOwnProperty"]);
		assert.equal(data["__proto__"], "x");
		assert.equal(asciiJsonText(data), '{"toString":"t","__proto__":"x","hasOwnProperty":"a"}');
	});
});

describe("FormState: errors", () => {
	const required = form([
		text("name", { required: true }),
		choice("pick", ["a", "b"], { required: true }),
		choice("many", ["a", "b"], { required: true, multi: true }),
		text("note"),
	]);

	it("flags nothing while the form is untouched", () => {
		const state = FormState.create(required);
		assert.deepEqual([0, 1, 2, 3].map((index) => state.error(index)), [undefined, undefined, undefined, undefined]);
		assert.equal(state.errorCount(), 0);
	});

	it("flags an empty required field only after the user passed it", () => {
		let state = FormState.create(required);
		state = state.leave(0);
		assert.equal(state.error(0), "Required");
		assert.equal(state.error(1), undefined);
		state = state.reach(2);
		// Reaching field 2 passes 0 and 1.
		assert.equal(state.error(1), "Required");
		assert.equal(state.error(2), undefined);
		assert.equal(state.errorCount(), 2);
		state = state.reachSubmit();
		assert.equal(state.error(2), "Select at least one");
		assert.equal(state.error(3), undefined);
		assert.equal(state.errorCount(), 3);
	});

	it("clears the flag when the field gets an answer, and shows it again when emptied", () => {
		let state = FormState.create(required).reachSubmit();
		state = state.setText(0, "x");
		assert.equal(state.error(0), undefined);
		state = state.setText(0, "   ");
		assert.equal(state.error(0), "Required");
		state = state.pick(1, 0).pick(2, 1);
		assert.equal(state.error(1), undefined);
		assert.equal(state.error(2), undefined);
		state = state.pick(2, 1);
		assert.equal(state.error(2), "Select at least one");
	});

	it("flags a non-empty value that breaks a rule at once, before the field is passed", () => {
		const html = form([
			text("n", { type: "number", min: 5, max: 9 }),
			text("e", { type: "email" }),
			text("u", { type: "url" }),
			text("p", { pattern: "[0-9]+" }),
			text("l", { minLength: 3 }),
			text("m", { maxLength: 2 }),
			text("x", { type: "number" }),
		]);
		const state = FormState.create(html)
			.setText(0, "1")
			.setText(1, "nope")
			.setText(2, "nope")
			.setText(3, "abc")
			.setText(4, "ab")
			.setText(5, "abc")
			.setText(6, "abc");
		assert.deepEqual(
			[0, 1, 2, 3, 4, 5, 6].map((index) => state.error(index)),
			[
				"Must be at least 5",
				"Enter an email address",
				"Enter a full URL",
				"Must match [0-9]+",
				"Needs at least 3 characters",
				"At most 2 characters",
				"Enter a number",
			],
		);
		assert.equal(state.errorCount(), 7);
		assert.equal(state.setText(0, "12").error(0), "Must be at most 9");
	});

	it("never flags an optional empty field", () => {
		const html = form([text("e", { type: "email" }), choice("r", ["a", "b"])]);
		const state = FormState.create(html).reachSubmit();
		assert.equal(state.errorCount(), 0);
	});

	it("takes Other text as the answer of a required group", () => {
		let state = FormState.create(form([choice("r", ["a", "b"], { required: true })])).reachSubmit();
		assert.equal(state.error(0), "Required");
		state = state.chooseOther(0);
		assert.equal(state.error(0), "Required");
		state = state.typeOther(0, "mine");
		assert.equal(state.error(0), undefined);
		assert.equal(state.typeOther(0, "  ").error(0), "Required");
	});

	it("shows no error on a field the user cannot reach", () => {
		const html = form([
			choice("allOff", [option("a", { disabled: true }), option("b", { disabled: true })], { required: true, other: false }),
			choice("offWithOther", [option("a", { disabled: true }), option("b", { disabled: true })], { required: true }),
			choice("offSelect", [option("a", { disabled: true })], { required: true, select: true, other: false }),
		]);
		const state = FormState.create(html).reachSubmit();
		assert.equal(state.error(0), undefined);
		assert.equal(state.error(1), "Required");
		assert.equal(state.error(2), undefined);
		assert.equal(state.errorCount(), 1);
	});

	it("never changes the data: a rule break is still sent", () => {
		const html = form([text("e", { type: "email", required: true }), choice("r", ["a", "b"], { required: true })]);
		const state = FormState.create(html).reachSubmit().setText(0, "nope");
		assert.equal(state.errorCount(), 2);
		assert.deepEqual({ ...state.data() }, { e: "nope" });
	});

	it("leave and reach change nothing when the field was already passed", () => {
		const state = FormState.create(required).reach(2);
		assert.equal(state.reach(2), state);
		assert.equal(state.reach(1), state);
		assert.equal(state.leave(0), state);
		assert.equal(state.leave(-1), state);
		assert.equal(state.leave(99), state);
		assert.notEqual(state.leave(3), state);
	});
});
