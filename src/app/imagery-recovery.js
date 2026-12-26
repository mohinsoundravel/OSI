/** Getting imagery back after the fallback to the offline map. No DOM, so node can test it. */

const DELAYS_MIN = [1, 3, 10, 15];
const PROBE_TIMEOUT_MS = 15000;

export function errorClass(err) {
  if (err.name === 'TimeoutError') return 'timeout';
  return /^HTTP \d+$|^not an image$/.test(err.message) ? err.message : 'network error';
}

/* no-store keeps both the browser cache and the service worker from answering for the network. */
export async function probeTile(url, fetchFn = fetch) {
  const res = await fetchFn(url, {
    cache: 'no-store', mode: 'cors', credentials: 'omit', referrerPolicy: 'strict-origin-when-cross-origin',
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!(await res.blob()).type.startsWith('image/')) throw new Error('not an image');
}

export function imageryRecovery({ probe, onRestore, onChange = () => {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null;
  let attempt = 0;
  let said = false;
  let probing = false;

  const stop = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const schedule = () => {
    stop();
    timer = setTimer(() => {
      timer = null;
      attempt++;
      self.retry();
    }, DELAYS_MIN[Math.min(attempt, DELAYS_MIN.length - 1)] * 60000);
  };
  const note = (message) => {
    self.last = { message, at: Date.now() };
    onChange();
  };

  const self = {
    down: false,
    last: null,
    /** Call on fallback. True when this is news, false when tiles are flapping. */
    failed(message) {
      self.down = true;
      note(message);
      schedule();
      const news = !said;
      said = true;
      return news;
    },
    async retry() {
      if (!self.down || probing) return;
      probing = true;
      try {
        await probe();
        /* The style may have been changed by hand while the probe ran. */
        if (!self.down) return;
        self.cancel();
        onRestore();
      } catch (err) {
        if (!self.down) return;
        note(errorClass(err));
        /* A failed manual retry leaves the running timer alone. */
        if (timer === null) schedule();
      } finally {
        probing = false;
      }
    },
    cancel() {
      self.down = false;
      stop();
      onChange();
    },
    /** A real tile loaded: the next outage starts from the shortest wait. */
    healthy() {
      attempt = 0;
      said = false;
    }
  };
  return self;
}
