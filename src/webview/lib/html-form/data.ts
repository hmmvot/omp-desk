/**
 * The HTML `ask` form's model types and answer rules, ported from OMP v19.2.1
 * (`packages/coding-agent/src/tools/html-form/parse.ts` for the shapes and
 * `tools/html-form/data.ts` for the rules). Design:
 * `docs/designs/2026-11-27-chat-ask-html-form.md` ("Answers and rules"), ADR-0086.
 *
 * Pure and environment-neutral: no React, no DOM. These are ports, not new rules:
 * the answer shape (what `choiceValue`/`textValue` give, what `defaultFormData`
 * builds) and every message of {@link fieldError} must stay exactly OMP's, because
 * OMP validates the reply against the same model and Desk's wording is the one the
 * model's users see in the terminal.
 */

import { asciiJsonText } from "../../../protocol/bridge-protocol.ts";

// ─── Model (OMP parse.ts) ───────────────────────────────────────────────────

/** Inline emphasis a span keeps from `<code>`, `<strong>`/`<b>` and `<em>`/`<i>`. */
export type FormSpanStyle = "code" | "strong" | "em";

/** A run of inline text; `"\n"` inside `text` is a hard line break (`<br>`). */
export interface FormSpan {
	text: string;
	style?: FormSpanStyle;
}

/** One answer of a {@link ChoiceField}. */
export interface ChoiceOption {
	value: string;
	label: FormSpan[];
	checked: boolean;
	disabled: boolean;
}

/** A radio group (`multi: false`), checkbox group (`multi: true`) or `<select>` (`select: true`). */
export interface ChoiceField {
	kind: "choice";
	name: string;
	multi: boolean;
	/** From a `<select>`: a single select draws as a dropdown instead of option rows. */
	select: boolean;
	/**
	 * The form adds a free-text "Other" answer: set for radio and checkbox groups of
	 * two or more options that don't already offer one of their own.
	 */
	other: boolean;
	/** The control's own label; empty for radio/checkbox groups, whose question is the surrounding text. */
	label: FormSpan[];
	options: ChoiceOption[];
	required: boolean;
}

/** A single-line `<input>` (`multiline: false`) or a `<textarea>`. */
export interface TextField {
	kind: "text";
	name: string;
	/** The `<input type>` (`text`, `number`, `url`, ...); `textarea` for textareas. */
	type: string;
	multiline: boolean;
	label: FormSpan[];
	value: string;
	placeholder: string;
	required: boolean;
	min?: number;
	max?: number;
	pattern?: string;
	minLength?: number;
	maxLength?: number;
	/** Visible rows a textarea asked for (`rows`), 1 for inputs. */
	rows: number;
}

/** Any control the user answers. */
export type FormField = ChoiceField | TextField;

/** A renderable unit of a section, in document order. */
export type FormBlock =
	| { kind: "text"; spans: FormSpan[]; heading: boolean }
	| { kind: "list"; items: FormSpan[][]; ordered: boolean }
	| { kind: "pre"; text: string }
	| { kind: "table"; rows: FormSpan[][][]; headerRows: number }
	/** An `<img>`: `src` is an http(s) or `data:` URL, a `file:` URL or a local path. */
	| { kind: "image"; src: string; alt: string }
	/** An inline `<svg>`, serialized whole. */
	| { kind: "svg"; markup: string; alt: string }
	/**
	 * A field. A radio/checkbox group whose later options come after other blocks of its section
	 * (text between options) has `optionsEnd`: the index just past the last of those blocks.
	 */
	| { kind: "field"; field: FormField; optionsEnd?: number };

/** A `<fieldset>` (titled by its `<legend>`) or loose content between fieldsets (untitled). */
export interface FormSection {
	title: FormSpan[];
	blocks: FormBlock[];
	/** A top-level `<fieldset>`, legend or not; `false` for loose content between fieldsets. */
	fieldset: boolean;
}

/** A parsed form: what to draw, the fields in document order, and `<input type="hidden">` pairs. */
export interface HtmlForm {
	sections: FormSection[];
	fields: FormField[];
	hidden: [name: string, value: string][];
}

/** Plain text of spans, for labels that fall back to a single string (OMP `parse.ts`). */
export function spansText(spans: readonly FormSpan[]): string {
	return spans.map((span) => span.text).join("");
}

// ─── Answers (OMP data.ts) ──────────────────────────────────────────────────

/** Submitted value of one control: text, a number for `number`/`range` inputs, or a group's checked values. */
export type HtmlFormValue = string | number | string[];

/**
 * Submitted form data by control `name`. Radios, single checkboxes and single
 * selects give their value (omitted when nothing is chosen); checkbox groups
 * and multi-selects give an array; text fields always give their text.
 * Disabled options, unnamed controls and buttons never appear; hidden inputs do.
 * Built with a null prototype, so a control named `__proto__` is an ordinary key.
 */
export type HtmlFormData = Record<string, HtmlFormValue>;

/** Label of the free-text answer added to radio and checkbox groups ({@link ChoiceField.other}). */
export const OTHER_LABEL = "Other";

/** Whether a choice field reports an array (checkbox group, multi-select) rather than one value. */
export function isArrayChoice(field: ChoiceField): boolean {
	return field.multi && field.options.length > 1;
}

/**
 * Value a choice field contributes given its checked option indices and, when
 * the user chose its "Other" answer, that answer's text: the typed text stands
 * in for a radio's value, or joins a checkbox group's array. Undefined when the
 * field contributes nothing; blank Other text counts as no answer.
 */
export function choiceValue(
	field: ChoiceField,
	checked: ReadonlySet<number>,
	other?: string,
): HtmlFormValue | undefined {
	const typed = field.other ? other?.trim() : undefined;
	const values = field.options.flatMap((option, index) =>
		checked.has(index) && !option.disabled ? [option.value] : [],
	);
	if (isArrayChoice(field)) return typed ? [...values, typed] : values;
	return typed || values[0];
}

/** Value a text field contributes: a number for non-empty numeric `number`/`range` inputs, else the text. */
export function textValue(field: TextField, text: string): HtmlFormValue {
	if ((field.type === "number" || field.type === "range") && text.trim() !== "") {
		const number = Number(text);
		if (Number.isFinite(number)) return number;
	}
	return text;
}

/**
 * Why `value` is not an acceptable answer for `field`, or undefined when it is.
 * Enforces `required`, numeric `min`/`max`, `minlength`/`maxlength`, `email`
 * and `url` shapes, and `pattern` (anchored, as HTML does; an invalid pattern
 * is ignored). A flag only: nothing in Desk blocks Submit on it.
 */
export function fieldError(field: FormField, value: HtmlFormValue | undefined): string | undefined {
	if (field.kind === "choice") {
		const empty = value === undefined || (Array.isArray(value) && value.length === 0);
		if (!field.required || !empty) return undefined;
		return isArrayChoice(field) ? "Select at least one" : "Required";
	}
	const text = value === undefined ? "" : String(value);
	if (text.trim() === "") return field.required ? "Required" : undefined;
	if (field.type === "number" || field.type === "range") {
		const number = Number(text);
		if (!Number.isFinite(number)) return "Enter a number";
		if (field.min !== undefined && number < field.min) return `Must be at least ${field.min}`;
		if (field.max !== undefined && number > field.max) return `Must be at most ${field.max}`;
	}
	if (field.minLength !== undefined && text.length < field.minLength)
		return `Needs at least ${field.minLength} characters`;
	if (field.maxLength !== undefined && text.length > field.maxLength) return `At most ${field.maxLength} characters`;
	if (field.type === "email" && !/^[^\s@]+@[^\s@]+$/.test(text)) return "Enter an email address";
	if (field.type === "url" && !URL.canParse(text)) return "Enter a full URL";
	if (field.pattern && compilePattern(field.pattern)?.test(text) === false) {
		return `Must match ${field.pattern.length > 40 ? `${field.pattern.slice(0, 39)}\u2026` : field.pattern}`;
	}
	return undefined;
}

/** `^(?:pattern)$` as HTML matches `pattern`, or undefined when the model wrote an invalid one. */
function compilePattern(pattern: string): RegExp | undefined {
	try {
		return new RegExp(`^(?:${pattern})$`, "v");
	} catch {
		return undefined;
	}
}

/**
 * Data the form submits untouched: hidden inputs, preselected options and prefilled text.
 * OMP applies these itself on its timeout; Desk keeps this as the oracle its tests hold the
 * answer state against.
 */
export function defaultFormData(form: HtmlForm): HtmlFormData {
	// A null prototype keeps a control named `__proto__` an ordinary key instead of hitting the inherited setter.
	const data: HtmlFormData = Object.create(null);
	for (const [name, value] of form.hidden) data[name] = value;
	for (const field of form.fields) {
		if (!field.name) continue;
		const value =
			field.kind === "text"
				? textValue(field, field.value)
				: choiceValue(field, new Set(field.options.flatMap((option, index) => (option.checked ? [index] : []))));
		if (value !== undefined) data[field.name] = value;
	}
	return data;
}

/** Every whitespace run collapsed to one space, trimmed (OMP's `flattenLine`). */
function flattenLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * The question each field answers: its own label, else the text block right
 * before it (`<p>Which database?</p>` above a radio group), else its section
 * title, else a lone option's label (a single checkbox), else its name.
 */
export function fieldQuestions(form: HtmlForm): Map<FormField, string> {
	const questions = new Map<FormField, string>();
	for (const section of form.sections) {
		const title = spansText(section.title);
		let caption = "";
		for (const block of section.blocks) {
			if (block.kind === "field") {
				const field = block.field;
				const own = spansText(field.label);
				const lone =
					field.kind === "choice" && field.options.length === 1 ? spansText(field.options[0]!.label) : "";
				questions.set(field, flattenLine(own || caption || title || lone || field.name));
				caption = "";
				continue;
			}
			caption = block.kind === "text" ? spansText(block.spans) : "";
		}
	}
	return questions;
}

// ─── Size of an answer ──────────────────────────────────────────────────────

/**
 * Largest answer the card sends (decision 18): 192 KiB, below the bridge's 256 KiB frame limit
 * with its envelope. A transport size, not a rule of the form.
 */
export const MAX_FORM_DATA_BYTES = 192 * 1024;

/**
 * The size of an answer as the bridge encodes it: the length of `asciiJsonText(data)`, which writes every
 * character above `~` as `\uXXXX` (6 bytes, 12 outside the Basic Multilingual Plane). A count of UTF-8 bytes
 * would undercount CJK text.
 */
export function formDataBytes(data: HtmlFormData): number {
	return asciiJsonText(data).length;
}

/** Whether an answer is within {@link MAX_FORM_DATA_BYTES}. */
export function fitsFormData(data: HtmlFormData): boolean {
	return formDataBytes(data) <= MAX_FORM_DATA_BYTES;
}
