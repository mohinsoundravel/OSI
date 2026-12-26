/** Headless Chrome discovery and a minimal DevTools protocol connection, shared by the browser scripts. */
import { spawn, spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { connectWebSocket } from '../poller/lib/ws.mjs';

/* ---------- Chrome discovery ---------- */

export async function findChrome(chrome) {
  const explicit = chrome || process.env.CHROME_PATH;
  if (explicit) return explicit;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const r = spawnSync('which', [name], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  /* Playwright's bundled Chromium, if present (development containers). */
  const pw = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  if (existsSync(pw)) {
    for (const dir of (await readdir(pw)).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const p = path.join(pw, dir, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  throw new Error('No Chrome or Chromium found; set CHROME_PATH.');
}

export async function launchChrome(chromePath, profileDir, extraFlags = []) {
  const flags = [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-extensions', '--disable-sync', '--mute-audio', '--hide-scrollbars',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
    '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, '--window-size=1440,900', ...extraFlags, 'about:blank'
  ];
  if (process.getuid && process.getuid() === 0) flags.unshift('--no-sandbox');
  const proc = spawn(chromePath, flags, { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`Chrome did not start: ${buf.slice(-500)}`)), 30000);
    proc.stderr.on('data', (chunk) => {
      buf += chunk;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}): ${buf.slice(-500)}`)); });
  });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  const conn = await connectWebSocket(wsUrl, {
    allowLoopback: true,
    maxBytes: 2 * 1024 * 1024 * 1024,
    onMessage: (text) => {
      const msg = JSON.parse(text);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data || ''}`.trim()));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of listeners) fn(msg);
      }
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    conn.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { proc, conn, send, listeners };
}
