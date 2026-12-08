// 정적 사이트(GitHub Pages)용: 원본 화면이 부르는 api/index.php?r=... 요청을 빌드 때 만들어 둔 JSON 파일로 바꿔 줘요.
//   GET  api/index.php?r=posts&board=a&page=2  →  api/static/posts/<해시>.json
//   POST(저장·삭제·로그인 등)                     →  "정적 사이트에서는 쓸 수 없어요" 응답
// 해시 규칙은 static-build/build.mjs의 apiKey()·fnv1a()와 같아야 해요.
(function () {
  'use strict';
  if (window.__wakkuStatic) return;
  window.__wakkuStatic = true;
  var nativeFetch = window.fetch.bind(window);
  var READ_ONLY = '정적 사이트에서는 쓸 수 없는 기능이에요. 글은 관리자(/admin/) 화면에서 써 주세요.';

  function fnv1a(s) {
    var bytes = new TextEncoder().encode(s), h = 0x811c9dc5;
    for (var i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    return ('0000000' + h.toString(16)).slice(-8);
  }
  function target(input) {
    var raw = typeof input === 'string' ? input : (input && input.url) || String(input);
    var u;
    try { u = new URL(raw, location.href); } catch (e) { return null; }
    if (!/\/api\/index\.php$/.test(u.pathname)) return null;
    var route = u.searchParams.get('r') || '';
    var pairs = [];
    u.searchParams.forEach(function (v, k) { if (k !== 'r') pairs.push([k, v]); });
    pairs.sort(function (a, b) { return a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : (a[0] < b[0] ? -1 : 1); });
    var q = pairs.map(function (p) { return encodeURIComponent(p[0]) + '=' + encodeURIComponent(p[1]); }).join('&');
    return { route: route, url: new URL('static/' + route + '/' + fnv1a(q) + '.json', u).href };
  }
  function reply(obj, status) {
    return new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  }
  // 빌드 때 기록되지 않은 요청의 기본 응답 (로그인 정보·댓글은 정적 사이트에 없어요)
  var FALLBACK = {
    me: { success: true, data: { admin: false, csrf: '' } },
    comments: { success: true, data: [], meta: { total: 0, disabled: true } }
  };

  window.fetch = function (input, init) {
    var t = target(input);
    if (!t) return nativeFetch(input, init);
    if (t.route === 'comments') return Promise.resolve(reply(FALLBACK.comments));
    var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (method !== 'GET') return Promise.resolve(reply({ success: false, error: READ_ONLY }, 405));
    return nativeFetch(t.url, { credentials: 'same-origin' }).then(function (res) {
      if (res.ok) return res;
      return FALLBACK[t.route] ? reply(FALLBACK[t.route]) : reply({ success: false, error: '정적 사이트에 없는 내용이에요.' }, 404);
    }, function () {
      return FALLBACK[t.route] ? reply(FALLBACK[t.route]) : reply({ success: false, error: '파일을 불러올 수 없어요.' }, 503);
    });
  };

  // 업로드 등 XHR 요청도 막아요(관리자 기능이라 정적 사이트에는 없어요)
  var open = XMLHttpRequest.prototype.open, send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__wakkuBlocked = !!target(url) && String(method).toUpperCase() !== 'GET';
    return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (!this.__wakkuBlocked) return send.apply(this, arguments);
    var x = this;
    setTimeout(function () {
      Object.defineProperty(x, 'readyState', { value: 4 });
      Object.defineProperty(x, 'status', { value: 405 });
      Object.defineProperty(x, 'responseText', { value: JSON.stringify({ success: false, error: READ_ONLY }) });
      if (x.onload) x.onload(); x.dispatchEvent(new Event('load'));
    });
  };

  // 댓글은 정적 사이트에서 쓸 수 없어서 댓글 칸을 아예 만들지 않아요 (원본 assets/comments.js의 NHComments.mount를 바꿔치기)
  var comments;
  Object.defineProperty(window, 'NHComments', {
    configurable: true,
    get: function () { return comments; },
    set: function (v) {
      comments = v && Object.assign({}, v, { mount: function (host) { if (host) host.hidden = true; return function () {}; } });
    }
  });
  // 앨범 사진 보기: 댓글이 빠진 오른쪽 칸은 제목 높이만큼만
  var style = document.createElement('style');
  style.textContent = '.lb-side{align-self:start;height:auto!important}.lb-info{border-bottom:0}';
  (document.head || document.documentElement).appendChild(style);
})();
