// 冒烟测试：用真实 HTTP 回环与桩模型驱动宿主半，不访问网络、不调用真实模型。
// 覆盖 0.4.x 用到的接口契约：webServer.register / llm.prepareCall / agentDefaultModel.currentSelection。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

import { apply, name, inject } from '../lib/index.js';

const VERDICT = {
  checks: [
    { index: 1, pass: true, evidence: '本科，5 年经验', reason: '达标' },
    { index: 2, pass: true, evidence: '彩妆产品开发', reason: '达标' },
    { index: 3, pass: true, evidence: '主导新品上市', reason: '达标' },
  ],
  summary: '三关全部通过',
};

function makeHarness(root, { verdict = VERDICT } = {}) {
  const routes = new Map();
  const disposers = [];
  const seen = [];
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    webServer: {
      port: 0,
      register(route) {
        assert.equal(route.kind, 'exact');
        routes.set(route.path, route.handler);
        return () => routes.delete(route.path);
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'test-provider', model: 'mock-model' }),
    },
    llm: {
      async prepareCall(route, signal) {
        assert.deepEqual(route, { provider: 'test-provider', model: 'mock-model' });
        assert.ok(signal instanceof AbortSignal);
        const config = { provider: route.provider, model: route.model };
        return {
          config,
          stream(options) {
            seen.push(options);
            const text = JSON.stringify(verdict);
            return (async function* () {
              yield { type: 'text-delta', text: text.slice(0, 10) };
              yield { type: 'text-delta', text: text.slice(10) };
              yield { type: 'block-end', block: { type: 'text', text: '' } };
              yield {
                type: 'usage',
                usage: { inputTokens: 120, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
              };
            })();
          },
        };
      },
    },
  };
  apply(ctx, { root });
  return {
    routes,
    seen,
    close() {
      for (const dispose of disposers.splice(0).reverse()) dispose();
    },
  };
}

async function withServer(root, fn) {
  const h = makeHarness(root);
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    const handler = h.routes.get(path);
    if (!handler) { res.writeHead(404); res.end('not found'); return; }
    handler(req, res);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base, h);
  } finally {
    await new Promise((done) => server.close(done));
    h.close();
  }
}

test('插件元数据与 0.4 注入声明', () => {
  assert.equal(name, 'recruit-console');
  assert.deepEqual(inject, ['webServer', 'llm', 'agentDefaultModel']);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, 'recruit-console');
  assert.match(pkg.engines.dsh, />=0\.4\.0-rc\.1/);
});

test('状态路由与判定路由在桩宿主上可端到端工作', async () => {
  const root = mkdtempSync(join(tmpdir(), 'recruit-console-smoke-'));
  process.env.RECRUIT_CONSOLE_ROOT = root;
  try {
    await withServer(root, async (base, h) => {
      const stateRes = await fetch(`${base}/plugins/recruit-console/api/state`);
      assert.equal(stateRes.status, 200);
      const state = await stateRes.json();
      assert.equal(state.ok, true);
      assert.equal(state.state.greetEnabled, false);
      assert.equal(state.root, root);
      assert.ok(Array.isArray(state.profiles));

      const profileId = state.profiles[0].id;
      const judgeRes = await fetch(`${base}/plugins/recruit-console/api/judge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          profileId,
          resumeText: '姓名：测试候选人。本科，化妆品相关专业，5 年彩妆产品开发经验，主导底妆新品上市与包材、文案定位。',
        }),
      });
      assert.equal(judgeRes.status, 200);
      const result = await judgeRes.json();
      assert.equal(result.ok, true);
      assert.equal(result.pass, true);
      assert.equal(result.failedCheck, null);
      assert.equal(result.model, 'test-provider/mock-model');
      assert.equal(h.seen.length, 1);
      // 0.4 的 prepared.stream 会保留 prepared.config；插件附加 system/messages 不改变路由键。
      assert.equal(h.seen[0].provider, 'test-provider');
      assert.equal(h.seen[0].model, 'mock-model');
      assert.ok(Array.isArray(h.seen[0].messages));
      assert.equal(typeof h.seen[0].system, 'string');
    });
  } finally {
    delete process.env.RECRUIT_CONSOLE_ROOT;
    rmSync(root, { recursive: true, force: true });
  }
});
