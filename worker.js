// 极简 OAuth 回调中转站。ponytail: 无框架，单个文件，用 Web 标准 API。
const TTL = 600;

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

const SUCCESS_PAGE =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>授权成功</title></head>' +
  '<body style="font-family:system-ui;text-align:center;padding-top:4rem;background:#f7f7f7">' +
  '<h1>✅ 授权成功</h1><p>请返回游戏继续。</p></body></html>';

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url);

    // API_KEY 未配置时：游戏接口 503（防忘配密钥裸奔）；回调必须放行，否则玩家看不到成功页
    if (!env.API_KEY && url.pathname !== '/callback') {
      return json(503, { error: 'API_KEY not configured' });
    }
    // /callback 是钉钉服务器回调，无法携带自定义 header，必须跳过 API_KEY 校验
    if (env.API_KEY && url.pathname !== '/callback' && request.headers.get('X-API-KEY') !== env.API_KEY) {
      return json(401, { error: 'unauthorized' });
    }

    if (url.pathname === '/api/register') {
      if (request.method !== 'POST') return json(405, { error: 'method not allowed' });

      let token;
      try {
        ({ token } = await request.json());
      } catch {
        return json(400, { error: 'invalid json' });
      }
      if (!token) return json(400, { error: 'token required' });

      await env.AUTH_KV.put(token, '', { expirationTtl: TTL });
      return json(200, { ok: true });
    }

    if (url.pathname === '/callback') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');

      // ponytail: 不校验 state 是否已注册，直接覆盖写；保留 10 分钟 TTL。
      if (code && state) {
        await env.AUTH_KV.put(state, code, { expirationTtl: TTL });
      }

      return new Response(SUCCESS_PAGE, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    if (url.pathname === '/api/query') {
      if (request.method !== 'GET') return json(405, { error: 'method not allowed' });

      const token = url.searchParams.get('token');
      if (!token) return json(400, { error: 'token required' });

      const value = await env.AUTH_KV.get(token);
      if (value === null) return json(200, { status: 'expired' });
      if (value === '') return json(200, { status: 'pending' });

      await env.AUTH_KV.delete(token); // 一次性：拿到 code 即删，防重复使用
      return json(200, { status: 'success', code: value });
    }

    return json(404, { error: 'not found' });
  },
};

export default worker;

// 自检：SELF_CHECK=1 node worker.js 运行，失败则进程退出码 1（可直接进 CI）。
if (typeof process !== 'undefined' && process.env.SELF_CHECK === '1') {
  const store = new Map();
  const env = {
    API_KEY: 'k',
    AUTH_KV: {
      put: (k, v) => store.set(k, v),
      get: (k) => (store.has(k) ? store.get(k) : null),
      delete: (k) => store.delete(k),
    },
  };
  const req = (p, { method = 'GET', key = 'k', body } = {}) =>
    new Request(`https://x.test${p}`, { method, headers: key === null ? {} : { 'X-API-KEY': key }, body });
  const j = (r) => r.json();

  const run = async () => {
    let bad = 0;
    const check = (cond, name) => {
      if (!cond) {
        bad++;
        console.error('FAIL:', name);
      }
    };
    check((await worker.fetch(req('/api/register', { method: 'POST', body: '{"token":"t"}' }), env)).status === 200, 'register 200');
    check((await j(await worker.fetch(req('/api/query?token=t'), env))).status === 'pending', 'pending');
    await worker.fetch(req('/callback?code=abc&state=t'), env);
    const ok = await j(await worker.fetch(req('/api/query?token=t'), env));
    check(ok.status === 'success' && ok.code === 'abc', 'success+code');
    check((await j(await worker.fetch(req('/api/query?token=t'), env))).status === 'expired', 'expired after delete');
    check((await worker.fetch(req('/api/query?token=t', { key: 'bad' }), env)).status === 401, '401 bad key');
    check((await worker.fetch(req('/api/register', { method: 'POST', body: 'not json' }), env)).status === 400, '400 bad json');
    // 回调必须跳过 API_KEY 校验（钉钉服务器无法携带自定义 header）
    check((await worker.fetch(req('/callback?code=abc&state=t', { key: null }), env)).status === 200, 'callback 无密钥放行');
    check((await worker.fetch(req('/callback?code=abc&state=t', { key: 'bad' }), env)).status === 200, 'callback 错密钥也放行');
    check((await worker.fetch(req('/callback', { key: null }), env)).status === 200, 'callback 缺参仍成功页');
    // 无密钥时：回调仍返回成功页，游戏接口 503
    const noKey = { API_KEY: undefined, AUTH_KV: env.AUTH_KV };
    check((await worker.fetch(req('/callback?code=x&state=t', { key: null }), noKey)).status === 200, 'callback 放行（无密钥）');
    check((await worker.fetch(req('/api/query?token=t', { key: null }), noKey)).status === 503, '无密钥时 query 503');
    // API_KEY 为空字符串也算未配置
    check((await worker.fetch(req('/api/query?token=t'), { ...env, API_KEY: '' })).status === 503, '空密钥视为未配置');
    // 完整流程：register -> pending -> callback -> success -> expired
    await worker.fetch(req('/api/register', { method: 'POST', body: '{"token":"flow"}' }), env);
    check((await j(await worker.fetch(req('/api/query?token=flow'), env))).status === 'pending', '流程 pending');
    await worker.fetch(req('/callback?code=xyz&state=flow', { key: null }), env);
    const flow = await j(await worker.fetch(req('/api/query?token=flow'), env));
    check(flow.status === 'success' && flow.code === 'xyz', '流程 success+code');
    check((await j(await worker.fetch(req('/api/query?token=flow'), env))).status === 'expired', '流程 expired');
    if (bad) process.exitCode = 1;
    else console.log('self-check ok');
  };
  run();
}