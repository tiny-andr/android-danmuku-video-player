#!/usr/bin/env node
'use strict';

// 安全门检查：debug 无 extra 或 release 包（即使带 extra）时，回环测试口必须完全不可用。
// 用法：node probe/test-hook-gate.cjs default-off|release-no-hooks
// 判据：连续 3 次 health() 都必须是传输层失败（UNREACHABLE/TIMEOUT/BAD_RESPONSE）；
// 一旦拿到 ok:true 或任何 JSON 信封（如 UNAUTHORIZED）都说明端口在监听，直接失败。

const { createClient } = require('./bplayer-test-client.cjs');

const mode = process.argv[2];
if (mode !== 'default-off' && mode !== 'release-no-hooks') {
  console.error('usage: node probe/test-hook-gate.cjs default-off|release-no-hooks');
  process.exit(2);
}

const TRANSPORT_CODES = new Set(['UNREACHABLE', 'TIMEOUT', 'BAD_RESPONSE']);

(async () => {
  // 固定 dummy 令牌：不读取真实令牌；若服务竟在监听，带错令牌会返回 UNAUTHORIZED JSON → 判定失败。
  const client = createClient({ token: '0'.repeat(32), timeoutMs: 1500 });
  for (let attempt = 0; attempt < 3; attempt++) {
    let response = null;
    try {
      response = await client.health();
    } catch (error) {
      const code = error && error.code;
      if (TRANSPORT_CODES.has(code) && (error.status === null || error.status === undefined)) continue;
      console.error('GATE_FAIL ' + mode + ' unexpected response code=' + code + ' status=' + (error && error.status));
      process.exit(1);
    }
    if (response) {
      console.error('GATE_FAIL ' + mode + ' test hook unexpectedly reachable (apiVersion=' + response.apiVersion + ')');
      process.exit(1);
    }
  }
  console.log('GATE_PASS ' + mode);
})().catch((error) => {
  console.error('GATE_FAIL ' + mode + ' ' + (error && error.message ? error.message : String(error)));
  process.exit(1);
});
