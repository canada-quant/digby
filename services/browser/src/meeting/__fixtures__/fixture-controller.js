/*
 * SUP-4 test fixtures — the shared controller behind meet.html, zoom.html,
 * teams.html and meet-legacy.html. Each page lays out its client's DOM (the
 * selectors in src/meeting/adapters/*.ts) and calls __fxSetup(map) with its
 * element ids and how it renders a caption block or a chat message.
 *
 * The page behaves like the client as far as the driver can tell: a launcher,
 * a pre-join screen with a name box, mic / camera toggles and a join button;
 * a lobby; the call with a captions toggle (a button or a menu), a chat panel
 * with a composer, a participant count and a leave button; end screens.
 *
 * Tests drive the far side through window.__fx: admit(), deny(), end(),
 * remove(), caption(speaker, text[, newBlock]), chat(sender, text),
 * setCount(n); and read what the guest did from __fx.log.
 *
 * window.__FX_CONFIG (injected by the test's route handler):
 *   admit: 'auto' | 'manual' | 'deny'   (default 'auto')
 *   admitAfterMs: number                (default 200)
 *   signIn: boolean                     (show the sign-in-only page)
 *   launcher: boolean                   (Teams: start on the launcher)
 *   count: number                       (initial participant count, default 3)
 */
(function () {
  window.__fxSetup = function (map) {
    const cfg = Object.assign({ admit: 'auto', admitAfterMs: 200, signIn: false, launcher: false, count: 3 }, window.__FX_CONFIG || {});
    const $ = (id) => (id ? document.getElementById(id) : null);
    const show = (id, on) => { const el = $(id); if (el) el.classList.toggle('hidden', !on); };
    const fx = { log: [], phase: '', count: cfg.count, sent: [] };
    window.__fx = fx;
    const PHASES = ['launcher', 'prejoin', 'lobby', 'call', 'end', 'signin'];
    fx.go = (phase, endText) => {
      fx.phase = phase;
      for (const p of PHASES) show(map.phases[p], p === phase);
      if (phase === 'end' && map.endText) $(map.endText).textContent = endText || map.texts.ended;
    };
    fx.admit = () => { if (fx.phase === 'lobby') fx.go('call'); };
    fx.deny = () => fx.go('end', map.texts.denied);
    fx.end = () => fx.go('end', map.texts.ended);
    fx.remove = () => fx.go('end', map.texts.removed);
    fx.setCount = (n) => { fx.count = n; if (map.renderCount) map.renderCount($(map.count), n); };
    fx.caption = (speaker, text, newBlock) => {
      const region = $(map.captions);
      const last = region.lastElementChild;
      if (!newBlock && last && last.getAttribute('data-fx-speaker') === speaker) {
        map.updateCaption(last, text);
      } else {
        const el = map.renderCaption(speaker, text);
        el.setAttribute('data-fx-speaker', speaker);
        region.appendChild(el);
        while (region.children.length > 4) region.removeChild(region.firstElementChild);
      }
      if (map.activeSpeaker) $(map.activeSpeaker).textContent = speaker;
    };
    fx.chat = (sender, text) => { $(map.msgs).appendChild(map.renderMessage(sender, text)); };

    // ── wire the client's controls ─────────────────────────────────────────
    const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
    on(map.launcherBtn, () => { fx.log.push('continue_in_browser'); fx.go('prejoin'); });
    on(map.dismiss, () => { fx.log.push('dismissed'); show(map.dismissWrap, false); });
    on(map.mic, () => { fx.log.push('mic_off'); map.toggleOff($(map.mic), 'mic'); });
    on(map.cam, () => { fx.log.push('camera_off'); map.toggleOff($(map.cam), 'cam'); });
    on(map.join, () => {
      const name = $(map.name) ? String($(map.name).value || $(map.name).textContent || '') : '';
      fx.log.push('join:' + name);
      if (cfg.admit === 'deny') { fx.go('lobby'); setTimeout(fx.deny, cfg.admitAfterMs); return; }
      fx.go('lobby');
      if (cfg.admit === 'auto') setTimeout(fx.admit, cfg.admitAfterMs);
    });
    on(map.cc, () => {
      fx.log.push('captions_click');
      if (map.ccMenu) { show(map.ccMenu, true); return; }
      show(map.captions, true);
      fx.log.push('captions_on');
    });
    on(map.ccMenuItem, () => { show(map.ccMenu, false); show(map.captions, true); fx.log.push('captions_on'); });
    on(map.more, () => { fx.log.push('more'); show(map.moreMenu, true); });
    on(map.moreItem, () => { fx.log.push('more_item'); show(map.moreSub, true); });
    on(map.moreSubItem, () => { show(map.moreMenu, false); show(map.moreSub, false); show(map.captions, true); fx.log.push('captions_on'); });
    on(map.chatBtn, () => { fx.log.push('chat_open'); show(map.chatPanel, true); });
    const sendChat = () => {
      const input = $(map.chatInput);
      const text = String(('value' in input ? input.value : input.textContent) || '').trim();
      if (!text) return;
      fx.sent.push(text);
      fx.log.push('sent:' + text);
      $(map.msgs).appendChild(map.renderMessage(map.selfName || 'You', text));
      if ('value' in input) input.value = ''; else input.textContent = '';
    };
    on(map.send, sendChat);
    const input = $(map.chatInput);
    if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } });
    on(map.leave, () => {
      fx.log.push('leave');
      if (map.leaveConfirm) { show(map.leaveConfirmWrap, true); return; }
      fx.go('end', map.texts.left);
    });
    on(map.leaveConfirm, () => { fx.log.push('leave_confirm'); fx.go('end', map.texts.left); });

    // No captions offered (the audio-fallback test): the captions controls are gone.
    if (cfg.noCaptions) for (const id of [map.cc, map.more]) { const el = $(id); if (el) el.remove(); }

    // A REMOTE audio track, like a meeting's: a loopback peer connection
    // carrying a 440 Hz tone. Made with the page's RTCPeerConnection, so the
    // audio-capture init script (when installed) sees the receiving side.
    fx.startLoopback = async () => {
      const ctx = new AudioContext();
      try { await ctx.resume(); } catch (e) { /* autoplay policy */ }
      const osc = ctx.createOscillator();
      osc.frequency.value = 440;
      const dst = ctx.createMediaStreamDestination();
      osc.connect(dst);
      osc.start();
      const pc1 = new RTCPeerConnection();
      const pc2 = new RTCPeerConnection();
      pc1.onicecandidate = (e) => { if (e.candidate) pc2.addIceCandidate(e.candidate); };
      pc2.onicecandidate = (e) => { if (e.candidate) pc1.addIceCandidate(e.candidate); };
      pc2.ontrack = (e) => { const a = new Audio(); a.srcObject = new MediaStream([e.track]); a.muted = true; a.play().catch(() => {}); };
      dst.stream.getTracks().forEach((t) => pc1.addTrack(t, dst.stream));
      const offer = await pc1.createOffer();
      await pc1.setLocalDescription(offer);
      await pc2.setRemoteDescription(offer);
      const answer = await pc2.createAnswer();
      await pc2.setLocalDescription(answer);
      await pc1.setRemoteDescription(answer);
      fx.log.push('loopback_ready');
    };

    fx.setCount(cfg.count);
    fx.go(cfg.signIn ? 'signin' : cfg.launcher ? 'launcher' : 'prejoin');
  };
})();
