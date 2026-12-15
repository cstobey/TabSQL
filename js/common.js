// Shared logic used by both the service worker (bg-db.js / bg-rules.js / bg-sync.js)
// and the sidebar (helpers.js). Add only code that has no DOM, Chrome API, or SQL dependency.

export function parseSearchTerms(q) {
  const terms = [];
  // field:"quoted value" | field:value | "quoted phrase" | bare. A quote left open runs to
  // the end of the string, as if closed there.
  const re = /(\w+):(?:"([^"]*)"?|(\S+))|"([^"]*)"?|(\S+)/gi;
  let m;
  while ((m = re.exec((q ?? ''))) !== null) {
    if (m[1])      terms.push({ field: m[1], value: m[2] ?? m[3] });
    else           terms.push({ field: null, value: m[4] ?? m[5] });
  }
  return terms;
}
