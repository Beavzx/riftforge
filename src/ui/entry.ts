// Browser entry point for dist/app.js.
import { boot } from './main';
import { downloadsApi } from './save-file';
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => boot()); else boot();
// ask for the host's downloads capability now, so a save click doesn't wait for it
void downloadsApi();
