# WAKKU HOME — GitHub Pages(정적 사이트) 판

[WAKKU_EDITION](https://github.com/waSANkku/WAKKU_EDITION)을 PHP 서버 없이 **GitHub Pages**에서 돌아가게 바꾼 버전이에요.
화면 디자인·스킨·테마 코드는 원본 그대로 쓰고, 글은 **/admin/ 관리자 화면(Decap CMS)**에서 써요.

| 원본 (PHP + MariaDB) | 이 버전 (GitHub Pages) |
|---|---|
| 게시판 (기본·간결·TRPG·리뷰 스킨) | ✅ 그대로 |
| 앨범 | ✅ 저장소에 올린 사진 + Google Drive 공개 파일 ID |
| 메인 화면 테마 (MONO, DASHBOARD 등), 메뉴 모양 | ✅ 사이트 설정에서 선택 |
| 관리자 화면 | 🔄 Decap CMS로 바뀜 (`/admin/`) |
| 방명록 · 댓글 · 캘린더 | ❌ 뺐어요 |
| 비밀번호 글, 조회수, 테마 스튜디오(꾸미기) | ❌ 정적 사이트에서는 안 돼요 |

## 어떻게 돌아가나요

```
content/ (글·앨범·설정, Markdown/YAML)  ──┐
                                          │  GitHub Actions (static-build/build.mjs)
원본 PHP 코드 ── SQLite에 content를 넣고 ─┤   1. 원본 PHP를 잠깐 띄워서
                                          │   2. 헤드리스 브라우저로 모든 화면을 열어 API 응답을 저장
                                          ▼   3. PHP 파일을 뺀 _site/ 폴더를 GitHub Pages에 올림
_site/  ← 원본 화면 HTML·JS·CSS + api/static/*.json
```

방문자 브라우저에서는 `assets/static-api.js`가 원본 화면이 부르는 `api/index.php?r=...` 요청을
미리 만든 JSON 파일로 바꿔 줘요. 그래서 원본 화면 코드를 거의 고치지 않았어요.

## 처음 설정 (한 번만)

1. 저장소 **Settings → Pages → Build and deployment → Source**가 **GitHub Actions**인지 확인해요.
2. `main`에 올리면 Actions가 사이트를 만들어 https://yearimm.github.io/ 에 올려요. (1~2분)

## 글 쓰기 — `/admin/` (Sveltia CMS)

https://yearimm.github.io/admin/ 에서 써요. 로그인 중계 서버 없이 **GitHub 토큰**으로 로그인해요.

1. GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**
   - Repository access: **Only select repositories → yearimm.github.io**
   - Permissions → Repository permissions → **Contents: Read and write**
2. 만든 토큰을 `/admin/`의 **Sign In Using Access Token**에 붙여 넣어요.
3. 글을 저장하면 저장소에 커밋되고, Actions가 사이트를 다시 만들어요. 사이트 메뉴의 "로그인"도 이 화면으로 가요.

내 컴퓨터에서 쓰고 싶으면 Chrome·Edge에서 `/admin/`을 열고 **Work with Local Repository**로 저장소 폴더를 고르면 돼요.
그때는 파일만 바뀌니, 평소처럼 커밋·푸시해 주세요.

## 콘텐츠 파일 형식

관리자 화면이 알아서 만들어 주지만, 직접 고쳐도 돼요.

- `content/site.yml` — 사이트 이름, 메인 화면 테마, 메뉴 모양, 공간(게시판·앨범) 목록, 메뉴
- `content/posts/*.md` — 글 하나에 파일 하나
  ```yaml
  ---
  board: board            # 공간의 slug
  title: 제목
  date: 2026-12-01 10:00  # 글 번호는 날짜 순서로 매겨져요
  kind: rich              # rich(마크다운 본문) · html(html 칸) · pdf(pdf 파일)
  html: |                 # kind: html 이거나 TRPG 로그일 때
    <p>...</p>
  trpg: { rule: CoC 7th, gm: ..., pcs: [..], thumb: /uploads/a.jpg, synopsis: ... }   # TRPG 게시판
  review: { category: 소설, rating: 4.5, thumb: /uploads/b.jpg, plot: ... }         # 리뷰 게시판
  draft: false            # true면 사이트에 안 보여요
  ---
  마크다운 본문
  ```
- `content/albums/*.md` — 사진 한 장 또는 묶음
  ```yaml
  ---
  board: album
  title: 하늘 모음
  category: 풍경
  date: 2026-11-30 12:00
  images: [/uploads/sky.jpg, /uploads/sunset.jpg]   # 여러 장이면 묶음
  drive: []               # 또는 Google Drive 공개 파일 ID
  ---
  ```
- `content/theme.json` (선택) — 원본 테마 스튜디오에서 만든 테마 데이터를 넣으면 그대로 써요.
- `uploads/` — 이미지·PDF

## 내 컴퓨터에서 사이트 미리 만들어 보기

PHP 8.x(`pdo_sqlite`, `mbstring`, `gd`)와 Node.js 20 이상이 필요해요.

```bash
cd static-build
npm ci
npx playwright install chromium
node build.mjs            # → ../_site/
npx http-server ../_site -p 8090
```

## 원본에서 옮겨 오기

원본 사이트의 글을 옮기려면 원본 관리자에서 글을 열어 본문(HTML)을 복사해 `content/posts/`에 새 파일로 만들면 돼요.
그누보드 가져오기·DB 백업을 자동으로 옮기는 기능은 아직 없어요.

## 라이선스

원본과 같은 [PolyForm Noncommercial License 1.0.0](LICENSE)을 따라요.
개인·취미·비영리 목적으로만 쓸 수 있고, **판매나 영리 목적의 사용은 안 돼요.**
배포되는 사이트에도 `LICENSE.txt`가 함께 들어가요. 원본 안내는 [README.original.md](README.original.md)에 있어요.
