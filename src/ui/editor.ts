/** The input line as plain data, so it can be tested without a terminal. */
export interface Editor { text: string; cursor: number }
export const EMPTY: Editor = { text: "", cursor: 0 };

const segmenter = new Intl.Segmenter();
const lastLength = (s: string) => [...segmenter.segment(s)].at(-1)?.segment.length ?? 0;
const firstLength = (s: string) => segmenter.segment(s)[Symbol.iterator]().next().value?.segment.length ?? 0;

export const insert = ({ text, cursor }: Editor, s: string): Editor => ({
  text: text.slice(0, cursor) + s + text.slice(cursor),
  cursor: cursor + s.length,
});
export const left = (e: Editor): Editor => ({ ...e, cursor: e.cursor - lastLength(e.text.slice(0, e.cursor)) });
export const right = (e: Editor): Editor => ({ ...e, cursor: e.cursor + firstLength(e.text.slice(e.cursor)) });
export const home = (e: Editor): Editor => ({ ...e, cursor: e.text.lastIndexOf("\n", e.cursor - 1) + 1 });
export const end = (e: Editor): Editor => {
  const next = e.text.indexOf("\n", e.cursor);
  return { ...e, cursor: next < 0 ? e.text.length : next };
};
const removeBack = (e: Editor, to: number): Editor => ({ text: e.text.slice(0, to) + e.text.slice(e.cursor), cursor: to });
export const backspace = (e: Editor): Editor => removeBack(e, left(e).cursor);
export const deleteWord = (e: Editor): Editor => removeBack(e, e.text.slice(0, e.cursor).replace(/\S*\s*$/, "").length);
export const deleteToStart = (e: Editor): Editor => removeBack(e, home(e).cursor);

export interface Completion { kind: "file" | "command"; query: string; start: number }
/** What the text before the cursor could be completed to: an @file or a /command. */
export function completionAt({ text, cursor }: Editor): Completion | undefined {
  const before = text.slice(0, cursor);
  if (/^\/\w*$/.test(before)) return { kind: "command", query: before, start: 0 };
  const match = /(?:^|\s)@(\S*)$/.exec(before);
  return match ? { kind: "file", query: match[1]!, start: cursor - match[1]!.length } : undefined;
}
export const complete = (e: Editor, c: Completion, value: string): Editor => {
  const rest = e.text.slice(e.cursor);
  const inserted = c.kind === "file" && !rest.startsWith(" ") ? `${value} ` : value;
  return { text: e.text.slice(0, c.start) + inserted + rest, cursor: c.start + inserted.length };
};
