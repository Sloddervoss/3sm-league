import {readFileSync as read} from 'node:fs';
const file=p=>read(new URL(p,import.meta.url));
let page=file('page.html').toString();
const assets={FONT:['public/fonts/rajdhani-700-latin.woff2','font/woff2'],PHOTO:['src/assets/hero-bg-desktop.webp','image/webp'],LOGO:['public/auth-templates/3sm-logo-email-v2.png','image/png']};
for(const [key,[path,type]] of Object.entries(assets)) page=page.replaceAll(key,()=>`data:${type};base64,${file('../../'+path).toString('base64')}`);
process.stdout.write(file('worker.mjs').toString().replace('/*EMBED*/""',()=>JSON.stringify(page)));
