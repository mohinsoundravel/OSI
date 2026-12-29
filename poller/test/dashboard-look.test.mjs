/* Readability of the dashboard's stylesheet: severity colours, text contrast and glass over bright imagery. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const css = await readFile(new URL('../../src/styles.css', import.meta.url), 'utf8');
const core = await readFile(new URL('../../src/app/core.js', import.meta.url), 'utf8');
const cssVar = (name) => new RegExp(`--${name}: ([^;]+);`).exec(css)[1];

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const luminance = (c) => {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
/** A glass colour, rgba(r, g, b, a), laid over an opaque backdrop. */
const glassOver = (name, backdrop) => {
  const [r, g, b, a] = cssVar(name).match(/[\d.]+/g).map(Number);
  return [r, g, b].map((v, i) => v * a + backdrop[i] * (1 - a));
};

test('scripts and stylesheet agree on the severity colours', () => {
  const line = /SEV_COLOR = \{([^}]+)\}/.exec(core)[1];
  const js = Object.fromEntries([...line.matchAll(/(\w+): '(#[0-9a-f]{6})'/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(js, Object.fromEntries(['low', 'medium', 'high', 'critical'].map((s) => [s, cssVar(s)])));
});

test('faint text and the unread count are readable (WCAG 4.5:1)', () => {
  const globe = rgb(cssVar('bg'));
  for (const glass of ['glass', 'glass-strong']) {
    assert.ok(contrast(rgb(cssVar('dim')), glassOver(glass, globe)) >= 4.5, `--dim on --${glass}`);
  }
  const badge = /\.badge \{[^}]*[; ]color: (#[0-9a-f]+)/.exec(css)[1];
  const ink = badge.length === 4 ? rgb(`#${[...badge.slice(1)].map((c) => c + c).join('')}`) : rgb(badge);
  assert.ok(contrast(ink, rgb(cssVar('critical'))) >= 4.5, `badge ${badge} on --critical`);
});

test('secondary text stays readable on glass over white imagery', () => {
  const filters = [...css.matchAll(/backdrop-filter: ([^;]+);/g)].map((m) => m[1]);
  assert.ok(filters.length > 10);
  for (const f of filters) {
    const dim = /brightness\(([\d.]+)\)/.exec(f);
    const white = Array(3).fill(255 * (dim ? Number(dim[1]) : 1));
    assert.ok(contrast(rgb(cssVar('muted')), glassOver('glass', white)) >= 4.5, `--muted on glass with ${f}`);
  }
});
