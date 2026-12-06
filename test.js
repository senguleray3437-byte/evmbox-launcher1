// Launcher'ın gerçek main.js kodunu Electron penceresi olmadan çalıştırır ve sonucu özetler.
const Module = require('module');
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

const WORK = path.join(process.cwd(), 'testroot');
const OUT = path.join(WORK, 'out');
fs.mkdirSync(OUT, { recursive: true });
const ROOT = path.join(WORK, '.evmbox');

const handlers = {};
const logLines = [];
let lastLabel = '';
let finalState = null;
let playTimer = null;
let timedOut = false;
let finish;
const done = new Promise(r => { finish = r; });

function killJava() {
  try { execSync('taskkill /F /IM java.exe /T', { stdio: 'ignore' }); } catch {}
}

function onEvent(ch, d) {
  if (ch === 'log') {
    logLines.push(String(d));
    console.log('[oyun] ' + d);
  } else if (ch === 'progress') {
    if (d.label !== lastLabel) { lastLabel = d.label; console.log('[adım] ' + d.label); }
  } else if (ch === 'state') {
    console.log('[durum] ' + JSON.stringify(d));
    if (d.state === 'playing' && !playTimer) playTimer = setTimeout(killJava, 90000);
    if (d.state === 'idle' || d.state === 'error') { finalState = d; finish(); }
  }
}

class FakeWindow {
  constructor() { this.webContents = { send: onEvent }; }
  loadFile() {}
  isDestroyed() { return false; }
}
const fakeElectron = {
  app: { getPath: () => WORK, whenReady: () => Promise.resolve(), on() {}, quit() {} },
  BrowserWindow: FakeWindow,
  ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
  shell: { openPath() {} },
  Menu: { setApplicationMenu() {} }
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return fakeElectron;
  return origLoad.call(this, request, ...rest);
};
require('./main.js');

const VERSION = '26.2';
const ex = p => fs.existsSync(p);
const ls = p => (ex(p) ? fs.readdirSync(p) : []);

(async () => {
  await new Promise(r => setTimeout(r, 300));
  setTimeout(() => { timedOut = true; killJava(); finish(); }, 12 * 60 * 1000);

  const init = await handlers.init();
  const versionListed = init.versions.includes(VERSION);
  console.log(`[test] sürüm listesinde ${VERSION}: ${versionListed}`);

  await handlers.launch(null, { mode: 'offline', username: 'TestBot', version: VERSION, ram: 3, mods: true });
  await done;
  if (playTimer) clearTimeout(playTimer);

  const game = path.join(ROOT, 'game');
  const versions = path.join(game, 'versions');
  const javaOk = ls(path.join(ROOT, 'runtime', 'jre-25')).length > 0;
  const fabricDirs = ls(versions).filter(n => n.startsWith('fabric-loader'));
  const mods = ls(path.join(game, 'mods')).filter(n => n.endsWith('.jar'));
  const gameJar = ex(path.join(versions, VERSION, `${VERSION}.jar`));
  const latest = path.join(game, 'logs', 'latest.log');
  const logText = ex(latest) ? fs.readFileSync(latest, 'utf8') : logLines.join('\n');
  const fabricLoaded = new RegExp(`Loading Minecraft ${VERSION.replace('.', '\\.')} with Fabric Loader`).test(logText);
  const loadingIdx = logText.search(/Loading \d+ mods?:/);
  const modBlock = loadingIdx >= 0 ? logText.slice(loadingIdx).split('\n').slice(0, 25).join('\n') : '(mod listesi logda bulunamadı)';
  const crashes = ls(path.join(game, 'crash-reports'));
  const tail = logText.split('\n').slice(-30).join('\n');

  const pass = versionListed && javaOk && fabricDirs.length > 0 && mods.length > 0 && gameJar && fabricLoaded;
  const mark = b => (b ? 'TAMAM' : 'HATA');
  const md = [
    `# Launcher testi: ${pass ? 'GEÇTİ' : 'KALDI'}`,
    '',
    `- ${mark(versionListed)}: Mojang sürüm listesinde ${VERSION} var`,
    `- ${mark(javaOk)}: Java 25 indi ve açıldı`,
    `- ${mark(gameJar)}: ${VERSION} oyun dosyaları indi`,
    `- ${mark(fabricDirs.length > 0)}: Fabric profili kuruldu (${fabricDirs.join(', ') || 'yok'})`,
    `- ${mark(mods.length > 0)}: ${mods.length} mod indi`,
    `- ${mark(fabricLoaded)}: Oyun Fabric ile başladı`,
    `- Oyun kapanış durumu: ${timedOut ? 'zaman aşımı' : JSON.stringify(finalState)}`,
    `- Çökme raporu: ${crashes.length ? crashes.join(', ') : 'yok'}`,
    '',
    '## İnen modlar',
    mods.map(m => '- ' + m).join('\n') || '(yok)',
    '',
    '## Fabric mod listesi (oyun logundan)',
    '```', modBlock, '```',
    '',
    '## Logun son satırları',
    '```', tail, '```',
    '',
    'Not: GitHub sunucusunda ekran kartı yok. Oyun Fabric ve modları yükledikten sonra grafik hatasıyla kapanabilir, bu beklenen durumdur.'
  ].join('\n');

  fs.writeFileSync(path.join(OUT, 'summary.md'), md);
  fs.writeFileSync(path.join(OUT, 'game-output.txt'), logLines.join('\n'));
  if (ex(latest)) fs.copyFileSync(latest, path.join(OUT, 'latest.log'));
  for (const c of crashes) fs.copyFileSync(path.join(game, 'crash-reports', c), path.join(OUT, c));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log('\n' + md);
  process.exit(pass ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
