// link-card.js - builds the card for a shared page (website and extension).
// DOM nodes only, no HTML strings: titles, names and addresses come from other people.
(() => {
  const web = (u) => /^https:\/\//i.test(String(u || ''));

  function parse(raw) {
    const s = String(raw || '').trim();
    try { return new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : 'https://' + s); } catch (e) { return null; }
  }

  function youtubeId(u) {
    if (!u) return '';
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    const id = host === 'youtu.be' ? u.pathname.slice(1)
      : host === 'youtube.com' ? (u.searchParams.get('v') || (u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/) || [])[1]) : '';
    return /^[\w-]{11}$/.test(id || '') ? id : '';
  }

  function when(t) {
    const d = new Date(t || Date.now());
    const time = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
    if (days <= 0) return time;
    return days === 1 ? `kemarin ${time}` : d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function image(cls, src, onFail) {
    const img = el('img', cls);
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => { img.remove(); if (onFail) onFail(); });
    img.src = src;
    return img;
  }

  // link: { url, title, desc, icon, image, sender, timestamp }; opts: { href: bool, big: bool, meta: string }
  function linkCard(link, opts = {}) {
    const u = parse(link.url);
    const isWeb = !!u && /^https?:$/.test(u.protocol);
    const site = u ? (u.hostname.replace(/^www\./, '') || u.protocol.replace(':', '')) : 'link';
    const icon = web(link.icon) || /^data:image\//.test(link.icon || '') ? link.icon : '';
    const yt = youtubeId(u);
    const shot = yt ? `https://i.ytimg.com/vi/${yt}/mqdefault.jpg` : web(link.image) ? link.image : '';

    const card = el(opts.href && isWeb ? 'a' : 'div', 'card-link' + (opts.big ? ' big' : ''));
    if (opts.href && isWeb) {
      card.href = u.href;
      card.target = '_blank';
      card.rel = 'noopener noreferrer';
    }

    const pic = el('span', 'card-pic');
    const letter = () => pic.append(el('span', 'letter', (site[0] || '?').toUpperCase()));
    if (icon) pic.append(image('big-icon', icon, letter)); else letter();
    if (shot) pic.append(image('shot', shot));

    const body = el('span', 'card-body');
    const clean = String(link.title || '').replace(/^\(\d+\) /, '').replace(/ - YouTube$/, '');
    const title = clean && clean !== link.url ? clean : (u ? (site + (u.pathname === '/' ? '' : u.pathname)) : link.url);
    body.append(el('span', 'card-title', title));
    if (link.desc) body.append(el('span', 'card-desc', link.desc));
    const row = el('span', 'card-site');
    if (icon) row.append(image('', icon));
    row.append(el('span', 'site', site));
    const meta = opts.meta !== undefined ? opts.meta : `${Array.from(link.sender || 'Pasangan').slice(0, 16).join('')}, ${when(link.timestamp)}`;
    if (meta) row.append(el('span', 'when', meta));
    body.append(row);

    card.append(pic, body);
    if (opts.href && isWeb) card.append(el('span', 'card-open', 'Buka'));
    if (u) card.title = u.href;
    return card;
  }

  window.SharinkCard = { linkCard, when, youtubeId, parse };
})();
