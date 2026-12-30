// extension/update.js - one-click update for the unpacked extension.
// Downloads the official zip, writes its files into the extension's own folder (which the
// user picks once), then reloads the extension. The source is fixed on purpose: it must not
// follow the "server URL" setting, because whatever it serves becomes extension code.
const SITE = 'https://sharink.vercel.app';
const $ = (id) => document.getElementById(id);
const current = chrome.runtime.getManifest().version;

// ---------- Remember the chosen folder ----------
function db() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('sharink-update', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function kv(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const r = fn(d.transaction('kv', mode).objectStore('kv'));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

// ---------- Minimal zip reader ----------
async function unzip(buf) {
  const v = new DataView(buf);
  let end = buf.byteLength - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('File update rusak');
  const count = v.getUint16(end + 10, true);
  let p = v.getUint32(end + 16, true);
  const files = [];
  for (let i = 0; i < count; i++) {
    const method = v.getUint16(p + 10, true);
    const packed = v.getUint32(p + 20, true);
    const size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const at = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(new Uint8Array(buf, p + 46, nameLen));
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    if (name.endsWith('/')) continue;
    if (!/^[\w-][\w.-]*(\/[\w-][\w.-]*)*$/.test(name)) throw new Error('Nama file tidak wajar: ' + name);
    const start = at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true);
    let data = new Uint8Array(buf, start, packed);
    if (method === 8) {
      data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    } else if (method !== 0) throw new Error('File update tidak bisa dibaca');
    if (data.length !== size) throw new Error('File update rusak: ' + name);
    files.push({ name, data });
  }
  return files;
}

async function readManifest(dir) {
  try {
    const f = await (await dir.getFileHandle('manifest.json')).getFile();
    return JSON.parse(await f.text());
  } catch (e) { return null; }
}

async function pickFolder() {
  let dir = await kv('readonly', s => s.get('dir')).catch(() => null);
  if (dir && await dir.requestPermission({ mode: 'readwrite' }) !== 'granted') throw new Error('Izin mengedit folder belum diberikan.');
  if (dir && !await readManifest(dir)) dir = null; // folder was moved or deleted
  if (!dir) dir = await showDirectoryPicker({ id: 'sharink', mode: 'readwrite' });
  const m = await readManifest(dir);
  if (!m || !/^Sharink/.test(m.name || '')) throw new Error('Itu bukan folder ekstensi Sharink. Pilih folder yang berisi manifest.json Sharink.');
  if (m.version !== current) throw new Error(`Folder itu berisi versi ${m.version}, bukan yang sedang dipakai browser (${current}). Pilih folder yang dipakai browser.`);
  await kv('readwrite', s => s.put(dir, 'dir'));
  return dir;
}

async function write(dir, { name, data }) {
  const parts = name.split('/');
  const file = parts.pop();
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
  const w = await (await dir.getFileHandle(file, { create: true })).createWritable();
  await w.write(data);
  await w.close();
}

async function update() {
  $('go').disabled = true;
  try {
    const dir = await pickFolder();
    $('status').textContent = '⏬ Mengunduh…';
    const res = await fetch(`${SITE}/sharink-extension.zip?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('Unduhan gagal. Coba lagi nanti.');
    const files = await unzip(await res.arrayBuffer());
    const manifest = files.find(f => f.name === 'manifest.json');
    if (!manifest) throw new Error('File update tidak lengkap');
    JSON.parse(new TextDecoder().decode(manifest.data));
    $('status').textContent = '✍️ Memasang…';
    for (const f of files) if (f !== manifest) await write(dir, f);
    await write(dir, manifest); // last: a half-finished update keeps the old version number
    $('status').textContent = '✅ Selesai! Ekstensi dimuat ulang. Muat ulang juga tab Bilibili yang terbuka.';
    setTimeout(() => chrome.runtime.reload(), 1500);
  } catch (e) {
    $('status').textContent = e.name === 'AbortError' ? 'Dibatalkan.' : '⚠️ ' + e.message;
    $('go').disabled = false;
  }
}

(async () => {
  if (!window.showDirectoryPicker) {
    $('versions').textContent = 'Browser ini tidak mendukung update otomatis (misalnya Brave). Unduh ulang ekstensi dari ' + SITE;
    return;
  }
  try {
    const { version } = await (await fetch(`${SITE}/extension.json?t=${Date.now()}`, { cache: 'no-store' })).json();
    const newer = version.localeCompare(current, undefined, { numeric: true }) > 0;
    $('versions').textContent = newer ? `Versi baru ${version} tersedia. Versi kamu ${current}.` : `Kamu sudah memakai versi terbaru (${current}).`;
    $('go').textContent = newer ? 'Update sekarang' : 'Pasang ulang';
    $('go').disabled = false;
    $('firstTime').hidden = !!await kv('readonly', s => s.get('dir')).catch(() => null);
  } catch (e) {
    $('versions').textContent = '⚠️ Tidak bisa memeriksa versi terbaru. Cek koneksi internet.';
  }
  $('go').addEventListener('click', update);
})();
