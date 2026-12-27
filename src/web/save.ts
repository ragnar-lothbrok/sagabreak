/** A file name for the saga in the box, made from its name. Only plain letters, digits and dashes survive. */
export function fileName(sagaName: string): string {
  const slug = sagaName.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${slug || 'saga'}.yaml`;
}

/** The name the text gives itself, read without checking the rest of the file, so a half-written saga can still be saved. */
export function nameIn(text: string): string {
  const m = /^name:[ \t]*(.+)$/m.exec(text);
  return m ? m[1]!.replace(/\s+#.*$/, '').replace(/^["']|["']$/g, '').trim() : '';
}
