/**
 * SUP-4 — the scripts the meeting driver evaluates INSIDE the meeting page.
 *
 * Plain JavaScript source strings (this package compiles without the DOM
 * lib, and a string is exactly what Playwright's page.evaluate runs). Every
 * script is an expression over a JSON argument: the active selector set
 * (adapters/*.ts). Nothing here clicks or types — the driver does that with
 * real mouse / keyboard input at the coordinates `locate` returns — so a page
 * script can only READ the page.
 *
 * Selector syntax: CSS, plus `:has-text("…")` at the end of a selector (an
 * element whose visible text contains it, case-insensitive — the same meaning
 * as Playwright's) and `:scope` for selectors relative to an entry.
 */

/** Shared helpers, defined fresh inside each evaluation (no page globals are left behind). */
const LIB = String.raw`
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    if (!el || !el.getClientRects || el.getClientRects().length === 0) return false;
    const st = window.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || '1') > 0;
  };
  const parseSel = (sel) => {
    const m = String(sel).match(/^(.*?):has-text\((["'])([\s\S]*)\2\)\s*$/);
    return m ? { css: m[1] || '*', text: m[3].toLowerCase() } : { css: String(sel), text: null };
  };
  const all = (sel, root) => {
    const p = parseSel(sel);
    let list = [];
    try { list = Array.from((root || document).querySelectorAll(p.css)); } catch (e) { return []; }
    if (p.text !== null) list = list.filter((el) => norm(el.innerText || el.textContent).toLowerCase().includes(p.text));
    return list;
  };
  const first = (sels, root, needVisible = true) => {
    for (const sel of sels || []) {
      for (const el of all(sel, root)) if (!needVisible || visible(el)) return el;
    }
    return null;
  };
  const textOf = (el) => norm(el ? (el.innerText || el.textContent) : '');
  const bodyText = () => (document.body ? String(document.body.innerText || '') : '');
  const markerHit = (markers, body) => {
    for (const m of markers || []) {
      if (m.selector && first([m.selector], document)) return true;
      if (m.text) { try { if (new RegExp(m.text, 'i').test(body)) return true; } catch (e) { /* bad source */ } }
    }
    return false;
  };
  const firstNumber = (s) => { const m = String(s || '').match(/\d{1,5}/); return m ? Number(m[0]) : null; };
`;

/** Index of the first selector set whose fingerprint matches the page (-1 = none). */
export function pickSetScript(fingerprints: string[][]): string {
  return `(() => { ${LIB}
    const fps = ${JSON.stringify(fingerprints)};
    for (let i = 0; i < fps.length; i++) { if (first(fps[i], document)) return i; }
    return -1;
  })()`;
}

export interface ProbeResult {
  url: string;
  lobby: boolean;
  admitted: boolean;
  denied: boolean;
  ended: boolean;
  removed: boolean;
  signInRequired: boolean;
  hasNameInput: boolean;
  nameValue: string;
  hasJoin: boolean;
  hasContinueInBrowser: boolean;
  hasDismiss: boolean;
  micOn: boolean;
  cameraOn: boolean;
  captionsOn: boolean;
  chatOpen: boolean;
  participantCount: number | null;
}

/** What the page shows right now, against one selector set. */
export function probeScript(set: unknown): string {
  return `(() => { ${LIB}
    const s = ${JSON.stringify(set)};
    const body = bodyText();
    const nameEl = first(s.prejoin.nameInput, document);
    let count = null;
    const countEl = first(s.participants.count, document, false);
    if (countEl) {
      count = firstNumber(countEl.getAttribute('data-participant-count'))
        ?? firstNumber(countEl.getAttribute('data-count'))
        ?? firstNumber(textOf(countEl))
        ?? firstNumber(countEl.getAttribute('aria-label'));
    }
    return {
      url: String(location.href),
      lobby: markerHit(s.states.lobby, body),
      admitted: !!first(s.states.admitted, document),
      denied: markerHit(s.states.denied, body),
      ended: markerHit(s.states.ended, body),
      removed: markerHit(s.states.removed, body),
      signInRequired: markerHit(s.states.signInRequired, body),
      hasNameInput: !!nameEl,
      nameValue: nameEl ? String(nameEl.value || nameEl.textContent || '') : '',
      hasJoin: !!first(s.prejoin.join, document),
      hasContinueInBrowser: !!first(s.prejoin.continueInBrowser, document),
      hasDismiss: !!first(s.prejoin.dismiss, document),
      micOn: !!first(s.prejoin.micOff, document),
      cameraOn: !!first(s.prejoin.cameraOff, document),
      captionsOn: !!first(s.captions.region, document),
      chatOpen: !!first(s.chat.panel, document),
      participantCount: count,
    };
  })()`;
}

export interface LocateResult {
  selector: string;
  x: number;
  y: number;
}

/**
 * The first VISIBLE element any selector matches, scrolled into view, with the
 * centre of its box (where the driver clicks). null = none on the page.
 */
export function locateScript(selectors: string[]): string {
  return `(() => { ${LIB}
    const sels = ${JSON.stringify(selectors)};
    for (const sel of sels) {
      for (const el of all(sel, document)) {
        if (!visible(el)) continue;
        try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) { /* detached */ }
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        return { selector: sel, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
    }
    return null;
  })()`;
}

/** Focus the first visible element a selector list matches (an input or a contenteditable composer). */
export function focusScript(selectors: string[], clear: boolean): string {
  return `(() => { ${LIB}
    const el = first(${JSON.stringify(selectors)}, document);
    if (!el) return false;
    el.focus();
    if (${clear ? 'true' : 'false'}) {
      if ('value' in el) {
        const proto = Object.getPrototypeOf(el);
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, ''); else el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = '';
      }
    }
    return true;
  })()`;
}

/** Fallback when no keyboard is available: set an input's value the way a framework sees it. */
export function setValueScript(selectors: string[], value: string): string {
  return `(() => { ${LIB}
    const el = first(${JSON.stringify(selectors)}, document);
    if (!el) return false;
    const v = ${JSON.stringify(value)};
    el.focus();
    if ('value' in el) {
      const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      if (desc && desc.set) desc.set.call(el, v); else el.value = v;
    } else { el.textContent = v; }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;
}

/** Fallback click inside the page (when the driver has no mouse). */
export function clickScript(selectors: string[]): string {
  return `(() => { ${LIB}
    const el = first(${JSON.stringify(selectors)}, document);
    if (!el) return false;
    el.click();
    return true;
  })()`;
}

export interface ScrapedEntry {
  speaker: string | null;
  text: string;
}

/** The caption blocks visible now, oldest first: [{ speaker, text }]. */
export function captionsScript(set: unknown): string {
  return `(() => { ${LIB}
    const s = ${JSON.stringify(set)}.captions;
    const region = first(s.region, document, false);
    if (!region) return null;
    let entries = [];
    for (const sel of s.entry) { entries = all(sel, region); if (entries.length) break; }
    const active = textOf(first(s.activeSpeaker, document, false)) || null;
    const out = [];
    for (const e of entries.slice(-12)) {
      const spEl = first(s.speaker, e, false);
      const txEl = first(s.text, e, false);
      let speaker = spEl ? textOf(spEl) : null;
      let text = txEl ? textOf(txEl) : '';
      if (!txEl) {
        const lines = String(e.innerText || e.textContent || '').split('\\n').map(norm).filter(Boolean);
        if (speaker) text = lines.filter((l) => l !== speaker).join(' ');
        else if (lines.length >= 2) { speaker = lines[0]; text = lines.slice(1).join(' '); }
        else text = lines[0] || '';
      }
      if (!speaker && active) speaker = active;
      if (text) out.push({ speaker: speaker || null, text: text.slice(0, 4000) });
    }
    return out;
  })()`;
}

/** The chat messages visible in the open panel, oldest first: [{ sender, text }]. */
export function chatScript(set: unknown): string {
  return `(() => { ${LIB}
    const s = ${JSON.stringify(set)}.chat;
    const panel = first(s.panel, document, false);
    if (!panel) return null;
    let msgs = [];
    for (const sel of s.message) { msgs = all(sel, panel); if (msgs.length) break; }
    const out = [];
    for (const m of msgs.slice(-60)) {
      const sEl = first(s.sender, m, false);
      const bEl = first(s.body, m, false);
      let sender = sEl ? textOf(sEl) : null;
      let text = bEl ? textOf(bEl) : '';
      if (!bEl) {
        const lines = String(m.innerText || m.textContent || '').split('\\n').map(norm).filter(Boolean);
        if (sender) text = lines.filter((l) => l !== sender).join(' ');
        else text = lines.join(' ');
      }
      if (text) out.push({ sender: sender || null, text: text.slice(0, 4000) });
    }
    return out;
  })()`;
}

// ── Audio fallback (gated; off by default) ───────────────────────────────────

/**
 * Installed BEFORE the meeting page loads (context.addInitScript) and only
 * when the audio fallback is on. It wraps RTCPeerConnection so every REMOTE
 * audio track the meeting receives is mixed (Web Audio) into one stream. No
 * microphone is opened and nothing is recorded until the driver calls
 * `window.__digbyAudio.start(segmentMs)` — it does that only when captions
 * could not be turned on. Each segment is a standalone WebM/Opus file (the
 * recorder restarts per segment) so the speech-to-text server can decode it
 * on its own; `drain()` hands the finished segments (base64) to the driver.
 */
export const AUDIO_CAPTURE_INIT = String.raw`(() => {
  if (window.__digbyAudio) return;
  const state = { ctx: null, dest: null, tracks: new Set(), chunks: [], recorder: null, segmentMs: 15000, running: false, timer: null };
  const ensure = () => {
    if (!state.ctx) {
      try { state.ctx = new (window.AudioContext || window.webkitAudioContext)(); state.dest = state.ctx.createMediaStreamDestination(); } catch (e) { return false; }
    }
    return true;
  };
  const addTrack = (track) => {
    if (!track || track.kind !== 'audio' || state.tracks.has(track.id)) return;
    if (!ensure()) return;
    state.tracks.add(track.id);
    try { state.ctx.createMediaStreamSource(new MediaStream([track])).connect(state.dest); } catch (e) { /* ended track */ }
  };
  const Native = window.RTCPeerConnection;
  if (Native) {
    const Wrapped = function (...args) {
      const pc = new Native(...args);
      pc.addEventListener('track', (ev) => addTrack(ev.track));
      return pc;
    };
    Wrapped.prototype = Native.prototype;
    Object.setPrototypeOf(Wrapped, Native);
    window.RTCPeerConnection = Wrapped;
  }
  const record = () => {
    if (!state.running || !state.dest) return;
    let rec;
    try { rec = new MediaRecorder(state.dest.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 32000 }); } catch (e) { state.running = false; return; }
    const parts = [];
    const started = Date.now();
    rec.ondataavailable = (ev) => { if (ev.data && ev.data.size) parts.push(ev.data); };
    rec.onstop = () => {
      const blob = new Blob(parts, { type: 'audio/webm' });
      const ms = Date.now() - started;
      if (blob.size > 400) {
        const fr = new FileReader();
        fr.onload = () => { const b64 = String(fr.result).split(',')[1] || ''; if (b64) state.chunks.push({ mime: 'audio/webm', b64, ms, at: started }); while (state.chunks.length > 40) state.chunks.shift(); };
        fr.readAsDataURL(blob);
      }
      record();
    };
    state.recorder = rec;
    rec.start();
    state.timer = setTimeout(() => { try { rec.stop(); } catch (e) { /* stopped */ } }, state.segmentMs);
  };
  window.__digbyAudio = {
    tracks: () => state.tracks.size,
    start: (segmentMs) => {
      if (state.running) return true;
      if (!state.dest || state.tracks.size === 0) return false;
      state.segmentMs = Math.max(3000, Math.min(60000, Number(segmentMs) || 15000));
      state.running = true;
      try { if (state.ctx.state === 'suspended') state.ctx.resume(); } catch (e) { /* ignore */ }
      record();
      return true;
    },
    stop: () => { state.running = false; if (state.timer) clearTimeout(state.timer); try { if (state.recorder && state.recorder.state !== 'inactive') state.recorder.stop(); } catch (e) { /* ignore */ } },
    drain: () => state.chunks.splice(0, state.chunks.length),
  };
})();`;

export const AUDIO_STATUS_SCRIPT = `(() => (window.__digbyAudio ? { tracks: window.__digbyAudio.tracks() } : null))()`;
export const AUDIO_DRAIN_SCRIPT = `(() => (window.__digbyAudio ? window.__digbyAudio.drain() : []))()`;
export const audioStartScript = (segmentMs: number) => `(() => (window.__digbyAudio ? window.__digbyAudio.start(${Math.floor(segmentMs)}) : false))()`;
export const AUDIO_STOP_SCRIPT = `(() => { if (window.__digbyAudio) window.__digbyAudio.stop(); return true; })()`;
