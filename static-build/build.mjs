// WAKKU HOME 정적 빌드
//   1) content/(Decap CMS가 쓰는 Markdown·YAML)을 읽어 content.json으로 정리
//   2) 원본 PHP 코드로 SQLite DB를 만들고 채움 (import.php)
//   3) 원본 사이트를 PHP 내장 서버로 띄우고, 헤드리스 브라우저로 모든 화면을 돌며 API(GET) 응답을 기록
//   4) PHP 없이 돌아가는 _site/ 폴더를 조립 (화면 HTML + api/static/*.json + 이미지·스크립트)
// 화면 코드(게시판·스킨·테마)는 원본 그대로 쓰고, assets/static-api.js가 API 요청을 미리 만든 JSON으로 바꿔 줘요.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import matter from 'gray-matter';
import yaml from 'js-yaml';
import { marked } from 'marked';
import { chromium } from 'playwright';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const WORK = path.join(HERE, '.work');
const OUT = path.resolve(process.env.OUT || path.join(ROOT, '_site'));
const PORT = +(process.env.PORT || 8765);
const BASE = `http://127.0.0.1:${PORT}`;
const PHP = process.env.PHP || 'php';
// 사이트 주소: SITE_URL 환경 변수 → GitHub Actions의 저장소 이름으로 계산 (아이디.github.io 또는 아이디.github.io/저장소)
const SITE_URL = (process.env.SITE_URL || (() => {
  const [owner, repo] = String(process.env.GITHUB_REPOSITORY || '').split('/');
  if (!owner || !repo) return '';
  return repo.toLowerCase() === `${owner.toLowerCase()}.github.io` ? `https://${repo}` : `https://${owner}.github.io/${repo}`;
})()).replace(/\/+$/, '');
const log = (...a) => console.log('[build]', ...a);

// ---------------------------------------------------------------- 공통 도우미
export function fnv1a(s) {                       // assets/static-api.js와 같은 해시(파일 이름용)
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(s)) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
export function apiKey(urlString) {              // api/index.php?r=posts&board=a&page=2 → ['posts', 'board=a&page=2']
  const u = new URL(urlString, BASE);
  const route = u.searchParams.get('r') || '';
  const pairs = [...u.searchParams.entries()].filter(([k]) => k !== 'r').sort((a, b) => a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : (a[0] < b[0] ? -1 : 1));
  return [route, pairs.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&')];
}
const pad = n => String(n).padStart(2, '0');
function normDate(v, file) {
  if (v instanceof Date) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())} ${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}:${pad(v.getUTCSeconds())}`;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(String(v || ''));
  if (!m) {                                      // 날짜가 없으면 파일 이름 앞의 YYYY-MM-DD를 써요
    const f = /^(\d{4}-\d{2}-\d{2})/.exec(path.basename(file));
    if (f) return f[1] + ' 00:00:00';
    throw new Error(`${file}: date(날짜)가 필요해요.`);
  }
  return `${m[1]}-${m[2]}-${m[3]} ${m[4] || '00'}:${m[5] || '00'}:${m[6] || '00'}`;
}
// 관리자 화면(Decap)은 /uploads/... 처럼 사이트 루트 기준 주소를 넣어요. GitHub Pages 프로젝트 사이트(/저장소이름/)에서도
// 열리게, 화면 폴더(board/·album/) 기준 상대 주소 ../uploads/... 로 바꿔요.
const fixUrl = v => typeof v === 'string' ? v.replace(/^\/?uploads\//, '../uploads/') : v;
const fixHtml = s => String(s || '').replace(/(["'(=\s])\/uploads\//g, '$1../uploads/');
const uploadPath = v => String(v || '').replace(/^\.{0,2}\/?/, '').replace(/^\/+/, '');   // '/uploads/a.jpg' → 'uploads/a.jpg'

function listMd(dir) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs).filter(f => f.endsWith('.md')).sort().map(f => {
    const file = path.join(dir, f);
    const { data, content } = matter(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    return { file, data, content };
  });
}

// ---------------------------------------------------------------- 1) content 읽기
function readContent() {
  const site = yaml.load(fs.readFileSync(path.join(ROOT, 'content/site.yml'), 'utf8')) || {};
  if (site.intro && site.intro.body) site.intro.body = fixHtml(marked.parse(String(site.intro.body)));
  const themeFile = path.join(ROOT, 'content/theme.json');
  const theme = fs.existsSync(themeFile) ? JSON.parse(fs.readFileSync(themeFile, 'utf8')) : null;

  const posts = listMd('content/posts').filter(p => !p.data.draft).map(({ file, data, content }) => {
    const kind = ['rich', 'html', 'pdf'].includes(data.kind) ? data.kind : (data.html ? 'html' : 'rich');
    const md = content.trim() ? fixHtml(marked.parse(content)) : '';
    const html = data.html ? fixHtml(data.html) : '';
    let pdf = null;
    if (kind === 'pdf') {
      if (!data.pdf) throw new Error(`${file}: PDF 글에는 pdf 파일이 필요해요.`);
      pdf = uploadPath(data.pdf).replace(/^uploads\//, '');
    }
    // 본문 고르기: TRPG 게시판은 import.php에서 HTML 칸 → 마크다운 본문 순서로 골라요
    const body = kind === 'pdf' ? String(data.note || content || '').trim() : kind === 'html' ? (html || md) : (md || html);
    const trpg = data.trpg ? { ...data.trpg, thumb: fixUrl(data.trpg.thumb), campaign_thumb: fixUrl(data.trpg.campaign_thumb),
      date_start: data.trpg.date_start ? normDate(data.trpg.date_start, file).slice(0, 10) : '', date_end: data.trpg.date_end ? normDate(data.trpg.date_end, file).slice(0, 10) : '' } : null;
    const review = data.review ? { ...data.review, thumb: fixUrl(data.review.thumb) } : null;
    if (!data.board || !data.title) throw new Error(`${file}: board(게시판)와 title(제목)이 필요해요.`);
    return { source: file, board: String(data.board), title: String(data.title), date: normDate(data.date, file),
      updated: data.updated ? normDate(data.updated, file) : null, kind, body, html, md, file: pdf, trpg, review };
  }).sort((a, b) => a.date === b.date ? (a.source < b.source ? -1 : 1) : (a.date < b.date ? -1 : 1));

  const albums = listMd('content/albums').filter(a => !a.data.draft).map(({ file, data }) => {
    const mimeOf = p => ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf' })[p.split('.').pop().toLowerCase()];
    const files = [
      ...(data.images || []).map(v => typeof v === 'object' && v ? v.image : v).filter(Boolean).map(p => {
        const fid = uploadPath(p);
        if (!mimeOf(fid)) throw new Error(`${file}: 이미지 형식을 알 수 없어요 (${p})`);
        return { fid, local: true, mime: mimeOf(fid) };
      }),
      ...(data.drive || []).map(v => typeof v === 'object' && v ? v.id : v).filter(Boolean).map(id => ({ fid: String(id).trim(), local: false, mime: 'image/jpeg' })),
    ];
    return { source: file, board: String(data.board || 'album'), title: String(data.title || ''), category: String(data.category || '기본'),
      date: normDate(data.date, file), spoiler: !!data.spoiler, files };
  }).sort((a, b) => a.date === b.date ? (a.source < b.source ? -1 : 1) : (a.date < b.date ? -1 : 1));

  // 배너: 내 배너·배너 목록의 이미지는 다른 사이트에서도 쓰이니 /uploads/... 를 사이트 전체 주소로 바꿔요
  const bannerFile = path.join(ROOT, 'content/banners.yml');
  const bn = fs.existsSync(bannerFile) ? (yaml.load(fs.readFileSync(bannerFile, 'utf8')) || {}) : {};
  const absUrl = v => {
    const s = String(v || '').trim();
    if (!s || /^https?:\/\//i.test(s)) return s;
    const rel = uploadPath(s);
    return SITE_URL ? SITE_URL + '/' + rel : '../../' + rel;
  };
  const banner = r => r && r.name && r.image ? { name: String(r.name), image_url: absUrl(r.image), site_url: String(r.link || SITE_URL || '').trim() } : null;
  const banners = {
    own: banner(bn.own),
    notice: bn.notice ? fixHtml(marked.parse(String(bn.notice))).replace(/(["'(=\s])\.\.\/uploads\//g, '$1../../uploads/') : '',
    list: (bn.list || []).map(banner).filter(Boolean),
  };

  return { site, theme, posts, albums, banners };
}

// ---------------------------------------------------------------- 작업 폴더
const SKIP_COPY = new Set(['.git', '_site', 'node_modules', '.work', '.github']);
function copyTree(src, dst, filter = () => true) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (!filter(s, e)) continue;
    if (e.isDirectory()) copyTree(s, d, filter);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

async function waitServer(proc) {
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error('PHP 서버가 시작하지 못했어요.');
    try { const r = await fetch(BASE + '/api/index.php?r=me'); if (r.ok) return; } catch (e) { /* 아직 */ }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('PHP 서버 응답이 없어요.');
}

// ---------------------------------------------------------------- 3) 크롤링
const PAGES = ['', 'board/index.html', 'album/index.html', 'themes/mono/poster.html', 'themes/mono/frame.html', 'themes/mono/intro.html',
  'themes/dashboard/index.html', 'themes/custom/index.html'];

async function crawl(manifest) {
  const api = new Map();                         // 'route/query' → JSON 문자열
  const seen = new Set();
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const onResponse = async res => {
    const req = res.request();
    if (req.method() !== 'GET' || !/\/api\/index\.php\?/.test(req.url())) return;
    try {
      const text = await res.text();
      const json = JSON.parse(text);
      const [route, q] = apiKey(req.url());
      if (json.success || !api.has(route + '/' + q)) api.set(route + '/' + q, text);
    } catch (e) { /* 이미지 등 JSON이 아닌 응답 */ }
  };
  page.on('response', onResponse);
  // 브라우저 밖에서도 직접 받아 둘 API (화면이 처음에 부르는 것들)
  const prefetch = async url => {
    try { const r = await fetch(BASE + '/api/index.php?' + url); const text = await r.text(); JSON.parse(text); const [route, q] = apiKey('/api/index.php?' + url); api.set(route + '/' + q, text); } catch (e) { /* */ }
  };

  const queue = [];
  const push = u => { if (!seen.has(u)) { seen.add(u); queue.push(u); } };
  push('/');
  for (const b of manifest.boards) {
    if (b.type === 'board') {
      push(`/board/?board=${b.slug}`);
      const pages = Math.max(1, Math.ceil(b.total / manifest.per_page));
      for (let p = 1; p <= pages; p++) { push(`/board/?board=${b.slug}#/p/${p}`); await prefetch(`r=posts&board=${b.slug}&page=${p}`); }
    } else {
      push(`/album/?album=${b.slug}`);
      for (const c of b.categories) for (let p = 1; p <= Math.max(1, Math.ceil(c.total / b.per_page)); p++) push(`/album/?album=${b.slug}#/c/${c.id}/p/${p}`);
      for (const id of b.photos || []) push(`/album/?album=${b.slug}&photo=${id}`);   // 공유 링크로 들어왔을 때 쓰는 album_photo 응답
    }
  }
  for (const p of manifest.posts) push(`/board/?board=${p.board}#/post/${p.id}`);
  for (const t of ['themes/mono/poster.html', 'themes/mono/frame.html', 'themes/dashboard/index.html', 'themes/custom/index.html']) push('/' + t);

  const LIMIT = +(process.env.CRAWL_LIMIT || 5000);
  const WORKERS = +(process.env.CRAWL_WORKERS || 4);
  // 외부 글꼴·CDN은 크롤링에 필요 없어서 막아요(빨라져요). API 응답은 모두 로컬 서버에서 와요.
  await context.route('**/*', r => r.request().url().startsWith(BASE) ? r.continue() : r.abort());
  let visited = 0;
  const worker = async pg => {
    while (queue.length && visited < LIMIT) {
      const u = queue.shift();
      visited++;
      await pg.goto('about:blank');
      await pg.goto(BASE + u, { waitUntil: 'networkidle' }).catch(e => errors.push(`${u}: ${e.message}`));
      await pg.waitForTimeout(150);
      await pg.waitForLoadState('networkidle').catch(() => {});
      // 같은 화면 안의 해시 링크(#/...)를 따라가며 스킨 전용 화면(캠페인·분류 등)도 모아요
      const base = u.split('#')[0];
      if (/^\/(board|album)\//.test(base)) {
        const hrefs = await pg.$$eval('a[href^="#/"]', as => as.map(a => a.getAttribute('href'))).catch(() => []);
        for (const h of hrefs) if (!/^#\/(write|edit|login)/.test(h)) push(base + h);
      }
    }
  };
  const pages = [page];
  for (let i = 1; i < WORKERS; i++) { const pg = await context.newPage(); pg.on('pageerror', e => errors.push(e.message)); pg.on('response', onResponse); pages.push(pg); }
  // 큐가 잠깐 비었다가 다른 탭이 링크를 더 넣을 수 있어서, 모두 끝날 때까지 몇 번 더 돌아요
  for (let round = 0; round < 5 && queue.length; round++) await Promise.all(pages.map(worker));
  await browser.close();
  log(`crawled ${visited} views, ${api.size} API responses` + (queue.length ? ` (limit reached, ${queue.length} left)` : ''));
  if (errors.length) log('page errors:\n  ' + [...new Set(errors)].slice(0, 20).join('\n  '));
  return api;
}

// ---------------------------------------------------------------- 4) 조립
const ASSET_EXT = /\.(html|css|js|mjs|json|png|jpe?g|gif|webp|svg|ico|ttf|otf|woff2?|txt|pdf|mp3|ogg|m4a|wav|webm|mp4)$/i;
const OUT_SKIP_DIRS = new Set(['api', 'admin', 'install', 'tools', 'data', 'static-build', 'content', 'docs', 'guestbook', 'calendar', 'cms']);
const OUT_SKIP_FILES = new Set(['ADMIN-GUIDE.html', 'INSTALL-GUIDE.html', 'latest.json', 'php-releases.json', 'guestbook.html']);

function injectShim(html, rel) {
  const tag = `<script src="${rel}assets/static-api.js"></script>`;
  if (html.includes('assets/static-api.js')) return html;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + tag) : tag + html;
}

async function assemble(api) {
  fs.rmSync(OUT, { recursive: true, force: true });
  copyTree(WORK, OUT, (s, e) => {
    const rel = path.relative(WORK, s).split(path.sep).join('/');
    if (e.isDirectory()) return !OUT_SKIP_DIRS.has(rel) && !SKIP_COPY.has(e.name);
    if (!rel.includes('/') && (OUT_SKIP_FILES.has(rel) || rel.endsWith('.md'))) return false;
    return ASSET_EXT.test(e.name) && !/\.php$/i.test(e.name);
  });
  // 원본 PHP가 만들어 주던 화면 HTML(사이트 설정·테마가 미리 들어간 것)로 바꿔요
  for (const p of PAGES) {
    const r = await fetch(BASE + '/' + p);
    if (!r.ok) { log(`skip page ${p || 'index'} (${r.status})`); continue; }
    let html = await r.text();
    const file = p || 'index.html';
    const depth = file.split('/').length - 1;
    const rel = '../'.repeat(depth);
    html = html.replace(/(src|href)="([^"?#]+\.(?:js|css))\?v=\d+"/g, '$1="$2"');
    if (!p) {                                    // 첫 화면 껍데기: ?p=board/... 로 들어오면 그 화면을 iframe에 열어요(원본 index.php가 하던 일)
      html = html.replace('<script src="assets/shell.js', `<script>(function(){var p=new URLSearchParams(location.search).get('p')||'',f=document.getElementById('f');if(/^(?:board|album|themes\\/mono|themes\\/dashboard|themes\\/custom)\\/(?:[\\w-]+\\.html)?(?:\\?[\\w=&%.\\-]*)?(?:#[\\w\\/%.\\-]*)?$/.test(p))f.src=p})()</script><script src="assets/shell.js`);
    }
    fs.mkdirSync(path.dirname(path.join(OUT, file)), { recursive: true });
    fs.writeFileSync(path.join(OUT, file), injectShim(html, rel));
  }
  // 나머지 HTML(스킨 미리보기 등)에도 같은 스크립트를 넣어요
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(OUT).filter(f => f.endsWith('.html'))) {
    const rel = path.relative(OUT, f).split(path.sep);
    fs.writeFileSync(f, injectShim(fs.readFileSync(f, 'utf8'), '../'.repeat(rel.length - 1)));
  }
  // API 응답
  const index = {};
  for (const [key, text] of api) {
    const i = key.indexOf('/');
    const route = key.slice(0, i), q = key.slice(i + 1);
    if (!/^[a-z0-9_]+$/.test(route) || route === 'comments') continue;   // 댓글은 정적 사이트에서 빼요
    const dir = path.join(OUT, 'api', 'static', route);
    fs.mkdirSync(dir, { recursive: true });
    // 조회수는 크롤러가 연 횟수라 의미가 없어서 0으로 맞춰요
    fs.writeFileSync(path.join(dir, fnv1a(q) + '.json'), text.replace(/"views":\d+/g, '"views":0'));
    (index[route] = index[route] || []).push(q);
  }
  fs.writeFileSync(path.join(OUT, 'api', 'static', 'index.json'), JSON.stringify(index, null, 1));
  // 관리자(Decap CMS)와 GitHub Pages 설정
  copyTree(path.join(ROOT, 'cms'), path.join(OUT, 'admin'));
  fs.writeFileSync(path.join(OUT, '.nojekyll'), '');
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(OUT, 'LICENSE.txt'));   // PolyForm Noncommercial: 배포본에 라이선스를 함께 둬요
}

// ---------------------------------------------------------------- 실행
async function main() {
  log('copy project → .work');
  fs.rmSync(WORK, { recursive: true, force: true });
  copyTree(ROOT, WORK, (s, e) => !(e.isDirectory() && SKIP_COPY.has(e.name)) && !s.endsWith(path.join('api', 'config.php')) && !/\.sqlite$/.test(s));

  log('read content');
  const content = readContent();
  fs.mkdirSync(path.join(WORK, 'data'), { recursive: true });
  const cjson = path.join(WORK, 'data', 'content.json');
  fs.writeFileSync(cjson, JSON.stringify(content));

  log('import into SQLite (original PHP)');
  const imp = spawnSync(PHP, [path.join(HERE, 'import.php'), WORK, cjson], { stdio: 'inherit' });
  if (imp.status !== 0) throw new Error('import.php 실패');
  const manifest = JSON.parse(fs.readFileSync(path.join(WORK, 'data', 'manifest.json'), 'utf8'));

  log('start PHP server');
  const server = spawn(PHP, ['-S', `127.0.0.1:${PORT}`, '-t', WORK, path.join(WORK, 'tools', 'local-router.php')], { stdio: ['ignore', 'ignore', 'pipe'] });
  let serverLog = '';
  server.stderr.on('data', d => { serverLog += d; if (serverLog.length > 200000) serverLog = serverLog.slice(-100000); });
  try {
    await waitServer(server);
    const api = await crawl(manifest);
    log('assemble ' + path.relative(ROOT, OUT));
    await assemble(api);
  } finally {
    server.kill();
    const fatal = serverLog.split('\n').filter(l => /PHP (Fatal|Warning|Parse)/.test(l));
    if (fatal.length) log('PHP messages:\n  ' + [...new Set(fatal)].slice(0, 15).join('\n  '));
  }
  log('done');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e); process.exit(1); });
}
