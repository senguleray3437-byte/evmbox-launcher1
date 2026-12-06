const { app, BrowserWindow, ipcMain, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const AdmZip = require('adm-zip');
const { Client, Authenticator } = require('minecraft-launcher-core');

// ---- Sunucu ayarı: değiştirmek istersen sadece burayı düzenle ----
const SERVER = {
  name: 'Evmbox',
  host: 'evmbox.aternos.me',
  port: 25565,
  defaultVersion: '26.2'
};
// -------------------------------------------------------------------

const ROOT = path.join(app.getPath('appData'), '.evmbox');
const SETTINGS_FILE = path.join(ROOT, 'launcher-settings.json');
const DEFAULTS = { mode: 'offline', username: '', version: SERVER.defaultVersion, ram: 3, mods: true };

let win;
let busy = false;

function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; }
  catch { return { ...DEFAULTS }; }
}
function saveSettings(s) {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2));
}
function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 940, height: 680, resizable: false, backgroundColor: '#100e10', icon: path.join(__dirname, 'icon.ico'),
    title: 'Evmbox Launcher',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  win.loadFile('index.html');
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

// ---------- Java ----------
function javaFor(v) {
  const m = String(v).match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return 17;
  const a = +m[1], b = +m[2], c = +(m[3] || 0);
  if (a >= 26) return 25;
  if (a === 1) {
    if (b <= 16) return 8;
    if (b < 20 || (b === 20 && c < 5)) return 17;
    return 21;
  }
  return 21;
}
function findJava(dir) {
  if (!fs.existsSync(dir)) return null;
  for (const e of fs.readdirSync(dir)) {
    const p = path.join(dir, e, 'bin', 'java.exe');
    if (fs.existsSync(p)) return p;
  }
  return null;
}
async function ensureJava(major) {
  const dir = path.join(ROOT, 'runtime', 'jre-' + major);
  const found = findJava(dir);
  if (found) return found;
  fs.mkdirSync(dir, { recursive: true });
  const url = `https://api.adoptium.net/v3/binary/latest/${major}/ga/windows/x64/jre/hotspot/normal/eclipse`;
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Java ${major} indirilemedi (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const chunks = [];
  let got = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    send('progress', { label: `Java ${major} indiriliyor (sadece ilk seferde)`, pct: total ? got / total : null });
  }
  send('progress', { label: 'Java kuruluyor', pct: null });
  new AdmZip(Buffer.concat(chunks)).extractAllTo(dir, true);
  const j = findJava(dir);
  if (!j) throw new Error('Java kurulumu tamamlanamadı');
  return j;
}

// ---------- Giriş ----------
async function microsoftLogin() {
  const m = await import('msmc');
  const Auth = m.Auth || (m.default && m.default.Auth);
  if (!Auth) throw new Error('Microsoft girişi yüklenemedi');
  const authManager = new Auth('select_account');
  const xbox = await authManager.launch('electron');
  const mc = await xbox.getMinecraft();
  return mc.mclc();
}


// ---------- Fabric + optimizasyon modları ----------
const UA = { 'User-Agent': 'Evmbox/EvmboxLauncher/1.0 (evmbox.aternos.me)' };
// Modrinth proje adları. Listeyi buradan değiştirebilirsin.
const MODS = ['fabric-api', 'sodium', 'lithium', 'immediatelyfast', 'scalablelux', 'entityculling', 'ferrite-core'];

function fabricOk(v) {
  const m = String(v).match(/^(\d+)\.(\d+)/);
  if (!m) return false;
  const a = +m[1], b = +m[2];
  return a >= 26 || (a === 1 && b >= 16);
}
async function getJson(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`${url} (HTTP ${r.status})`);
  return r.json();
}
async function installFabric(gameRoot, mcVersion) {
  const loaders = await getJson(`https://meta.fabricmc.net/v2/versions/loader/${mcVersion}`);
  if (!loaders.length) throw new Error(`Fabric henüz ${mcVersion} sürümünü desteklemiyor`);
  const pick = loaders.find(l => l.loader && l.loader.stable) || loaders[0];
  const profile = await getJson(`https://meta.fabricmc.net/v2/versions/loader/${mcVersion}/${pick.loader.version}/profile/json`);
  const dir = path.join(gameRoot, 'versions', profile.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, profile.id + '.json'), JSON.stringify(profile));
  return profile.id;
}
async function installMods(gameRoot, mcVersion) {
  const modsDir = path.join(gameRoot, 'mods');
  fs.mkdirSync(modsDir, { recursive: true });
  const manifestFile = path.join(ROOT, 'managed-mods.json');
  let old = {};
  try { old = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch {}
  const now = {};
  let i = 0;
  for (const slug of MODS) {
    i++;
    send('progress', { label: `Modlar indiriliyor (${i}/${MODS.length}): ${slug}`, pct: i / MODS.length });
    try {
      const q = `https://api.modrinth.com/v2/project/${slug}/version?loaders=${encodeURIComponent('["fabric"]')}&game_versions=${encodeURIComponent(JSON.stringify([mcVersion]))}`;
      const vers = await getJson(q);
      const v = vers.find(x => x.version_type === 'release') || vers.find(x => x.version_type === 'beta') || vers[0];
      if (!v) { send('log', `${slug}: ${mcVersion} için sürüm yok, atlandı`); continue; }
      const f = v.files.find(x => x.primary) || v.files[0];
      const dest = path.join(modsDir, f.filename);
      if (!fs.existsSync(dest)) {
        const r = await fetch(f.url, { headers: UA });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
      }
      now[slug] = f.filename;
    } catch (e) {
      send('log', `${slug}: kurulamadı (${e.message})`);
    }
  }
  for (const [slug, file] of Object.entries(old)) {
    if (now[slug] !== file) { try { fs.unlinkSync(path.join(modsDir, file)); } catch {} }
  }
  fs.writeFileSync(manifestFile, JSON.stringify(now));
  return Object.keys(now).length;
}

// ---------- IPC ----------
ipcMain.handle('init', async () => {
  let versions = [];
  try {
    const r = await fetch('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
    const j = await r.json();
    versions = j.versions.filter(v => v.type === 'release').map(v => v.id);
  } catch {
    versions = ['1.21.1', '1.20.4', '1.19.4', '1.18.2', '1.16.5', '1.12.2', '1.8.9'];
  }
  return { server: SERVER, settings: loadSettings(), versions };
});

ipcMain.handle('save', (_e, s) => { saveSettings({ ...loadSettings(), ...s }); return true; });

ipcMain.handle('status', async () => {
  try {
    const r = await fetch(`https://api.mcsrvstat.us/3/${SERVER.host}`, { headers: { 'User-Agent': 'EvmboxLauncher/1.0' } });
    const j = await r.json();
    return { online: !!j.online, players: j.players ? j.players.online : 0, max: j.players ? j.players.max : 0 };
  } catch {
    return { online: null };
  }
});

ipcMain.handle('open-folder', () => { fs.mkdirSync(ROOT, { recursive: true }); shell.openPath(ROOT); });

ipcMain.handle('launch', async (_e, s) => {
  if (busy) return;
  busy = true;
  try {
    saveSettings({ ...loadSettings(), ...s });
    let auth;
    if (s.mode === 'microsoft') {
      send('progress', { label: 'Microsoft girişi bekleniyor', pct: null });
      auth = await microsoftLogin();
    } else {
      auth = Authenticator.getAuth(s.username);
    }

    const javaPath = await ensureJava(javaFor(s.version));

    const gameRoot = path.join(ROOT, 'game');
    let custom = null;
    if (s.mods) {
      if (fabricOk(s.version)) {
        send('progress', { label: 'Fabric kuruluyor', pct: null });
        custom = await installFabric(gameRoot, s.version);
        const n = await installMods(gameRoot, s.version);
        send('log', `${n} optimizasyon modu hazır`);
      } else {
        send('log', 'Bu sürüm Fabric desteklemiyor, modsuz açılıyor');
      }
    }

    const launcher = new Client();
    let started = false;
    launcher.on('debug', m => send('log', String(m)));
    launcher.on('data', m => {
      send('log', String(m).trimEnd());
      if (!started) { started = true; send('state', { state: 'playing' }); }
    });
    launcher.on('progress', e => {
      if (e && e.total) send('progress', { label: 'Oyun dosyaları indiriliyor', pct: e.task / e.total });
    });
    launcher.on('close', code => { busy = false; send('state', { state: 'idle', code }); });

    send('progress', { label: 'Oyun hazırlanıyor', pct: null });
    const proc = await launcher.launch({
      authorization: auth,
      root: gameRoot,
      javaPath,
      version: custom ? { number: s.version, type: 'release', custom } : { number: s.version, type: 'release' },
      memory: { max: `${Math.max(1, Math.min(16, s.ram))}G`, min: '1G' },
      server: { host: SERVER.host, port: String(SERVER.port) }
    });
    if (!proc) throw new Error('Oyun başlatılamadı. Kayıt bölümüne bak.');
  } catch (err) {
    busy = false;
    send('state', { state: 'error', message: err && err.message ? err.message : String(err) });
  }
});
