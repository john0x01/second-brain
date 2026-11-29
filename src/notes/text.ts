import { UserError } from "./paths";

/** Target size of a search chunk, in characters. Both indexes store the same chunks. */
export const CHUNK_SIZE = 1200;

/**
 * Splits a note into chunks for indexing: whole paragraphs packed up to `size`, so a chunk rarely
 * cuts a thought in half. A paragraph longer than `size` is cut at the limit.
 */
export function chunk(text: string, size = CHUNK_SIZE): string[] {
  const out: string[] = [];
  let current = "";
  const flush = () => {
    if (current.trim()) out.push(current.trim());
    current = "";
  };
  for (const paragraph of text.split(/\n{2,}/)) {
    const p = paragraph.trim();
    if (!p) continue;
    if (current && current.length + p.length + 2 > size) flush();
    if (p.length > size) {
      flush();
      for (let i = 0; i < p.length; i += size) out.push(p.slice(i, i + size));
      continue;
    }
    current = current ? `${current}\n\n${p}` : p;
  }
  flush();
  return out;
}

/** Replaces the one occurrence of `oldText`. Refuses when it is absent or ambiguous. */
export function replaceOnce(content: string, oldText: string, newText: string): string {
  if (!oldText) throw new UserError("old_text is empty.");
  const first = content.indexOf(oldText);
  if (first === -1) throw new UserError("old_text was not found in the note. Read the note again and copy the passage exactly.");
  if (content.indexOf(oldText, first + 1) !== -1) throw new UserError("old_text appears more than once. Include more surrounding text so it matches one place.");
  return content.slice(0, first) + newText + content.slice(first + oldText.length);
}
