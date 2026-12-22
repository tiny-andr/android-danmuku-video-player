#!/usr/bin/env node
'use strict';

// bplayer-test-hook v1 的零依赖 Node 客户端 + CLI。
// 模块：const { createClient, TestHookError, EXIT } = require('./bplayer-test-client.cjs');
// CLI：node probe/bplayer-test-client.cjs health|state|action <name> [jsonArgs]
// 令牌只从 BPLAYER_TEST_TOKEN 环境变量读取，绝不接受 --token 参数、不打印到输出。

const http = require('node:http');
const https = require('node:https');

const EXIT = { OK: 0, USAGE: 2, TRANSPORT: 3, AUTH: 4, ACTION: 5, VERSION: 6 };
const DEFAULT_URL = 'http://127.0.0.1:9333';

class TestHookError extends Error {
  constructor(code, message, status) {
    super(message || code);
    this.name = 'TestHookError';
    this.code = code || 'INTERNAL';
    this.status = typeof status === 'number' ? status : null;
  }
}

function createClient(options = {}) {
  const url = options.url !== undefined ? options.url : (process.env.BPLAYER_TEST_URL || DEFAULT_URL);
  const token = options.token !== undefined ? options.token : process.env.BPLAYER_TEST_TOKEN;
  const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : 20000;

  function request(method, requestPath, body) {
    return new Promise((resolve, reject) => {
      if (typeof token !== 'string' || token.length === 0) {
        reject(new TestHookError('NO_TOKEN', '缺少 BPLAYER_TEST_TOKEN 环境变量'));
        return;
      }
      let base;
      try {
        base = new URL(url);
      } catch (error) {
        reject(new TestHookError('UNREACHABLE', '测试口地址无效'));
        return;
      }
      if (base.protocol !== 'http:' && base.protocol !== 'https:') {
        reject(new TestHookError('UNREACHABLE', '测试口地址必须是 http 或 https'));
        return;
      }
      const target = new URL(requestPath, base);
      const transport = target.protocol === 'https:' ? https : http;
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const headers = {
        'X-BPlayer-Test-Token': token,
        'Accept': 'application/json',
      };
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
      }
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        if (error) reject(error); else resolve(value);
      };
      let timedOut = false;
      const req = transport.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        method,
        path: target.pathname + target.search,
        headers,
        agent: false,
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', () => finish(new TestHookError('UNREACHABLE', '读取测试口响应失败')));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let envelope;
          try {
            envelope = JSON.parse(text);
          } catch (error) {
            finish(new TestHookError('BAD_RESPONSE', '测试口响应不是合法 JSON', res.statusCode));
            return;
          }
          if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || typeof envelope.ok !== 'boolean') {
            finish(new TestHookError('BAD_RESPONSE', '测试口响应信封格式不符', res.statusCode));
            return;
          }
          if (!envelope.ok) {
            const detail = envelope.error && typeof envelope.error === 'object' ? envelope.error : {};
            const code = typeof detail.code === 'string' && detail.code ? detail.code : 'INTERNAL';
            const message = typeof detail.message === 'string' && detail.message ? detail.message : '测试口返回错误';
            finish(new TestHookError(code, message, res.statusCode));
            return;
          }
          if (!Object.prototype.hasOwnProperty.call(envelope, 'result')) {
            finish(new TestHookError('BAD_RESPONSE', '测试口响应缺少 result', res.statusCode));
            return;
          }
          finish(null, { status: res.statusCode, result: envelope.result });
        });
      });
      req.setTimeout(timeoutMs, () => {
        timedOut = true;
        req.destroy(new TestHookError('TIMEOUT', '测试口请求超时'));
      });
      req.on('error', (error) => {
        if (error instanceof TestHookError) {
          finish(error);
          return;
        }
        if (timedOut) {
          finish(new TestHookError('TIMEOUT', '测试口请求超时'));
          return;
        }
        finish(new TestHookError('UNREACHABLE', '无法连接测试口：' + (error.code || error.message)));
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function health() {
    const response = await request('GET', '/v1/health');
    const result = response.result;
    if (!result || typeof result !== 'object' || result.apiVersion !== 1) {
      const actual = result && typeof result === 'object' ? result.apiVersion : undefined;
      throw new TestHookError('API_VERSION', '测试口 API 版本不兼容：期望 1，实际 ' + actual, response.status);
    }
    return result;
  }

  async function state() {
    const response = await request('GET', '/v1/state');
    const result = response.result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new TestHookError('BAD_RESPONSE', '状态响应格式不符', response.status);
    }
    if (result.apiVersion !== 1) {
      throw new TestHookError('API_VERSION', '测试口 API 版本不兼容：期望 1，实际 ' + result.apiVersion, response.status);
    }
    return result;
  }

  async function action(name, args = {}) {
    const response = await request('POST', '/v1/action', { name, args: args === undefined ? {} : args });
    return response.result;
  }

  async function waitFor(predicate, waitOptions = {}) {
    const limit = waitOptions.timeoutMs !== undefined ? waitOptions.timeoutMs : 15000;
    const interval = waitOptions.intervalMs !== undefined ? waitOptions.intervalMs : 150;
    const start = Date.now();
    while (true) {
      const current = await state();
      if (predicate(current)) return current;
      const elapsed = Date.now() - start;
      if (elapsed >= limit) throw new TestHookError('TIMEOUT', '等待状态超时');
      const delay = Math.max(0, Math.min(interval, limit - elapsed));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  return { health, state, action, waitFor };
}

const USAGE = '用法：node probe/bplayer-test-client.cjs health | state | action <name> [jsonArgs]（令牌只读 BPLAYER_TEST_TOKEN 环境变量）';

function exitCodeFor(error) {
  const code = error && error.code;
  if (code === 'NO_TOKEN' || code === 'USAGE') return EXIT.USAGE;
  if (code === 'UNREACHABLE' || code === 'TIMEOUT' || code === 'BAD_RESPONSE') return EXIT.TRANSPORT;
  if (code === 'API_VERSION') return EXIT.VERSION;
  if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || code === 'TEST_MODE_DISABLED') return EXIT.AUTH;
  if (error && (error.status === 401 || error.status === 403)) return EXIT.AUTH;
  return EXIT.ACTION;
}

function scrub(text, token) {
  if (typeof token !== 'string' || token.length < 8) return text;
  return text.split(token).join('[REDACTED]');
}

async function runCli(argv) {
  if (argv.some((arg) => arg === '--token' || arg.startsWith('--token='))) {
    throw new TestHookError('USAGE', '令牌只能通过 BPLAYER_TEST_TOKEN 环境变量提供');
  }
  const command = argv[0];
  if (command !== 'health' && command !== 'state' && command !== 'action') {
    throw new TestHookError('USAGE', USAGE);
  }
  let actionName = null;
  let actionArgs = {};
  if (command === 'action') {
    actionName = argv[1];
    if (typeof actionName !== 'string' || !actionName) throw new TestHookError('USAGE', USAGE);
    if (argv[2] !== undefined) {
      try {
        actionArgs = JSON.parse(argv[2]);
      } catch (error) {
        throw new TestHookError('USAGE', 'jsonArgs 不是合法 JSON');
      }
    }
  }
  const client = createClient();
  if (command === 'health') return client.health();
  if (command === 'state') return client.state();
  return client.action(actionName, actionArgs);
}

async function cliMain(argv) {
  const token = process.env.BPLAYER_TEST_TOKEN || '';
  try {
    const result = await runCli(argv);
    process.stdout.write(scrub(JSON.stringify({ ok: true, result }), token) + '\n');
    return EXIT.OK;
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : 'INTERNAL';
    const message = error && error.message ? String(error.message) : '未知错误';
    const envelope = JSON.stringify({ ok: false, error: { code, message } });
    process.stderr.write(scrub(envelope, token) + '\n');
    return exitCodeFor(error);
  }
}

module.exports = { createClient, TestHookError, EXIT };

if (require.main === module) {
  cliMain(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, () => {
    process.stderr.write(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: '未知错误' } }) + '\n');
    process.exitCode = EXIT.ACTION;
  });
}
