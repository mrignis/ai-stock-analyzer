// Builds ./site — the static website the worker serves (wrangler.toml [assets]).
//   site/            ← web/ (the finance website: index.html, app.js, app.css)
//   site/fonts, icon ← shared with the extension
//   site/app/        ← the extension popup itself, with web-shim.js providing the
//                      chrome.* APIs it uses — portfolio, alerts, compare, chat…
// Run: node .github/build-web.mjs   (the deploy workflow runs it before wrangler)
import { cpSync, rmSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, 'site');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

for (const f of readdirSync(resolve(root, 'web'))) {
  if (f === 'web-shim.js') continue;
  cpSync(resolve(root, 'web', f), resolve(out, f), { recursive: true });
}
cpSync(resolve(root, 'fonts'), resolve(out, 'fonts'), { recursive: true });
cpSync(resolve(root, 'icons/icon128.png'), resolve(out, 'icon128.png'));

// Full extension UI at /app/
const app = resolve(out, 'app');
mkdirSync(app, { recursive: true });
const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
let html = readFileSync(resolve(root, 'popup.html'), 'utf8');
const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map(m => m[1]);
for (const s of scripts) cpSync(resolve(root, s), resolve(app, s));
cpSync(resolve(root, 'web/web-shim.js'), resolve(app, 'web-shim.js'));
cpSync(resolve(root, 'fonts'), resolve(app, 'fonts'), { recursive: true });
html = html
  .replace('<meta charset="UTF-8"/>', '<meta charset="UTF-8"/>\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<link rel="icon" href="/icon128.png">')
  .replace(`<script src="${scripts[0]}"></script>`,
    `<script>window.__APP_VERSION__=${JSON.stringify(manifest.version + ' web')}</script>\n<script src="web-shim.js"></script>\n<script src="${scripts[0]}"></script>`);
writeFileSync(resolve(app, 'index.html'), html);
console.log('site built:', out);
