// 개발 전용 로컬 서버 (배포에 쓰지 않음)
// 실제 Worker 코드(worker/src/app.js의 handle)를 node:http로 감싸고,
// worker/test/d1-shim.mjs(node:sqlite 메모리 DB + 0001_init.sql·0002_auth.sql 적용)로 D1을 흉내 냅니다.
// 메모리 DB라 서버를 끄면 계정·기록이 모두 사라집니다.
// 실행: node dev-server.mjs  → http://127.0.0.1:8787
// 화면: python3 -m http.server 8000 → http://localhost:8000/?api=http://127.0.0.1:8787#plan
import http from 'node:http';
import { handle } from './worker/src/app.js';
import { createD1 } from './worker/test/d1-shim.mjs';

const PORT = Number(process.env.PORT || 8787);
const db = createD1();

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const method = req.method || 'GET';
    const request = new Request(`http://127.0.0.1:${PORT}${req.url}`, {
      method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body,
    });
    const out = await handle(request, db);
    const outHeaders = {};
    out.headers.forEach((v, k) => { outHeaders[k] = v; });
    res.writeHead(out.status, outHeaders);
    res.end(Buffer.from(await out.arrayBuffer()));
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'internal_error', message: 'dev-server 오류' }));
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`dev API on http://127.0.0.1:${PORT}`));
