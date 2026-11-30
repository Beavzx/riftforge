// Saving files (game logs, game records) from the page.
// The artifact host blocks downloads the page starts itself (<a download>, blob links). It offers a `downloads`
// capability instead: claude.use('downloads').save({ filename, data }) shows the viewer a confirmation and saves the
// file. The artifact must declare it (capabilities: { downloads: true }, set in the claude.ai chat).
// Outside the artifact (a local static server, the Playwright tests) there is no window.claude, so an ordinary
// <a download> link is used. If neither works, the text is shown in a dialog with a Copy button.
import { h } from './dom';
import { modal, toast } from './overlay';

interface DownloadsApi { save(r: { filename: string; data: string | Blob }): Promise<{ status: string }> }
type ClaudeGlobal = { use?: (name: string) => Promise<unknown> };

let api: Promise<DownloadsApi | null> | null = null;
/** The downloads namespace, or null where this view can't save files. Ask early (claude.use resolves later, never
 *  during the page's first script run); the answer is memoised. */
export function downloadsApi(): Promise<DownloadsApi | null> {
  if (!api) {
    const c = (globalThis as { claude?: ClaudeGlobal }).claude;
    api = c?.use
      ? Promise.race([
          c.use('downloads').then(x => (x && typeof (x as DownloadsApi).save === 'function' ? x as DownloadsApi : null), () => null),
          new Promise<null>(r => setTimeout(() => r(null), 10000)),
        ])
      : Promise.resolve(null);
  }
  return api;
}

/** Tests only: forget the memoised namespace. */
export function resetDownloadsApi() { api = null; }

export type SaveOutcome = 'saved' | 'declined' | 'failed';

function anchorDownload(filename: string, data: string, mime: string): boolean {
  try {
    const url = URL.createObjectURL(new Blob([data], { type: mime }));
    const a = document.createElement('a'); a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 2000);
    return true;
  } catch { return false; }
}

/** Save a text file. 'declined' = the viewer said no to the host's confirmation; 'failed' = this view can't save. */
export async function saveFile(filename: string, data: string, mime = 'text/plain'): Promise<SaveOutcome> {
  const dl = await downloadsApi();
  if (dl) {
    try { await dl.save({ filename, data }); return 'saved'; }
    catch (e) { return (e as { code?: string })?.code === 'declined' ? 'declined' : 'failed'; }
  }
  // inside the artifact without the capability, a blob link does nothing: report failure so the text is shown
  if ((globalThis as { claude?: unknown }).claude) return 'failed';
  return anchorDownload(filename, data, mime) ? 'saved' : 'failed';
}

/** Save a file; if the page can't, show the text with a Copy button instead. */
export async function saveOrShow(filename: string, data: string, opts: { title?: string; note?: string; mime?: string } = {}): Promise<SaveOutcome> {
  const r = await saveFile(filename, data, opts.mime);
  if (r === 'saved') toast(`Saved ${filename}`);
  else if (r === 'failed') {
    const ta = h('textarea', { readonly: true, rows: 8, style: { width: '100%', fontFamily: 'monospace', fontSize: '11px' } }) as HTMLTextAreaElement;
    ta.value = data;
    modal(opts.title ?? 'Copy this text', h('div', { class: 'col' },
      h('p', null, `${opts.note ? opts.note + ' ' : ''}This view can't save files, so copy the text below into a file named ${filename}.`), ta),
      [{ label: 'Copy', primary: true, onClick: () => { navigator.clipboard?.writeText(data).then(() => toast('Copied'), () => { ta.select(); }); return false; } }, { label: 'Close' }]);
  }
  return r;
}
