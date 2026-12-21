import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripHeroPreload } from './route-preload.mjs';

const source = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const tags = source.split('\n').filter(line => line.includes('href="/src/assets/hero-bg'));
const preserved = '<meta name="robots" content="noindex"><link rel="preload" as="image" href="/track.webp">';
const extras = `<link rel="modulepreload" data-home-only crossorigin href="/home.js"><link rel="preload" data-home-only as="style" media='(width > 640px)' href="/home.css">`;
for (const hashed of [false, true]) {
  const links = tags.join('\n');
  const html = (hashed ? links.replaceAll('/src/assets/', '/assets/').replaceAll('.webp', '-abcd.webp') : links) + extras + preserved;
  test(`home preserves all responsive preloads (hashed=${hashed})`, () => {
    assert.equal(tags.length, 3);
    for (const route of ['/', '/homepage-prototype']) assert.equal(stripHeroPreload(html, route), html);
  });
  test(`public, private and fallback routes lose whole tags only (hashed=${hashed})`, () => {
    for (const route of ['/calendar', '/auth', null]) {
      const once = stripHeroPreload(html, route);
      assert.equal(once, preserved);
      assert.equal(stripHeroPreload(once, route), once);
    }
  });
}
