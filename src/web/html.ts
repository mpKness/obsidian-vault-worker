// A tiny HTML template tag: every interpolated value is escaped unless it is
// already Html.

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

export class Html {
  constructor(readonly text: string) {}
  toString() {
    return this.text;
  }
}

/** Mark a string as safe HTML. Only for output of the markdown renderer or of `html`. */
export const raw = (s: string) => new Html(s);

type Value = Html | string | number | null | undefined | false | Value[];

function str(v: Value): string {
  if (v === null || v === undefined || v === false) return "";
  if (Array.isArray(v)) return v.map(str).join("");
  return v instanceof Html ? v.text : esc(String(v));
}

export function html(parts: TemplateStringsArray, ...values: Value[]): Html {
  return new Html(parts.reduce((out, p, i) => out + str(values[i - 1]) + p));
}
