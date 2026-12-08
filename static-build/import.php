<?php
// 정적 빌드 1단계(PHP): build.mjs가 만든 content.json을 원본 WAKKU HOME의 SQLite DB에 넣어요.
// 원본 api/db.php의 migrate()로 표를 만든 뒤, 기본으로 들어가는 게시판·메뉴를 지우고 content의 값으로 채워요.
// 사용: php static-build/import.php <작업 폴더> <content.json>   → 작업 폴더/data/manifest.json 을 남겨요(크롤러용).
declare(strict_types=1);

const ALBUM_PER_PAGE_STATIC = 24;   // api/album.php의 ALBUM_PER_PAGE와 같은 값
[$root, $jsonPath] = [$argv[1] ?? '', $argv[2] ?? ''];
if (!is_dir($root) || !is_file($jsonPath)) { fwrite(STDERR, "usage: php import.php <workdir> <content.json>\n"); exit(2); }
$root = realpath($root);
$c = json_decode((string) file_get_contents($jsonPath), true, 512, JSON_THROW_ON_ERROR);

@mkdir($root . '/data', 0755, true);
$dbFile = $root . '/data/static.sqlite';
@unlink($dbFile);
$config = [
    'db_dsn' => 'sqlite:' . $dbFile, 'db_user' => null, 'db_pass' => null,
    'admin_hash' => password_hash(bin2hex(random_bytes(16)), PASSWORD_DEFAULT),   // 정적 빌드에는 관리자 로그인이 없어요
    'max_pdf' => 20 * 1024 * 1024, 'max_img' => 5 * 1024 * 1024,
    'per_page' => (int) ($c['site']['per_page'] ?? 10) ?: 10,
];
file_put_contents($root . '/api/config.php', "<?php\n// static build only\nreturn " . var_export($config, true) . ";\n");

require $root . '/api/lib.php';
require $root . '/api/db.php';
$pdo = db();
$pdo->beginTransaction();

$site = $c['site'];
foreach (['menus', 'boards', 'posts', 'album_photos', 'album_files', 'album_categories', 'review_cats', 'trpg_rules', 'trpg_campaigns'] as $t) { $pdo->exec("DELETE FROM $t"); }
$pdo->exec("DELETE FROM sqlite_sequence");

$put = function (string $name, $value) use ($pdo): void {
    $pdo->prepare('DELETE FROM settings WHERE name = ?')->execute([$name]);
    $pdo->prepare('INSERT INTO settings (name, value) VALUES (?, ?)')->execute([$name, json_encode($value, JSON_UNESCAPED_UNICODE)]);
};
$put('site', ['title' => (string) ($site['title'] ?? 'WAKKU HOME'), 'home' => (string) ($site['home'] ?? 'm'), 'nav' => (string) ($site['nav'] ?? 'top'),
    'admin_nick' => '관리자', 'excerpt_on' => !empty($site['excerpt_on']), 'excerpt_boards' => array_values((array) ($site['excerpt_boards'] ?? []))]);
if (!empty($site['intro'])) { $put('home_intro', ['title' => (string) ($site['intro']['title'] ?? 'INTRO'), 'body' => (string) ($site['intro']['body'] ?? '')]); }
if (!empty($c['theme'])) { $put('active_theme', ['id' => 'static', 'name' => 'static', 'data' => $c['theme'], 'at' => date('Y-m-d H:i:s')]); }

// ---------------------------------------------------------------- 배너 (메인 화면)
$pdo->exec('DELETE FROM home_banners');
$bn = $c['banners'] ?? [];
$put('home_own_banner', $bn['own'] ?? []);
$put('home_banner_notice', ['kind' => 'rich', 'body' => sanitize_html((string) ($bn['notice'] ?? ''))]);
foreach ($bn['list'] ?? [] as $row) {
    $pdo->prepare('INSERT INTO home_banners (name, image_url, site_url) VALUES (?, ?, ?)')->execute([$row['name'], $row['image_url'], $row['site_url']]);
}

// ---------------------------------------------------------------- 공간
$boards = [];
foreach ($site['boards'] ?? [] as $b) {
    $slug = (string) $b['slug'];
    if (!preg_match('/^[a-z][a-z0-9_-]{0,39}$/D', $slug)) { throw new RuntimeException("잘못된 공간 주소(slug): $slug"); }
    $type = in_array($b['type'] ?? 'board', ['board', 'album'], true) ? $b['type'] : 'board';
    $skin = (string) ($b['skin'] ?? 'default');
    $pdo->prepare("INSERT INTO boards (slug, title, label, type, skin, enabled, write_policy, show_recent) VALUES (?, ?, ?, ?, ?, 1, 'admin', ?)")
        ->execute([$slug, (string) $b['title'], (string) ($b['label'] ?? ''), $type, $skin, isset($b['show_recent']) ? (int) !!$b['show_recent'] : 1]);
    $boards[$slug] = ['id' => (int) $pdo->lastInsertId(), 'type' => $type, 'skin' => $skin];
}

$pos = 0;
foreach ($site['menus'] ?? [] as $m) {
    $t = (string) $m['target'];
    $target = $t === 'home' ? 'home' : (isset($boards[$t]) ? 'board:' . $boards[$t]['id'] : null);
    if ($target === null) { fwrite(STDERR, "메뉴 '{$m['label']}'의 대상 '$t'을(를) 찾을 수 없어 건너뛰어요.\n"); continue; }
    $pdo->prepare('INSERT INTO menus (label, target, position, visible, parent_id, icon) VALUES (?, ?, ?, 1, 0, ?)')
        ->execute([(string) $m['label'], $target, $pos++ * 10, (string) ($m['icon'] ?? '')]);
}

// ---------------------------------------------------------------- 글 (날짜 오름차순으로 번호가 매겨져요)
$posts = [];
foreach ($c['posts'] as $p) {
    $b = $boards[$p['board']] ?? null;
    if (!$b || $b['type'] !== 'board') { fwrite(STDERR, "글 '{$p['title']}': 게시판 '{$p['board']}'이(가) 없어 건너뛰어요.\n"); continue; }
    $kind = $b['skin'] === 'trpg' ? 'html' : $p['kind'];
    $body = $b['skin'] === 'trpg' ? ((string) $p['html'] !== '' ? (string) $p['html'] : (string) $p['md']) : (string) $p['body'];
    if ($kind === 'rich') { $body = sanitize_html($body); }                 // 원본과 같은 허용 목록 정리
    // 스킨에 맞는 추가 정보만 써요 (CMS가 빈 묶음을 남겨도 다른 스킨 값이 섞이지 않게)
    $t = $b['skin'] === 'trpg' ? (array) ($p['trpg'] ?? []) : [];
    $r = $b['skin'] === 'review' ? (array) ($p['review'] ?? []) : [];
    $row = [
        'kind' => $kind, 'title' => $p['title'], 'body' => $body, 'file' => $p['file'] ?? null, 'views' => 0,
        'created_at' => $p['date'], 'updated_at' => $p['updated'] ?? $p['date'], 'board_id' => $b['id'],
        'rule' => (string) ($t['rule'] ?? ''), 'campaign' => (string) ($t['campaign'] ?? ''), 'writer' => (string) ($t['writer'] ?? ''),
        'gm' => (string) ($t['gm'] ?? ''), 'pcs' => implode("\n", (array) ($t['pcs'] ?? [])), 'date_start' => (string) ($t['date_start'] ?? ''),
        'date_end' => (string) ($t['date_end'] ?? ''), 'thumb' => (string) ($t['thumb'] ?? $r['thumb'] ?? ''), 'session_url' => (string) ($t['session_url'] ?? ''),
        'pw_hash' => '', 'pw_plain' => '', 'synopsis' => (string) ($t['synopsis'] ?? ''),
        'spoiler' => (int) !empty($t['spoiler'] ?? $r['spoiler'] ?? false), 'spoiler_thumb' => (int) !empty($t['spoiler_thumb']),
        'spoiler_syn' => (int) !empty($t['spoiler_syn']), 'ep_no' => (int) ($t['ep_no'] ?? 0),
        'category' => (string) ($r['category'] ?? ''), 'rating' => (int) round(((float) ($r['rating'] ?? 0)) * 2), 'plot' => (string) ($r['plot'] ?? ''),
    ];
    $cols = array_keys($row);
    $pdo->prepare('INSERT INTO posts (' . implode(',', $cols) . ') VALUES (' . implode(',', array_fill(0, count($cols), '?')) . ')')->execute(array_values($row));
    $id = (int) $pdo->lastInsertId();
    if ($row['rule'] !== '') { $pdo->prepare('INSERT OR IGNORE INTO trpg_rules (board_id, name, position) VALUES (?, ?, 0)')->execute([$b['id'], $row['rule']]); }
    if ($row['category'] !== '') { $pdo->prepare('INSERT OR IGNORE INTO review_cats (board_id, name, position) VALUES (?, ?, 0)')->execute([$b['id'], $row['category']]); }
    if ($row['campaign'] !== '' && (!empty($t['campaign_thumb']) || !empty($t['campaign_synopsis']))) {
        $pdo->prepare('INSERT OR REPLACE INTO trpg_campaigns (board_id, name, thumb, synopsis) VALUES (?, ?, ?, ?)')
            ->execute([$b['id'], $row['campaign'], (string) ($t['campaign_thumb'] ?? ''), (string) ($t['campaign_synopsis'] ?? '')]);
    }
    $posts[] = ['id' => $id, 'board' => $p['board'], 'source' => $p['source']];
}

// ---------------------------------------------------------------- 앨범
$albumCats = [];
foreach ($c['albums'] as $a) {
    $b = $boards[$a['board']] ?? null;
    if (!$b || $b['type'] !== 'album') { fwrite(STDERR, "앨범 '{$a['title']}': 앨범 '{$a['board']}'이(가) 없어 건너뛰어요.\n"); continue; }
    if (!$a['files']) { continue; }
    $key = $a['board'] . "\0" . $a['category'];
    if (!isset($albumCats[$key])) {
        $pdo->prepare("INSERT INTO album_categories (board_id, name, folder_id, position) VALUES (?, ?, '', ?)")->execute([$b['id'], $a['category'], count($albumCats)]);
        $albumCats[$key] = ['id' => (int) $pdo->lastInsertId(), 'board' => $a['board']];
    }
    $files = array_map(function ($f) use ($root) {
        $w = $h = 0;
        if (!empty($f['local'])) {
            $abs = $root . '/' . $f['fid'];
            if (!is_file($abs)) { throw new RuntimeException("앨범 파일이 없어요: {$f['fid']}"); }
            if ($f['mime'] !== 'application/pdf' && ($dim = @getimagesize($abs))) { [$w, $h] = $dim; }
        }
        return $f + ['w' => (int) ($f['w'] ?? $w), 'h' => (int) ($f['h'] ?? $h)];
    }, $a['files']);
    $first = $files[0];
    $set = count($files) > 1;
    $pdo->prepare('INSERT INTO album_photos (board_id, category_id, title, file_id, mime, folder_id, width, height, spoiler, n, big, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, -1, ?)')
        ->execute([$b['id'], $albumCats[$key]['id'], $a['title'], $first['fid'], $first['mime'], $set ? 'static' : '', $first['w'], $first['h'], (int) !empty($a['spoiler']), count($files), $a['date']]);
    $pid = (int) $pdo->lastInsertId();
    if ($set) {
        foreach ($files as $i => $f) {
            $pdo->prepare('INSERT INTO album_files (photo_id, position, file_id, mime, width, height) VALUES (?, ?, ?, ?, ?, ?)')->execute([$pid, $i, $f['fid'], $f['mime'], $f['w'], $f['h']]);
        }
    }
}
$pdo->commit();

// ---------------------------------------------------------------- 크롤러용 목록
$count = function (string $sql, array $args) use ($pdo): int { $st = $pdo->prepare($sql); $st->execute($args); return (int) $st->fetchColumn(); };
$manifest = ['per_page' => $config['per_page'], 'boards' => [], 'posts' => $posts];
foreach ($boards as $slug => $b) {
    $entry = ['slug' => $slug, 'type' => $b['type'], 'skin' => $b['skin']];
    if ($b['type'] === 'board') { $entry['total'] = $count('SELECT COUNT(*) FROM posts WHERE board_id = ?', [$b['id']]); }
    else {
        $entry['categories'] = [['id' => 0, 'total' => $count('SELECT COUNT(*) FROM album_photos WHERE board_id = ?', [$b['id']])]];
        foreach ($pdo->query('SELECT id FROM album_categories WHERE board_id = ' . $b['id'])->fetchAll() as $cat) {
            $entry['categories'][] = ['id' => (int) $cat['id'], 'total' => $count('SELECT COUNT(*) FROM album_photos WHERE category_id = ?', [(int) $cat['id']])];
        }
        $entry['per_page'] = ALBUM_PER_PAGE_STATIC;
        $entry['photos'] = array_map('intval', $pdo->query('SELECT id FROM album_photos WHERE board_id = ' . $b['id'] . ' ORDER BY id')->fetchAll(PDO::FETCH_COLUMN));   // 공유 링크(?photo=번호)용
    }
    $manifest['boards'][] = $entry;
}
file_put_contents($root . '/data/manifest.json', json_encode($manifest, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT));
echo "imported: " . count($boards) . " spaces, " . count($posts) . " posts, " . count($c['albums']) . " album entries\n";
