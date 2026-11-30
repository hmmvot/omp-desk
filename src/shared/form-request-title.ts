/**
 * The one line that stands for a `form` request wherever a pending dialog needs a title: OMP's `form` frame carries
 * none (`{id, method: "form", html, timeout?}`) and the host does not parse the form's HTML. Shared so the dialog path
 * (`chat/model.ts`) and the native-activity notice (`wire/native-activity.ts`) say the same sentence.
 */
export const FORM_REQUEST_TITLE = "OMP asks you to fill in a form";
