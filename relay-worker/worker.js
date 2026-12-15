/* 이음 응답 릴레이 — 하객의 '호스트에게 알리기'를 공유창 없이 호스트 이음으로 전달.
   설계: 사서함 키 = 행사 키의 SHA-256 해시(서버는 이름·행사 원문을 모름).
   내용물 = #g= 딥링크와 동일한 b64url 페이로드. 호스트가 받아 저장했다고 확인(ack)하면 즉시 삭제.
   저장: KV 네임스페이스 REPLIES, TTL 30일.
   v133: 응답 1건 = 키 1개 'r:<사서함>:<내용 해시>'. 예전엔 사서함 하나의 배열을 읽고-고쳐-쓰기 해서 동시에 온 응답이 서로를 덮어썼다.
     'rm:<사서함>' = 마지막 접수 표시. 호스트가 이미 본 표시와 같으면 list를 부르지 않는다(무료 한도: list·쓰기·삭제 각 1,000회/일, 읽기 10만회/일).
     옛 사서함 배열(키 = 사서함)도 30일 TTL이 끝날 때까지 함께 돌려준다. v 없는 GET = 옛 앱(읽고 바로 삭제). */
const ORIGIN = 'https://shin-nyum.github.io';
const CORS = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...CORS } });

const TTL30 = 60 * 60 * 24 * 30;
const MARK_REUSE = 60 * 1000;   // 접수 표시는 1분에 한 번만 새로 쓴다(쓰기 한도·같은 키 초당 1회 제한)
const MARK_SETTLE = 180 * 1000; // 표시가 3분 이상 지났을 때만 호스트가 '여기까지 봤다'고 기억하게 한다(KV 전파 지연 + 1분 재사용 동안 온 응답을 놓치지 않게)
const PAGE = 100;
async function hash32(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
const markAge = (m) => Date.now() - (Number(String(m || '').split('-')[0]) || 0);
function parseBox(raw) { try { const a = JSON.parse(raw || '[]'); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; } catch { return []; } }
async function listReplies(env, k, cursor) { // → {items:[{id,c,t}], cursor|null}
  const pre = 'r:' + k + ':';
  const r = await env.REPLIES.list({ prefix: pre, limit: PAGE, ...(cursor ? { cursor } : {}) });
  const items = [];
  for (const x of r.keys) {
    const md = x.metadata || {};
    const c = md.c || (await env.REPLIES.get(x.name)); // 긴 응답만 값에서 읽는다
    if (c) items.push({ id: x.name.slice(pre.length), c, t: md.t || 0 });
  }
  return { items, cursor: r.list_complete ? null : r.cursor };
}

export default {
  async fetch(req, env) {
    try {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      const url = new URL(req.url);

      // 하객: 응답 넣기
      if (req.method === 'POST' && url.pathname === '/reply') {
        let body; try { body = await req.json(); } catch { return json({ error: 'BAD_JSON' }, 400); }
        const k = String(body.k || ''), code = String(body.code || '');
        if (!/^[0-9a-f]{32}$/.test(k)) return json({ error: 'BAD_KEY' }, 400);
        if (!/^[A-Za-z0-9_-]{20,2000}$/.test(code)) return json({ error: 'BAD_CODE' }, 400);
        const t = Date.now();
        await env.REPLIES.put('r:' + k + ':' + (await hash32(code)), code, // 같은 내용 재전송은 같은 키 → 멱등
          { expirationTtl: TTL30, metadata: code.length <= 900 ? { t, c: code } : { t } }); // metadata 한도 1,024바이트
        try {
          const mk = await env.REPLIES.get('rm:' + k);
          if (!mk || markAge(mk) > MARK_REUSE) await env.REPLIES.put('rm:' + k, t + '-' + Math.random().toString(36).slice(2, 8), { expirationTtl: TTL30 });
        } catch { /* 동시에 다른 응답이 표시를 쓰는 중 — 응답 자체는 이미 저장됨 */ }
        return json({ ok: true });
      }

      // 호스트: 응답 꺼내기. v=2 → 지우지 않고 돌려준 뒤 /replies/ack 로 확인받고 삭제. v 없음(옛 앱) → 배열을 돌려주고 바로 삭제
      if (req.method === 'GET' && url.pathname === '/replies') {
        const k = String(url.searchParams.get('k') || '');
        if (!/^[0-9a-f]{32}$/.test(k)) return json({ error: 'BAD_KEY' }, 400);
        const old = parseBox(await env.REPLIES.get(k));
        const mk = await env.REPLIES.get('rm:' + k);
        if (url.searchParams.get('v') !== '2') {
          if (old.length) await env.REPLIES.delete(k);
          if (!mk) return json(old);
          const { items, cursor } = await listReplies(env, k);
          for (const x of items) await env.REPLIES.delete('r:' + k + ':' + x.id);
          if (!cursor && markAge(mk) > MARK_SETTLE) await env.REPLIES.delete('rm:' + k);
          return json([...old, ...items.map((x) => x.c)]);
        }
        // f=1: 수동 새로고침(표시와 무관하게 목록 조회)
        const cur = String(url.searchParams.get('c') || ''); const seen = String(url.searchParams.get('m') || '');
        const items = [];
        if (!cur) for (const c of old) items.push({ id: 'L' + (await hash32(c)), c, t: 0 });
        let next = null;
        if (url.searchParams.get('f') === '1' || (mk && mk !== seen)) { const r = await listReplies(env, k, cur); items.push(...r.items); next = r.cursor; }
        return json({ items, cursor: next, m: mk && markAge(mk) > MARK_SETTLE ? mk : null });
      }
      // 호스트: 저장까지 끝낸 응답 삭제
      if (req.method === 'POST' && url.pathname === '/replies/ack') {
        let body; try { body = await req.json(); } catch { return json({ error: 'BAD_JSON' }, 400); }
        const k = String(body.k || ''); const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter((x) => /^L?[0-9a-f]{32}$/.test(x)).slice(0, PAGE * 2);
        if (!/^[0-9a-f]{32}$/.test(k)) return json({ error: 'BAD_KEY' }, 400);
        const legacy = new Set(ids.filter((x) => x[0] === 'L').map((x) => x.slice(1)));
        if (legacy.size) {
          const rest = []; for (const c of parseBox(await env.REPLIES.get(k))) if (!legacy.has(await hash32(c))) rest.push(c);
          if (rest.length) await env.REPLIES.put(k, JSON.stringify(rest), { expirationTtl: TTL30 }); else await env.REPLIES.delete(k);
        }
        for (const id of ids) if (id[0] !== 'L') await env.REPLIES.delete('r:' + k + ':' + id);
        return json({ ok: true });
      }

      // 기기 이전: 압축 백업 넣기 (TTL 7일). 꺼내기 v=2 → 새 기기가 적용까지 끝낸 뒤 /backup/ack 로 삭제, v 없음(옛 앱) → 읽기 1회
      if (req.method === 'POST' && url.pathname === '/backup') {
        let body; try { body = await req.json(); } catch { return json({ error: 'BAD_JSON' }, 400); }
        const k = String(body.k || ''), j = String(body.j || '');
        if (!/^[a-z0-9]{8,24}$/.test(k)) return json({ error: 'BAD_KEY' }, 400);
        if (!/^[A-Za-z0-9_-]{20,2000000}$/.test(j)) return json({ error: 'BAD_DATA' }, 400);
        await env.REPLIES.put('bk:' + k, j, { expirationTtl: 60 * 60 * 24 * 7 });
        return json({ ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/backup') {
        const k = String(url.searchParams.get('k') || '');
        if (!/^[a-z0-9]{8,24}$/.test(k)) return json({ error: 'BAD_KEY' }, 400);
        const j = await env.REPLIES.get('bk:' + k);
        if (!j) return json({});
        if (url.searchParams.get('v') !== '2') await env.REPLIES.delete('bk:' + k);
        return json({ j });
      }
      if (req.method === 'POST' && url.pathname === '/backup/ack') {
        let body; try { body = await req.json(); } catch { return json({ error: 'BAD_JSON' }, 400); }
        const k = String(body.k || '');
        if (!/^[a-z0-9]{8,24}$/.test(k)) return json({ error: 'BAD_KEY' }, 400);
        await env.REPLIES.delete('bk:' + k);
        return json({ ok: true });
      }

      // 짧은 초대링크(#i=) — 카카오톡 모바일 패킷 10K 한도 회피: 카드에는 코드만 싣고 페이로드는 여기서 조회 (TTL 400일, 삭제 없음)
      if (req.method === 'POST' && url.pathname === '/invite') {
        let body; try { body = await req.json(); } catch { return json({ error: 'BAD_JSON' }, 400); }
        const k = String(body.k || ''), code = String(body.code || '');
        if (!/^[a-z0-9]{10,24}$/.test(k)) return json({ error: 'BAD_KEY' }, 400);
        if (!/^[A-Za-z0-9_-]{20,20000}$/.test(code)) return json({ error: 'BAD_CODE' }, 400);
        await env.REPLIES.put('iv:' + k, code, { expirationTtl: 60 * 60 * 24 * 400 });
        return json({ ok: true });
      }
      if (req.method === 'GET' && url.pathname === '/invite') {
        const k = String(url.searchParams.get('k') || '');
        if (!/^[a-z0-9]{10,24}$/.test(k)) return json({ error: 'BAD_KEY' }, 400);
        const code = await env.REPLIES.get('iv:' + k);
        if (!code) return json({ error: 'NOT_FOUND' }, 404);
        return json({ code });
      }

      // 청첩장 썸네일 프록시 — 카카오 스크레이퍼를 차단하는 CDN 우회 (이미지 전용 · 실패 시 기본 이미지로 리다이렉트)
      if (req.method === 'GET' && url.pathname === '/img') {
        const FALLBACK = 'https://shin-nyum.github.io/ieum/og-image3.jpg';
        const u = String(url.searchParams.get('u') || '');
        if (!/^https:\/\/[^\s]{8,600}$/.test(u)) return Response.redirect(FALLBACK, 302);
        try {
          const r = await fetch(u, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; SM-S926N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36', 'Accept': 'image/*,*/*;q=0.8' },
            cf: { cacheTtl: 86400, cacheEverything: true },
          });
          const ct = r.headers.get('content-type') || '';
          const len = parseInt(r.headers.get('content-length') || '0', 10);
          if (!r.ok || !ct.startsWith('image/') || len > 4000000) return Response.redirect(FALLBACK, 302);
          return new Response(r.body, { headers: { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400', ...CORS } });
        } catch (e) { return Response.redirect(FALLBACK, 302); }
      }

      // 청첩장 페이지 프록시 — 공개 CORS 프록시(corsproxy.io 등)가 유료화·불통이라 자체 경유. HTML만, 2MB까지, 저장하지 않음.
      if (req.method === 'GET' && url.pathname === '/page') {
        const u = String(url.searchParams.get('u') || '');
        if (!/^https?:\/\/[^\s]{6,600}$/.test(u) || /^https?:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[|0\.)/i.test(u)) return json({ error: 'BAD_URL' }, 400);
        try {
          const r = await fetch(u, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; SM-S926N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Mobile Safari/537.36',
                       'Accept': 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'Accept-Language': 'ko-KR,ko;q=0.9' },
            redirect: 'follow', signal: AbortSignal.timeout(10000), cf: { cacheTtl: 300, cacheEverything: true },
          });
          const ct = r.headers.get('content-type') || '';
          if (!r.ok) return json({ error: 'UPSTREAM', status: r.status }, 502);
          if (!/text\/html|application\/xhtml/i.test(ct)) return json({ error: 'NOT_HTML' }, 415);
          const buf = await r.arrayBuffer();
          return new Response(buf.byteLength > 2000000 ? buf.slice(0, 2000000) : buf, {
            headers: { 'Content-Type': ct, 'Cache-Control': 'no-store', 'X-Final-Url': r.url, 'Access-Control-Expose-Headers': 'X-Final-Url', ...CORS } });
        } catch (e) { return json({ error: 'FETCH_FAIL', detail: String(e && e.message || e).slice(0, 120) }, 502); }
      }

      // 네이티브 앱 OTA 웹 번들 프록시 — 앱 WebView는 자기 오리진(shin-nyum.github.io) 요청을 로컬 서버가 가로채므로
      // GitHub Pages의 최신 파일은 이 경유로만 받을 수 있다. 경로 화이트리스트 + 짧은 엣지 캐시.
      if (req.method === 'GET' && url.pathname === '/web') {
        const p = String(url.searchParams.get('p') || '');
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}(\/[A-Za-z0-9._-]{1,80}){0,3}$/.test(p) || p.includes('..')) return json({ error: 'BAD_PATH' }, 400);
        const r = await fetch('https://shin-nyum.github.io/ieum/' + p, { cf: { cacheTtl: 60, cacheEverything: true } });
        if (!r.ok) return json({ error: 'UPSTREAM', status: r.status }, 502);
        const ct = r.headers.get('content-type') || 'application/octet-stream';
        return new Response(r.body, { headers: { 'Content-Type': ct, 'Cache-Control': 'no-store', ...CORS } });
      }

      // 루트(/) = 카카오톡 공유 메시지 하단 '이음' 앱 이름·아이콘의 이동처(카카오 디벨로퍼스 [제품 링크 관리] 기본 웹 도메인을 이 워커로 지정).
      // 카카오는 이 링크를 끄거나 바꾸는 옵션이 없어 '눌러도 아무 일 없게' 만든다: 카카오톡 인앱 브라우저면 즉시 닫고, 그 밖엔 뒤로 가거나 빈 화면.
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/') {
        const html = '<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
          + '<meta name="robots" content="noindex,nofollow"><title>이음</title>'
          + '<style>html,body{margin:0;height:100%;background:#f2f2f2;font-family:-apple-system,BlinkMacSystemFont,"Malgun Gothic",sans-serif}'
          + '#m{display:none;position:fixed;inset:0;align-items:center;justify-content:center;color:#666;font-size:16px;text-align:center;padding:24px;line-height:1.6}</style>'
          + '<script>(function(){var ua=navigator.userAgent||"";'
          + 'if(/KAKAOTALK/i.test(ua)){location.replace(/iPhone|iPad|iPod/i.test(ua)?"kakaoweb://closeBrowser":"kakaotalk://inappbrowser/close");}'
          + 'else{try{if(history.length>1)history.back();}catch(e){}}'
          + 'setTimeout(function(){var m=document.getElementById("m");if(m&&document.visibilityState==="visible")m.style.display="flex";},700);})();</script>'
          + '</head><body><div id="m">이 화면은 닫으셔도 돼요.</div></body></html>';
        return new Response(req.method === 'HEAD' ? null : html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'X-Robots-Tag': 'noindex, nofollow' } });
      }

      return json({ error: 'NOT_FOUND' }, 404);
    } catch (e) {
      return json({ error: 'INTERNAL', detail: String(e && e.message || e) }, 500);
    }
  },
};
