# 이음 응답 릴레이 (5분 배포)

'호스트에게 알리기'를 **공유창 없이** 호스트의 이음으로 바로 전달하는 우체통 서버.
결제 워커와 달리 **비밀키·사업자 불필요** — Cloudflare 무료 플랜으로 충분.

## 배포

```bash
cd relay-worker
npx wrangler kv namespace create REPLIES   # 출력된 id를 wrangler.toml에 붙여넣기
npx wrangler deploy                        # → https://ieum-relay.<계정>.workers.dev
```

## 앱 연결 (한 줄)

index.html의 `const RELAY={ url:'' }` 에 워커 주소를 넣고 커밋·푸시:

```js
const RELAY={ url:'https://ieum-relay.<계정>.workers.dev' };
```

비어 있으면 기존 #g= 링크 공유 폴백으로 동작 (아무 변화 없음).

## 동작·프라이버시

- 하객: POST /reply `{k, code}` — k=행사키의 SHA-256 해시 32자(서버는 이름·행사 원문을 모름),
  code=#g= 딥링크와 동일한 b64url 페이로드.
- 저장(v133): 응답 1건 = 키 1개 `r:<k>:<내용 해시>` — 여러 하객이 동시에 보내도 서로 덮어쓰지 않고, 같은 내용을 다시 보내도 1건. `rm:<k>`는 '새 응답 있음' 표시(목록 조회 횟수 절약).
- 호스트(v133): GET /replies?k=…&v=2 → `{items:[{id,c,t}],cursor,m}` → 폰에 저장 → POST /replies/ack `{k,ids}` → **그때 서버에서 삭제**. 저장 전에 끊기면 서버에 남아 다음에 다시 받는다. 미수신분은 30일 후 자동 소멸.
- 옛 앱(v132 이하): `v` 없이 조회하면 예전처럼 배열로 주고 즉시 삭제. 옛 방식으로 쌓인 응답도 새 앱이 함께 받는다.
- 기기 이전: GET /backup?k=…&v=2 는 지우지 않고, 복원이 끝난 뒤 POST /backup/ack `{k}` 로 삭제(미완료분 7일 후 소멸).
- 전달에 실패하면 하객 화면에 '아직 전달되지 않았어요'로 표시하고 앱을 다시 열 때 자동 재전달(v133 — 카카오톡 공유창을 자동으로 열지 않음).
- 개인정보처리방침(앱 내 DOC.privacy·privacy.html)에 임시 경유 고지 문구 반영됨.

## 검증

```bash
npx wrangler dev
curl -X POST localhost:8787/reply -H 'Content-Type: application/json' \
  -d '{"k":"0123456789abcdef0123456789abcdef","code":"eyJ0ZXN0IjoxfQ"}'
curl 'localhost:8787/replies?k=0123456789abcdef0123456789abcdef&v=2'   # {"items":[{"id":…,"c":"eyJ0ZXN0IjoxfQ"}],…} — 확인(ack) 전까지 계속 나옴
curl 'localhost:8787/replies?k=0123456789abcdef0123456789abcdef'        # 옛 앱 방식: ["eyJ0ZXN0IjoxfQ"] 반환 후 삭제
```
