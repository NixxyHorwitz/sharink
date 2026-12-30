// extension/bili-embed.js - lets the Sharink watch page drive a bilibili.tv video.
// bilibili.tv has no embed API, so this runs inside the bilibili.tv frame and relays
// play / pause / seek between Bilibili's own <video> element and the Sharink page.
// It does nothing at all unless the page is framed directly by Sharink.
(() => {
  const ALLOWED = ['https://sharink.vercel.app', 'http://localhost:3000'];
  if (window.top === window || window.parent !== window.top) return;
  const parentOrigin = location.ancestorOrigins && location.ancestorOrigins[0];
  if (!ALLOWED.includes(parentOrigin)) return;

  const VERSION = chrome.runtime.getManifest().version;
  let video = null;
  let lastState = -1;

  // Let Bilibili's player fill the frame instead of showing the whole page around it
  const style = document.createElement('style');
  style.textContent = `
    html, body { overflow: hidden !important; background: #000 !important; }
    .bstar-player { position: fixed !important; inset: 0 !important; width: 100vw !important;
      height: 100vh !important; max-width: none !important; padding: 0 !important; margin: 0 !important;
      z-index: 2147483000 !important; background: #000 !important; }
    .bstar-player__main { position: absolute !important; inset: 0 !important;
      width: 100% !important; height: 100% !important; }
  `;
  (document.head || document.documentElement).appendChild(style);

  const post = (msg) => window.parent.postMessage({ sharink: 'bili', version: VERSION, path: location.pathname, ...msg }, parentOrigin);

  // Same numbers as the YouTube player: 0 ended, 1 playing, 2 paused, 3 buffering, -1 not ready
  function stateOf(v) {
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return -1;
    if (v.ended) return 0;
    if (v.paused) return 2;
    return v.seeking || v.readyState < 3 ? 3 : 1;
  }

  function report() {
    const st = stateOf(video);
    lastState = st;
    post({
      type: 'state', st,
      cur: video ? video.currentTime : 0,
      dur: video && Number.isFinite(video.duration) ? video.duration : 0,
      rate: video ? video.playbackRate : 1,
      volume: video ? Math.round(video.volume * 100) : 100,
      muted: !!(video && video.muted)
    });
  }

  function attach() {
    // The main video is the biggest one on the page (previews are small). It can still be
    // 0x0 while the browser is blocking autoplay, so size only decides between candidates.
    let best = null;
    let area = -1;
    document.querySelectorAll('video').forEach((v) => {
      const r = v.getBoundingClientRect();
      if (r.width * r.height > area) { area = r.width * r.height; best = v; }
    });
    if (best === video) return;
    if (!best) { video = null; return; }
    video = best;
    ['play', 'playing', 'pause', 'seeking', 'seeked', 'waiting', 'ended', 'loadedmetadata', 'ratechange', 'volumechange']
      .forEach((ev) => best.addEventListener(ev, () => { if (best === video) report(); }));
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || e.origin !== parentOrigin) return;
    const d = e.data;
    if (!d || d.sharink !== 'bili-cmd' || !video) return;
    const n = Number(d.value);
    if (d.cmd === 'play') {
      const p = video.play();
      if (p && p.catch) p.catch((err) => { if (err && err.name === 'NotAllowedError') post({ type: 'blocked' }); });
    } else if (d.cmd === 'pause') {
      video.pause();
    } else if (d.cmd === 'seek' && Number.isFinite(n)) {
      const max = Number.isFinite(video.duration) ? Math.max(0, video.duration - 0.2) : n;
      video.currentTime = Math.min(Math.max(0, n), max);
    } else if (d.cmd === 'volume' && Number.isFinite(n)) {
      video.volume = Math.min(1, Math.max(0, n / 100));
    }
    report();
  });

  setInterval(() => { attach(); report(); }, 500);
  attach();
  report();
})();
