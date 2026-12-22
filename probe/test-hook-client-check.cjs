const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Node 测试客户端 / CLI 的纯 Node 检查（npm run check:test-hooks 的一环）：
// 用本机假 HTTP 服务验证信封、错误映射、超时、waitFor 与 CLI 退出码，不碰设备、零第三方依赖。

const clientPath = path.join(__dirname, 'bplayer-test-client.cjs');
const { createClient, TestHookError, EXIT } = require(clientPath);

const TOKEN = 'secret-token-0123456789abcdef0123456789abcdef';

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push({ method: req.method, url: req.url, headers: req.headers, body });
        handler(req, res, body);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        server,
        port,
        url: 'http://127.0.0.1:' + port,
        requests,
        close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }),
      });
    });
  });
}

function send(res, status, payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(text);
}

function envFor(url, token) {
  const env = { ...process.env };
  delete env.BPLAYER_TEST_URL;
  delete env.BPLAYER_TEST_TOKEN;
  if (url !== undefined) env.BPLAYER_TEST_URL = url;
  if (token !== undefined) env.BPLAYER_TEST_TOKEN = token;
  return env;
}

// 假服务器跑在本进程的事件循环里，子进程必须异步 spawn（spawnSync 会阻塞父进程事件循环，服务器无法应答）。
function cli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [clientPath, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 15000);
    child.on('error', (error) => { clearTimeout(timer); resolve({ status: null, stdout, stderr, error }); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

function assertNoToken(result) {
  assert.ok(!String(result.stdout || '').includes(TOKEN), 'stdout 不得包含令牌');
  assert.ok(!String(result.stderr || '').includes(TOKEN), 'stderr 不得包含令牌');
}

async function expectClientError(promise, code, status) {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, '预期失败：' + code);
  assert.ok(caught instanceof TestHookError, '错误必须是 TestHookError，实际：' + caught);
  assert.equal(caught.code, code);
  if (status !== undefined) assert.equal(caught.status, status);
  assert.ok(!String(caught.message).includes(TOKEN), '错误消息不得包含令牌');
  return caught;
}

function unusedPort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

(async () => {
  assert.deepEqual(EXIT, { OK: 0, USAGE: 2, TRANSPORT: 3, AUTH: 4, ACTION: 5, VERSION: 6 });

  // ---- 成功路径与请求格式 ----
  {
    const fake = await startServer((req, res, body) => {
      if (req.url === '/v1/health') return send(res, 200, { ok: true, result: { service: 'bplayer-test-hook', apiVersion: 1, appVersion: '0.2.9', buildKind: 'debug 1222-0210' } });
      if (req.url === '/v1/state') return send(res, 200, { ok: true, result: { apiVersion: 1, native: { foreground: true }, page: { testMode: true } } });
      if (req.url === '/v1/action') {
        const parsed = JSON.parse(body);
        if (parsed.name === 'pause') return send(res, 200, { ok: true, result: { paused: true } });
        return send(res, 400, { ok: false, error: { code: 'UNKNOWN_ACTION', message: 'bad' } });
      }
      return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'nope' } });
    });
    try {
      const client = createClient({ url: fake.url, token: TOKEN, timeoutMs: 2000 });
      const health = await client.health();
      assert.equal(health.apiVersion, 1);
      assert.equal(health.service, 'bplayer-test-hook');
      const state = await client.state();
      assert.equal(state.apiVersion, 1);
      assert.equal(state.page.testMode, true);
      const result = await client.action('pause', {});
      assert.deepEqual(result, { paused: true });
      assert.equal(fake.requests.length, 3);
      assert.equal(fake.requests[0].method, 'GET');
      assert.equal(fake.requests[0].url, '/v1/health');
      assert.equal(fake.requests[0].headers['x-bplayer-test-token'], TOKEN);
      assert.equal(fake.requests[1].method, 'GET');
      assert.equal(fake.requests[1].url, '/v1/state');
      assert.equal(fake.requests[1].headers['x-bplayer-test-token'], TOKEN);
      assert.equal(fake.requests[2].method, 'POST');
      assert.equal(fake.requests[2].url, '/v1/action');
      assert.equal(fake.requests[2].headers['content-type'], 'application/json');
      assert.equal(fake.requests[2].headers['x-bplayer-test-token'], TOKEN);
      assert.equal(fake.requests[2].body, '{"name":"pause","args":{}}');
    } finally {
      await fake.close();
    }
  }

  // ---- 错误映射 ----
  {
    let mode = 'unauthorized';
    const fake = await startServer((req, res) => {
      if (mode === 'unauthorized') return send(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: '缺少或错误的测试令牌' } });
      if (mode === 'forbidden') return send(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '不允许的请求来源' } });
      if (mode === 'notfound') return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '找不到控件：x' } });
      if (mode === 'nonjson') return send(res, 200, '<html>not json</html>');
      if (mode === 'slow') { setTimeout(() => send(res, 200, { ok: true, result: { apiVersion: 1 } }), 260); return; }
      if (mode === 'version') return send(res, 200, { ok: true, result: { service: 'bplayer-test-hook', apiVersion: 2 } });
      return send(res, 500, { ok: false, error: { code: 'INTERNAL', message: 'boom' } });
    });
    try {
      const client = createClient({ url: fake.url, token: TOKEN, timeoutMs: 2000 });
      const unauthorized = await expectClientError(client.health(), 'UNAUTHORIZED', 401);
      assert.ok(unauthorized instanceof Error);
      mode = 'forbidden';
      await expectClientError(client.health(), 'FORBIDDEN', 403);
      mode = 'notfound';
      await expectClientError(client.action('click', { testId: 'missing' }), 'NOT_FOUND', 404);
      mode = 'internal';
      await expectClientError(client.action('pause', {}), 'INTERNAL', 500);
      mode = 'nonjson';
      await expectClientError(client.health(), 'BAD_RESPONSE');
      mode = 'version';
      await expectClientError(client.health(), 'API_VERSION');
      mode = 'slow';
      const slow = createClient({ url: fake.url, token: TOKEN, timeoutMs: 120 });
      await expectClientError(slow.health(), 'TIMEOUT');
    } finally {
      await fake.close();
    }
  }
  {
    const port = await unusedPort();
    const client = createClient({ url: 'http://127.0.0.1:' + port, token: TOKEN, timeoutMs: 1000 });
    await expectClientError(client.health(), 'UNREACHABLE');
  }
  {
    const client = createClient({ url: 'http://127.0.0.1:1', timeoutMs: 1000 });
    await expectClientError(client.health(), 'NO_TOKEN');
  }

  // ---- waitFor ----
  {
    let stateCalls = 0;
    const fake = await startServer((req, res) => {
      stateCalls++;
      send(res, 200, { ok: true, result: { apiVersion: 1, ready: stateCalls >= 3 } });
    });
    try {
      const client = createClient({ url: fake.url, token: TOKEN, timeoutMs: 1000 });
      const state = await client.waitFor((s) => s.ready, { timeoutMs: 2000, intervalMs: 20 });
      assert.equal(state.ready, true);
      assert.equal(stateCalls, 3);
    } finally {
      await fake.close();
    }
  }
  {
    const fake = await startServer((req, res) => {
      send(res, 200, { ok: true, result: { apiVersion: 1, ready: false } });
    });
    try {
      const client = createClient({ url: fake.url, token: TOKEN, timeoutMs: 1000 });
      const start = Date.now();
      await expectClientError(client.waitFor((s) => s.ready, { timeoutMs: 250, intervalMs: 40 }), 'TIMEOUT');
      const elapsed = Date.now() - start;
      assert.ok(elapsed >= 200 && elapsed < 2500, 'waitFor 超时耗时应接近 timeoutMs，实际 ' + elapsed);
    } finally {
      await fake.close();
    }
  }

  // ---- CLI ----
  {
    const fake = await startServer((req, res, body) => {
      if (req.url === '/v1/health') return send(res, 200, { ok: true, result: { service: 'bplayer-test-hook', apiVersion: 1, appVersion: '0.2.9', buildKind: 'debug 1222-0210' } });
      if (req.url === '/v1/state') return send(res, 200, { ok: true, result: { apiVersion: 1, native: { foreground: true }, page: { testMode: true } } });
      if (req.url === '/v1/action') {
        const parsed = JSON.parse(body);
        if (parsed.name === 'play') return send(res, 200, { ok: true, result: { paused: false } });
        return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '找不到控件：missing' } });
      }
      return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'nope' } });
    });
    try {
      const okEnv = envFor(fake.url, TOKEN);
      const state = await cli(['state'], okEnv);
      assertNoToken(state);
      assert.equal(state.status, EXIT.OK, state.stderr);
      const parsedState = JSON.parse(state.stdout);
      assert.equal(parsedState.ok, true);
      assert.equal(parsedState.result.apiVersion, 1);

      const health = await cli(['health'], okEnv);
      assertNoToken(health);
      assert.equal(health.status, EXIT.OK, health.stderr);
      assert.equal(JSON.parse(health.stdout).result.apiVersion, 1);

      const action = await cli(['action', 'play', '{}'], okEnv);
      assertNoToken(action);
      assert.equal(action.status, EXIT.OK, action.stderr);
      assert.deepEqual(JSON.parse(action.stdout), { ok: true, result: { paused: false } });

      const missingToken = await cli(['state'], envFor(fake.url));
      assert.equal(missingToken.status, EXIT.USAGE);
      assert.ok(missingToken.stderr.includes('BPLAYER_TEST_TOKEN'), '缺少令牌时 stderr 必须提示环境变量');
      assert.equal(JSON.parse(missingToken.stderr).error.code, 'NO_TOKEN');
      assert.equal(missingToken.stdout, '');

      const tokenArg = await cli(['--token', 'x', 'state'], okEnv);
      assertNoToken(tokenArg);
      assert.equal(tokenArg.status, EXIT.USAGE);
      assert.equal(tokenArg.stdout, '');

      const tokenArg2 = await cli(['state', '--token', 'x'], okEnv);
      assert.equal(tokenArg2.status, EXIT.USAGE);

      const notFound = await cli(['action', 'click', '{"testId":"missing"}'], okEnv);
      assertNoToken(notFound);
      assert.equal(notFound.status, EXIT.ACTION);
      assert.equal(JSON.parse(notFound.stderr).error.code, 'NOT_FOUND');
      assert.equal(notFound.stdout, '');

      const badArgs = await cli(['action', 'click', '{bad'], okEnv);
      assert.equal(badArgs.status, EXIT.USAGE);
      assert.equal(badArgs.stdout, '');
    } finally {
      await fake.close();
    }
  }
  {
    const auth = await startServer((req, res) => send(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: '缺少或错误的测试令牌' } }));
    try {
      const result = await cli(['state'], envFor(auth.url, TOKEN));
      assertNoToken(result);
      assert.equal(result.status, EXIT.AUTH);
      assert.equal(JSON.parse(result.stderr).error.code, 'UNAUTHORIZED');
    } finally {
      await auth.close();
    }
  }
  {
    const version = await startServer((req, res) => send(res, 200, { ok: true, result: { service: 'bplayer-test-hook', apiVersion: 2 } }));
    try {
      const result = await cli(['health'], envFor(version.url, TOKEN));
      assertNoToken(result);
      assert.equal(result.status, EXIT.VERSION);
      assert.equal(JSON.parse(result.stderr).error.code, 'API_VERSION');
    } finally {
      await version.close();
    }
  }
  {
    const port = await unusedPort();
    const result = await cli(['state'], envFor('http://127.0.0.1:' + port, TOKEN));
    assertNoToken(result);
    assert.equal(result.status, EXIT.TRANSPORT);
    assert.equal(JSON.parse(result.stderr).error.code, 'UNREACHABLE');
  }

  console.log('Test hook client: passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
