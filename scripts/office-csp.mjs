#!/usr/bin/env node
/**
 * The office page's Content-Security-Policy allows its inline scripts (the import map and the main
 * module) by hash, so editing either changes the hash it needs.
 *   node scripts/office-csp.mjs           exit 1 when the policy's hashes are not the page's
 *   node scripts/office-csp.mjs --write   put the page's hashes in the policy
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'office', 'index.html');
const RUNS = new Set(['', 'module', 'importmap', 'text/javascript', 'application/javascript']);

/* Hashes of the inline scripts the browser would run: no src, and a type it executes. */
export function scriptHashes(html) {
  const out = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1];
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = (/\btype\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] || '').trim().toLowerCase();
    if (RUNS.has(type)) out.push(`'sha256-${createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
  }
  return out;
}

const META = /(<meta http-equiv="Content-Security-Policy" content="[^"]*?script-src 'self')((?: 'sha256-[A-Za-z0-9+/=]+')*)(;)/;
export const policyHashes = (html) => (META.exec(html)?.[2] || '').trim().split(/\s+/).filter(Boolean);
export const withHashes = (html) => html.replace(META, (_, a, _old, c) => `${a}${scriptHashes(html).map((h) => ` ${h}`).join('')}${c}`);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const html = readFileSync(PAGE, 'utf8');
  if (!META.test(html)) { console.error('office/index.html: no CSP meta with script-src \'self\''); process.exit(1); }
  if (process.argv.includes('--write')) {
    writeFileSync(PAGE, withHashes(html));
    console.log(`office/index.html: script-src allows ${scriptHashes(html).length} inline scripts by hash`);
  } else if (String(policyHashes(html)) !== String(scriptHashes(html))) {
    console.error('office/index.html: the CSP hashes are not those of its inline scripts; run node scripts/office-csp.mjs --write');
    process.exit(1);
  } else console.log('office/index.html: CSP hashes match');
}
