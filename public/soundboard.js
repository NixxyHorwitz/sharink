// soundboard.js - sound engine for "Nonton Bareng"
// Recorded sounds come from Wikimedia Commons (public domain / CC0, credited below).
// Cartoon effects are synthesised with Web Audio, so they need no download and no licence.
(() => {
  const COMMONS = 'https://upload.wikimedia.org/wikipedia/commons/transcoded/';

  // id, emoji, label, and either a Commons file (src + credit) or a synth recipe name
  const SOUNDS = [
    { id: 'clap', emoji: '👏', label: 'Tepuk tangan', src: COMMONS + '1/1b/Clapping_hurray_%28cropped%29.oga/Clapping_hurray_%28cropped%29.oga.mp3', maxSec: 4.5,
      credit: { title: 'Clapping hurray (cropped)', author: 'Starlite', license: 'Public domain', url: 'https://commons.wikimedia.org/wiki/File:Clapping_hurray_(cropped).oga' } },
    { id: 'ooh', emoji: '😮', label: 'Ooh-ahh', src: COMMONS + '0/0f/Ohhh_ahhh.ogg/Ohhh_ahhh.ogg.mp3',
      credit: { title: 'Ohhh ahhh', author: 'starlite', license: 'Public domain', url: 'https://commons.wikimedia.org/wiki/File:Ohhh_ahhh.ogg' } },
    { id: 'drumroll', emoji: '🥁', label: 'Drum roll', src: COMMONS + 'c/c4/Drum_Roll_Intro.ogg/Drum_Roll_Intro.ogg.mp3',
      credit: { title: 'Drum Roll Intro', author: 'Iwan Sounds and DIY', license: 'CC0', url: 'https://commons.wikimedia.org/wiki/File:Drum_Roll_Intro.ogg' } },
    { id: 'whistle', emoji: '😏', label: 'Suit-suit', src: COMMONS + 'a/ab/Wolf_whistle.ogg/Wolf_whistle.ogg.mp3',
      credit: { title: 'Wolf whistle', author: 'Wikimedia Commons user', license: 'Public domain', url: 'https://commons.wikimedia.org/wiki/File:Wolf_whistle.ogg' } },
    { id: 'kiss', emoji: '💋', label: 'Muach', src: COMMONS + 'd/d7/Kiss_Pop.ogg/Kiss_Pop.ogg.mp3',
      credit: { title: 'Kiss Pop', author: 'Nathan Smith', license: 'Public domain', url: 'https://commons.wikimedia.org/wiki/File:Kiss_Pop.ogg' } },
    { id: 'crickets', emoji: '🦗', label: 'Krik krik', src: COMMONS + 'a/a2/Jer-Cricket.ogg/Jer-Cricket.ogg.mp3', repeat: 3, gap: 0.55,
      credit: { title: 'Jer-Cricket', author: 'Man vyi', license: 'Public domain', url: 'https://commons.wikimedia.org/wiki/File:Jer-Cricket.ogg' } },
    { id: 'rimshot', emoji: '😂', label: 'Ba dum tss', synth: 'rimshot' },
    { id: 'boing', emoji: '🤸', label: 'Boing', synth: 'boing' },
    { id: 'sadtrombone', emoji: '😢', label: 'Wah wah wah', synth: 'sadtrombone' },
    { id: 'airhorn', emoji: '📯', label: 'Terompet', synth: 'airhorn' },
    { id: 'tada', emoji: '🎉', label: 'Tada!', synth: 'tada' },
    { id: 'heartbeat', emoji: '💓', label: 'Deg-degan', synth: 'heartbeat' }
  ];
  const byId = Object.fromEntries(SOUNDS.map(s => [s.id, s]));

  // Synthesised stand-ins for recordings that fail to load
  const FALLBACK = { clap: 'clapSynth', ooh: 'oohSynth', drumroll: 'drumrollSynth', whistle: 'whistleSynth', kiss: 'kissSynth', crickets: 'cricketsSynth' };

  let ctx = null;
  let master = null;
  let volume = 0.8;
  let muted = false;
  const buffers = {};      // id -> AudioBuffer
  const loading = {};      // id -> Promise
  let preloadStarted = false;

  try {
    const v = parseFloat(localStorage.getItem('sharink_sb_volume'));
    if (Number.isFinite(v)) volume = Math.min(1, Math.max(0, v));
    muted = localStorage.getItem('sharink_sb_muted') === '1';
  } catch (e) { /* ignore */ }

  function ensureCtx() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = muted ? 0 : volume;
      master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }

  // Call from any user gesture so later remote sounds are allowed to play
  function unlock() {
    const c = ensureCtx();
    if (c && c.state === 'suspended') c.resume().catch(() => {});
  }

  function isLocked() {
    return !ctx || ctx.state !== 'running';
  }

  async function load(id) {
    const s = byId[id];
    if (!s || !s.src || buffers[id]) return buffers[id];
    if (loading[id]) return loading[id];
    loading[id] = (async () => {
      const c = ensureCtx();
      const res = await fetch(s.src, { mode: 'cors' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.arrayBuffer();
      const buf = await new Promise((resolve, reject) => {
        const p = c.decodeAudioData(data, resolve, reject);
        if (p && p.then) p.then(resolve, reject);
      });
      buffers[id] = buf;
      return buf;
    })().catch((e) => {
      delete loading[id];
      throw e;
    });
    return loading[id];
  }

  // Load recordings one at a time (gentle on Wikimedia's rate limits)
  async function preload() {
    if (preloadStarted) return;
    preloadStarted = true;
    for (const s of SOUNDS) {
      if (!s.src) continue;
      try { await load(s.id); } catch (e) { /* fallback synth will be used */ }
      await new Promise(r => setTimeout(r, 250));
    }
  }

  function setVolume(v) {
    volume = Math.min(1, Math.max(0, v));
    try { localStorage.setItem('sharink_sb_volume', String(volume)); } catch (e) { /* ignore */ }
    if (master && !muted) master.gain.setTargetAtTime(volume, ctx.currentTime, 0.02);
  }

  function setMuted(m) {
    muted = !!m;
    try { localStorage.setItem('sharink_sb_muted', muted ? '1' : '0'); } catch (e) { /* ignore */ }
    if (master) master.gain.setTargetAtTime(muted ? 0 : volume, ctx.currentTime, 0.02);
  }

  // ---------- synth helpers ----------
  function env(gainNode, t, attack, peak, decay, sustainTo = 0.0001) {
    const g = gainNode.gain;
    g.setValueAtTime(0.0001, t);
    g.exponentialRampToValueAtTime(peak, t + attack);
    g.exponentialRampToValueAtTime(sustainTo, t + attack + decay);
  }

  function osc(type, freq, t, dur, peak, out, opts = {}) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (opts.to) o.frequency.exponentialRampToValueAtTime(opts.to, t + (opts.glide || dur));
    if (opts.detune) o.detune.value = opts.detune;
    env(g, t, opts.attack || 0.005, peak, dur);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + dur + 0.05);
    return o;
  }

  function noise(t, dur, peak, out, filterType, freq, q = 1) {
    const len = Math.max(1, Math.floor(ctx.sampleRate * (dur + 0.05)));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const f = ctx.createBiquadFilter();
    f.type = filterType;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    env(g, t, 0.003, peak, dur);
    src.connect(f).connect(g).connect(out);
    src.start(t);
    src.stop(t + dur + 0.05);
  }

  function tom(t, out, f0 = 190, peak = 0.9) {
    osc('sine', f0, t, 0.22, peak, out, { to: f0 * 0.45, glide: 0.2 });
    noise(t, 0.05, 0.25, out, 'bandpass', 1800, 0.8);
  }

  function brass(freqs, t, dur, peak, out, { vibrato = 0, cutoff = 1600 } = {}) {
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.setValueAtTime(cutoff * 0.5, t);
    f.frequency.linearRampToValueAtTime(cutoff, t + 0.06);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.04);
    g.gain.setValueAtTime(peak, t + Math.max(0.05, dur - 0.08));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    f.connect(g).connect(out);
    freqs.forEach((fr, i) => {
      const o = ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(fr, t);
      o.detune.value = (i % 2 ? 6 : -6);
      if (vibrato) {
        const lfo = ctx.createOscillator();
        const lg = ctx.createGain();
        lfo.frequency.value = 5.5;
        lg.gain.value = vibrato;
        lfo.connect(lg).connect(o.frequency);
        lfo.start(t);
        lfo.stop(t + dur + 0.05);
      }
      o.connect(f);
      o.start(t);
      o.stop(t + dur + 0.05);
    });
  }

  const SYNTH = {
    rimshot(t, out) {
      tom(t, out, 210);
      tom(t + 0.17, out, 150);
      noise(t + 0.42, 1.1, 0.5, out, 'highpass', 6500, 0.7); // cymbal
      noise(t + 0.42, 0.25, 0.3, out, 'bandpass', 3500, 1.5);
      return 1.6;
    },
    boing(t, out) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      const lfo = ctx.createOscillator();
      const lg = ctx.createGain();
      o.type = 'triangle';
      o.frequency.setValueAtTime(140, t);
      o.frequency.exponentialRampToValueAtTime(420, t + 0.12);
      o.frequency.exponentialRampToValueAtTime(260, t + 0.7);
      lfo.frequency.setValueAtTime(22, t);
      lfo.frequency.linearRampToValueAtTime(9, t + 0.7);
      lg.gain.setValueAtTime(90, t);
      lg.gain.exponentialRampToValueAtTime(4, t + 0.75);
      lfo.connect(lg).connect(o.frequency);
      env(g, t, 0.01, 0.7, 0.75);
      o.connect(g).connect(out);
      o.start(t); lfo.start(t);
      o.stop(t + 0.85); lfo.stop(t + 0.85);
      return 0.9;
    },
    sadtrombone(t, out) {
      const notes = [[233.1, 0.38], [220, 0.38], [207.7, 0.38], [196, 1.25]];
      let at = t;
      notes.forEach(([f, d], i) => {
        brass([f, f / 2], at, d, 0.32, out, { vibrato: i === 3 ? 6 : 0, cutoff: 1100 });
        at += d + 0.04;
      });
      return at - t + 0.1;
    },
    airhorn(t, out) {
      const blast = (at, dur) => brass([466, 470, 233, 699], at, dur, 0.26, out, { cutoff: 3200 });
      blast(t, 0.22);
      blast(t + 0.3, 0.22);
      blast(t + 0.6, 0.75);
      return 1.45;
    },
    tada(t, out) {
      brass([523.3], t, 0.12, 0.3, out, { cutoff: 2400 });
      brass([659.3], t + 0.13, 0.12, 0.3, out, { cutoff: 2400 });
      brass([523.3, 659.3, 784, 1046.5], t + 0.28, 1.1, 0.26, out, { vibrato: 3, cutoff: 2600 });
      noise(t + 0.28, 0.9, 0.12, out, 'highpass', 7000, 0.7);
      return 1.5;
    },
    heartbeat(t, out) {
      for (let i = 0; i < 3; i++) {
        const at = t + i * 0.78;
        osc('sine', 70, at, 0.16, 0.95, out, { to: 42, glide: 0.14 });
        osc('sine', 62, at + 0.22, 0.14, 0.7, out, { to: 40, glide: 0.12 });
      }
      return 2.4;
    },
    // ---- stand-ins used only if a recording could not load ----
    clapSynth(t, out) {
      for (let i = 0; i < 26; i++) {
        noise(t + i * 0.09 + Math.random() * 0.05, 0.06, 0.35 + Math.random() * 0.2, out, 'bandpass', 1300 + Math.random() * 900, 1.2);
      }
      return 2.8;
    },
    oohSynth(t, out) {
      brass([220, 277, 330], t, 1.4, 0.18, out, { vibrato: 4, cutoff: 700 });
      return 1.5;
    },
    drumrollSynth(t, out) {
      for (let i = 0; i < 40; i++) noise(t + i * 0.055, 0.05, 0.15 + i * 0.008, out, 'bandpass', 1900, 0.9);
      tom(t + 2.25, out, 120, 1);
      noise(t + 2.25, 1, 0.45, out, 'highpass', 6500, 0.7);
      return 3.3;
    },
    whistleSynth(t, out) {
      osc('sine', 1200, t, 0.35, 0.35, out, { to: 2600, glide: 0.3 });
      osc('sine', 2400, t + 0.45, 0.6, 0.35, out, { to: 1100, glide: 0.55 });
      return 1.1;
    },
    kissSynth(t, out) {
      osc('sine', 900, t, 0.08, 0.6, out, { to: 2200, glide: 0.06 });
      noise(t, 0.05, 0.3, out, 'bandpass', 3000, 2);
      return 0.3;
    },
    cricketsSynth(t, out) {
      for (let r = 0; r < 3; r++) {
        for (let i = 0; i < 4; i++) osc('sine', 4300, t + r * 0.6 + i * 0.045, 0.03, 0.18, out);
      }
      return 1.9;
    }
  };

  // Plays a sound. Returns its approximate duration in seconds (0 if it could not play).
  async function play(id) {
    const s = byId[id];
    const c = ensureCtx();
    if (!s || !c) return 0;
    const out = ctx.createGain();
    out.gain.value = 1;
    out.connect(master);
    const t = c.currentTime + 0.02;

    if (s.synth) return SYNTH[s.synth](t, out);

    let buf = buffers[id];
    if (!buf) {
      try {
        buf = await Promise.race([load(id), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 2500))]);
      } catch (e) {
        return SYNTH[FALLBACK[id]](c.currentTime + 0.02, out);
      }
    }
    const reps = s.repeat || 1;
    let at = c.currentTime + 0.02;
    let total = 0;
    for (let i = 0; i < reps; i++) {
      const src = c.createBufferSource();
      src.buffer = buf;
      const g = c.createGain();
      src.connect(g).connect(out);
      const len = Math.min(buf.duration, s.maxSec || buf.duration);
      if (s.maxSec && buf.duration > s.maxSec) {
        g.gain.setValueAtTime(1, at + len - 0.6);
        g.gain.linearRampToValueAtTime(0.0001, at + len);
      }
      src.start(at, 0, len);
      at += len + (s.gap || 0);
      total += len + (s.gap || 0);
    }
    return total;
  }

  window.SharinkSound = { SOUNDS, byId, play, preload, unlock, isLocked, setVolume, setMuted, get volume() { return volume; }, get muted() { return muted; } };
})();
