/**
 * The answers of one open HTML `ask` form, as OMP's `HtmlFormModel` holds them
 * (OMP v19.2.1 `packages/coding-agent/src/ui/forms/html-form/model.ts`: `emptyAnswer`, `value`,
 * `answered`, `error`, `errorCount`, `pick`, `chooseOther`, `#editOther`, `#editText`, `#reachable`,
 * `data`). Design: `docs/designs/2026-11-27-chat-ask-html-form.md` ("Answers and rules"), ADR-0086.
 *
 * Pure and immutable: every change returns a new {@link FormState} (the same object when nothing
 * changed), so a card can keep it in `useState`. Rule breaks are flagged by {@link FormState.error}
 * and never block anything; the one refusal is the transport size of the answer ({@link FormState.fits}).
 */

import {
	choiceValue,
	type ChoiceField,
	fieldError,
	fitsFormData,
	type FormField,
	type HtmlForm,
	type HtmlFormData,
	type HtmlFormValue,
	textValue,
} from "./data.ts";

/** One field's answer. */
interface FieldAnswer {
	/** Checked option indices (choice fields). */
	readonly checked: ReadonlySet<number>;
	/** The free-text "Other" answer and whether it is chosen (radio) or checked (checkbox group). */
	readonly other: string;
	readonly otherChosen: boolean;
	/** Text fields: the text. */
	readonly text: string;
}

/** Seeds an answer as OMP's `emptyAnswer` does: preselected options, prefilled text, "Other" empty. */
function emptyAnswer(field: FormField): FieldAnswer {
	const checked = field.kind === "choice" ? field.options.flatMap((option, index) => (option.checked ? [index] : [])) : [];
	return {
		// Several checked radios (or a single select): the last one wins, as in a browser.
		checked: new Set(field.kind === "choice" && !field.multi ? checked.slice(-1) : checked),
		other: "",
		otherChosen: false,
		text: field.kind === "text" ? field.value : "",
	};
}

/** Whether `value` leaves its field unanswered, as {@link fieldError} counts emptiness. */
function isBlank(value: HtmlFormValue | undefined): boolean {
	return value === undefined || (Array.isArray(value) ? value.length === 0 : String(value).trim() === "");
}

/**
 * Whether the user can reach a field: a text field, or a choice with an enabled option or an "Other"
 * answer. A field no one can answer shows no error (OMP's `#reachable`; a single select has no "Other").
 */
function isReachable(field: FormField): boolean {
	if (field.kind === "text") return true;
	return field.other && !(field.select && !field.multi) ? true : field.options.some((option) => !option.disabled);
}

export class FormState {
	readonly form: HtmlForm;
	readonly #answers: readonly FieldAnswer[];
	/** Fields the user has passed: an empty required one of them is flagged. */
	readonly #passed: ReadonlySet<number>;

	private constructor(form: HtmlForm, answers: readonly FieldAnswer[], passed: ReadonlySet<number>) {
		this.form = form;
		this.#answers = answers;
		this.#passed = passed;
	}

	/** The untouched state of `form`: its defaults, nothing flagged. */
	static create(form: HtmlForm): FormState {
		return new FormState(form, form.fields.map(emptyAnswer), new Set());
	}

	get fields(): readonly FormField[] {
		return this.form.fields;
	}

	// ─── Reading ────────────────────────────────────────────────────────────

	/** Checked option indices of choice field `index`. */
	checked(index: number): ReadonlySet<number> {
		return this.#answers[index]!.checked;
	}

	/** The "Other" text typed in choice field `index`. */
	otherText(index: number): string {
		return this.#answers[index]!.other;
	}

	/** Whether the "Other" answer of field `index` is chosen (radio) or checked (checkbox group). */
	otherChosen(index: number): boolean {
		return this.#answers[index]!.otherChosen;
	}

	/** The text of text field `index`. */
	text(index: number): string {
		return this.#answers[index]!.text;
	}

	/** The value field `index` submits (undefined: nothing). */
	value(index: number): HtmlFormValue | undefined {
		const field = this.form.fields[index]!;
		const answer = this.#answers[index]!;
		if (field.kind === "text") return textValue(field, answer.text);
		return choiceValue(field, answer.checked, answer.otherChosen ? answer.other : undefined);
	}

	/** Whether field `index` holds an acceptable, non-empty answer. */
	answered(index: number): boolean {
		const value = this.value(index);
		if (isBlank(value)) return false;
		return fieldError(this.form.fields[index]!, value) === undefined;
	}

	/**
	 * Why field `index`'s answer breaks the form's rules, as a warning only. A non-empty value that
	 * breaks a rule is flagged at once; an empty required field only once the user has passed it
	 * (OMP flags it "once the highlight has moved past it"). A field the user cannot reach shows no error.
	 */
	error(index: number): string | undefined {
		const field = this.form.fields[index]!;
		if (!isReachable(field)) return undefined;
		const value = this.value(index);
		if (isBlank(value) && !this.#passed.has(index)) return undefined;
		return fieldError(field, value);
	}

	/** How many fields {@link error} flags, for the line above Submit. */
	errorCount(): number {
		let count = 0;
		for (let index = 0; index < this.form.fields.length; index += 1) if (this.error(index) !== undefined) count += 1;
		return count;
	}

	/**
	 * The reply as OMP's `HtmlFormModel.data()` builds it: hidden pairs first, then each named field
	 * that has a value (later fields of one name overwrite earlier ones; an empty choice is omitted,
	 * text is always sent). A null prototype keeps a control named `__proto__` an ordinary key.
	 */
	data(): HtmlFormData {
		const data: HtmlFormData = Object.create(null);
		for (const [name, value] of this.form.hidden) data[name] = value;
		this.form.fields.forEach((field, index) => {
			if (!field.name) return;
			const value = this.value(index);
			if (value !== undefined) data[field.name] = value;
		});
		return data;
	}

	/** Whether {@link data} fits the transport bound `MAX_FORM_DATA_BYTES` (measured by `asciiJsonText`). */
	fits(): boolean {
		return fitsFormData(this.data());
	}

	// ─── Changing ───────────────────────────────────────────────────────────

	#with(index: number, answer: FieldAnswer): FormState {
		const answers = [...this.#answers];
		answers[index] = answer;
		return new FormState(this.form, answers, this.#passed);
	}

	#choice(index: number): ChoiceField | undefined {
		const field = this.form.fields[index];
		return field?.kind === "choice" ? field : undefined;
	}

	/** Choose option `option` of a radio group or select (clearing "Other"); toggle it in a checkbox group. */
	pick(index: number, option: number): FormState {
		const field = this.#choice(index);
		const picked = field?.options[option];
		if (!field || !picked || picked.disabled) return this;
		const answer = this.#answers[index]!;
		if (!field.multi) return this.#with(index, { ...answer, checked: new Set([option]), otherChosen: false });
		const checked = new Set(answer.checked);
		if (!checked.delete(option)) checked.add(option);
		return this.#with(index, { ...answer, checked });
	}

	/** Choose (radio, unchecking the options) or check (checkbox group) the free-text answer. */
	chooseOther(index: number): FormState {
		const field = this.#choice(index);
		if (!field?.other) return this;
		const answer = this.#answers[index]!;
		return this.#with(index, field.multi ? { ...answer, otherChosen: true } : { ...answer, checked: new Set(), otherChosen: true });
	}

	/** Type into the "Other" box: non-blank text chooses it for a radio and checks it for a checkbox group. */
	typeOther(index: number, text: string): FormState {
		const field = this.#choice(index);
		if (!field?.other) return this;
		const answer = this.#answers[index]!;
		const typed = text.trim() !== "";
		if (field.multi) return this.#with(index, { ...answer, other: text, otherChosen: typed || answer.otherChosen });
		return this.#with(index, { ...answer, other: text, ...(typed ? { checked: new Set<number>(), otherChosen: true } : {}) });
	}

	/** Edit a text field's text. */
	setText(index: number, text: string): FormState {
		if (this.form.fields[index]?.kind !== "text") return this;
		return this.#with(index, { ...this.#answers[index]!, text });
	}

	// ─── Passing a field ────────────────────────────────────────────────────

	/** The user left field `index` (blur): an empty required answer is flagged from now on. */
	leave(index: number): FormState {
		if (this.#passed.has(index) || index < 0 || index >= this.form.fields.length) return this;
		return new FormState(this.form, this.#answers, new Set(this.#passed).add(index));
	}

	/** The user reached field `index` (focus): every earlier field counts as passed. */
	reach(index: number): FormState {
		const passed = new Set(this.#passed);
		for (let before = 0; before < Math.min(index, this.form.fields.length); before += 1) passed.add(before);
		return passed.size === this.#passed.size ? this : new FormState(this.form, this.#answers, passed);
	}

	/** The user reached Submit: every field counts as passed. */
	reachSubmit(): FormState {
		return this.reach(this.form.fields.length);
	}
}
