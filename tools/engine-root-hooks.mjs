// The resolve hook tools/engine-root.mjs registers (it runs on Node's loader thread; see that file).
let from = '', to = '', dirs = [];

export function initialize(data) { ({ from, to, dirs } = data); }

export async function resolve(specifier, context, nextResolve) {
  const r = await nextResolve(specifier, context);
  if (from && r.url.startsWith(from)) {
    const rest = r.url.slice(from.length);
    if (dirs.some(d => rest.startsWith(d))) return { ...r, url: to + rest };
  }
  return r;
}
