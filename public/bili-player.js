// bili-player.js - plays bilibili.tv inside the watch page.
// Offers the same methods as the YouTube player, so the sync code can treat both alike.
// Control goes through the Sharink browser extension (extension/bili-embed.js). Without it the
// video still shows, but `controlled` stays false and people line up the time by hand.
(() => {
  const ORIGIN = 'https://www.bilibili.tv';

  // opts: frame, getTarget() -> {playing, pos}, onStateChange(e), onControl(bool), onBlocked()
  window.createBiliPlayer = (opts) => {
    const frame = opts.frame;
    let id = null;            // "video/123" or "play/1/2"
    let last = null;          // latest report from the extension
    let settled = false;      // has the freshly loaded video been moved to the room's position?
    let settleUntil = 0;
    let emitted = -1;
    let controlled = false;
    let reloads = [];

    const send = (cmd, value) => {
      if (frame.contentWindow) frame.contentWindow.postMessage({ sharink: 'bili-cmd', cmd, value }, ORIGIN);
    };

    function open(videoId) {
      id = videoId.replace(/^bili:/, '');
      last = null;
      settled = false;
      emitted = -1;
      if (controlled) { controlled = false; opts.onControl(false); }
      frame.src = `${ORIGIN}/id/${id}`;
    }

    // Bilibili auto-plays other videos after the end; is the frame still on ours?
    const onOurVideo = (path) => new RegExp(`/${id}(?:[/-]|$)`).test(path || '');

    function settle() {
      const target = opts.getTarget();
      settled = true;
      settleUntil = performance.now() + 1500;
      send('seek', target.pos);
      send(target.playing ? 'play' : 'pause');
      last = { ...last, cur: target.pos, at: performance.now() };
    }

    window.addEventListener('message', (e) => {
      if (!id || e.origin !== ORIGIN || e.source !== frame.contentWindow) return;
      const d = e.data;
      if (!d || d.sharink !== 'bili') return;

      if (!onOurVideo(d.path)) {
        const now = Date.now();
        reloads = reloads.filter(t => now - t < 20000);
        if (settled && reloads.length < 3) {
          reloads.push(now);
          open('bili:' + id);
        }
        return;
      }
      if (!controlled) { controlled = true; opts.onControl(true); }
      if (d.type === 'blocked') { opts.onBlocked(); return; }
      if (d.type !== 'state') return;

      last = { ...d, at: performance.now() };
      if (d.st === -1) { settled = false; return; }
      if (!settled) { settle(); return; }
      if (performance.now() < settleUntil) return;
      if (d.st !== emitted) {
        emitted = d.st;
        opts.onStateChange({ data: d.st });
      }
    });

    const seek = (sec) => {
      send('seek', sec);
      if (last) last = { ...last, cur: sec, at: performance.now() };
    };

    return {
      get controlled() { return controlled; },
      loadVideoById: ({ videoId }) => open(videoId),
      cueVideoById: ({ videoId }) => open(videoId),
      playVideo: () => { if (settled) send('play'); },
      pauseVideo: () => { if (settled) send('pause'); },
      seekTo: (sec) => { if (settled) seek(sec); },
      stopVideo: () => { id = null; last = null; settled = false; controlled = false; frame.removeAttribute('src'); frame.src = 'about:blank'; },
      getPlayerState: () => (settled && last ? last.st : -1),
      getCurrentTime: () => {
        if (!settled || !last) return 0;
        // Reports come twice a second: fill in the time between them
        const since = Math.min(2.5, (performance.now() - last.at) / 1000);
        return last.cur + (last.st === 1 ? since * (last.rate || 1) : 0);
      },
      getPlaybackRate: () => (last && last.rate) || 1,
      getVolume: () => (last ? last.volume : 100),
      isMuted: () => !!(last && last.muted),
      setVolume: (v) => send('volume', v)
    };
  };
})();
