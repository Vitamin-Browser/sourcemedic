const STORAGE_KEY = 'memos.search-syntax';
/** Device preference for a new empty search; active queries retain their syntax. */
export function readSearchSyntax() {
  try { return globalThis.localStorage.getItem(STORAGE_KEY) === 'cel' ? 'cel' : 'text'; }
  catch { return 'text'; }
}
export function writeSearchSyntax(mode) {
  if (mode !== 'text' && mode !== 'cel') return;
  try { globalThis.localStorage.setItem(STORAGE_KEY, mode); } catch {}
}
