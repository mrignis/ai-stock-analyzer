// Builds ./site — the static website the worker serves (wrangler.toml [assets]).
//   site/            ← web/ (the finance website: index.html, app.js, app.css)
//   site/fonts, icon ← shared with the extension
// Run: node .github/build-web.mjs   (the deploy workflow runs it before wrangler)
import { cpSync, rmSync, mkdirSync, readdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, 'site');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

for (const f of readdirSync(resolve(root, 'web'))) {
  cpSync(resolve(root, 'web', f), resolve(out, f), { recursive: true });
}
cpSync(resolve(root, 'fonts'), resolve(out, 'fonts'), { recursive: true });
cpSync(resolve(root, 'icons/icon128.png'), resolve(out, 'icon128.png'));

console.log('site built:', out);
