// Cloudflare Workers 진입점: D1 바인딩(env.DB)을 app.handle에 넘김
import { handle } from './app.js';

export default {
  async fetch(request, env) {
    return handle(request, env.DB);
  },
};
