import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CHROME = process.env.CHROME_PATH || 'google-chrome';

const MOCK_FEATURES = {
  score: 49,
  subscores: { engagement: 41, safety: 88, reach: 89, hook: 60, clarity: 91 },
  issues: [
    { lever: 'reply-bait', subscore: 'engagement', impact: 0.2, severity: 'high' },
    { lever: 'no-media', subscore: 'reach', impact: 0.08, severity: 'medium' },
  ],
  critique: null,
  fixesAvailable: 2,
  tier: 'free',
  predictionSource: 'features',
  version: '0.1.0',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function startStaticServer() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    try {
      const body = await readFile(join(ROOT, path));
      res.writeHead(200, { 'content-type': MIME[extname(path)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function withPage({ width, height, url }, fn) {
  const userData = `/tmp/chrome-smoke-${width}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const proc = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--window-size=${width},${height}`,
    `--user-data-dir=${userData}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('chrome start timeout: ' + buf)), 20000);
    proc.stderr.on('data', (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
    proc.on('exit', (c) => { clearTimeout(t); reject(new Error('chrome exit ' + c + ' ' + buf)); });
  });

  const browserWs = new WebSocket(wsUrl);
  await new Promise((res, rej) => { browserWs.onopen = res; browserWs.onerror = rej; });
  let nextId = 1;
  const pending = new Map();
  browserWs.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    browserWs.send(JSON.stringify(payload));
  });

  const { targetInfos } = await send('Target.getTargets');
  let pageTarget = targetInfos.find((t) => t.type === 'page');
  if (!pageTarget) {
    const created = await send('Target.createTarget', { url: 'about:blank' });
    pageTarget = { targetId: created.targetId };
  }
  const { sessionId } = await send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
  const pageSend = (method, params = {}) => send(method, params, sessionId);
  await pageSend('Page.enable');
  await pageSend('Runtime.enable');
  await pageSend('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: width <= 500,
  });
  await pageSend('Page.navigate', { url });
  for (let i = 0; i < 50; i++) {
    const r = await pageSend('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
    if (r.result?.value === 'complete') break;
    await sleep(100);
  }
  await sleep(300);

  const page = {
    eval: async (expression) => {
      const r = await pageSend('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception || {}));
      }
      return r.result?.value;
    },
    sleep,
  };

  try {
    await fn(page);
  } finally {
    try { browserWs.close(); } catch {}
    proc.kill('SIGKILL');
  }
}

async function mockScore(page, payload) {
  await page.eval(`(() => {
    const payload = ${JSON.stringify(payload)};
    window.fetch = async (url) => {
      if (String(url).includes('/api/v1/score')) {
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };
  })()`);
}

async function scoreDraft(page, text, payload = MOCK_FEATURES) {
  await mockScore(page, payload);
  await page.eval(`(() => {
    const t = document.querySelector('#draft');
    t.value = ${JSON.stringify(text)};
    t.dispatchEvent(new Event('input'));
    document.querySelector('#scoreBtn').click();
  })()`);
  for (let i = 0; i < 120; i++) {
    const ready = await page.eval(`(() => {
      const plain = document.querySelector('#scorePlain')?.textContent || '';
      const btn = document.querySelector('#scoreBtn');
      const lines = document.querySelectorAll('#result .tline.done').length;
      return plain.includes('/100') && btn && !btn.disabled && lines > 8;
    })()`);
    if (ready) break;
    await sleep(150);
  }
}

test('UI smoke: scores a draft from a mocked API and labels a basic-rules grade', async () => {
  const server = await startStaticServer();
  const { port } = server.address();
  try {
    await withPage({ width: 1280, height: 900, url: `http://127.0.0.1:${port}/` }, async (page) => {
      const lede = await page.eval(`document.querySelector('.lede')?.textContent || ''`);
      assert.match(lede, /score an x draft/i);

      await scoreDraft(page, 'Shipping a tiny terminal UI for scoring X drafts before you post.');
      const state = await page.eval(`({
        plain: document.querySelector('#scorePlain')?.textContent || '',
        boot: document.querySelector('#boot')?.innerText || '',
        result: document.querySelector('#result')?.innerText || '',
        scoreBtn: !!document.querySelector('#scoreBtn'),
      })`);
      assert.equal(state.scoreBtn, true);
      assert.match(state.plain, /49\/100/);
      assert.match(state.plain, /basic rules/);
      assert.match(state.boot, /basic rules/);
      assert.doesNotMatch(state.boot, /asking the model/);
      assert.match(state.result, /grade · basic rules/);
      assert.doesNotMatch(state.result, /biggest problem/);
      assert.doesNotMatch(state.result, /\bactions\b/);
      assert.doesNotMatch(state.result, /\bbookmarks\b/);
      assert.doesNotMatch(state.result, /\bsignals\b/);
    });
  } finally {
    server.close();
  }
});

test('UI smoke: shows likes and bookmarks on separate rows when the API sends them', async () => {
  const server = await startStaticServer();
  const { port } = server.address();
  const payload = {
    ...MOCK_FEATURES,
    probabilities: { like: 0.021, reply: 0.006, retweet: 0.004, bookmark: 0.034 },
    issues: [
      { lever: 'dm-bait', subscore: 'engagement', impact: 0.18, severity: 'high', message: 'comment-for-DM asks get marked down' },
    ],
    line1Artifact: true,
    textOnlyHumor: true,
    critique: 'The opener is concrete, but the DM ask undercuts the joke.',
    predictionSource: 'hybrid',
  };
  try {
    await withPage({ width: 1280, height: 900, url: `http://127.0.0.1:${port}/` }, async (page) => {
      await scoreDraft(page, 'the build failed in 11 seconds. ship it anyway.', payload);
      const state = await page.eval(`({
        plain: document.querySelector('#scorePlain')?.textContent || '',
        boot: document.querySelector('#boot')?.innerText || '',
        result: document.querySelector('#result')?.innerText || '',
      })`);
      assert.match(state.result, /\bactions\b/);
      assert.match(state.result, /\blikes\b/);
      assert.match(state.result, /\bbookmarks\b/);
      assert.match(state.result, /2\.1%/);
      assert.match(state.result, /3\.4%/);
      assert.match(state.plain, /likes 2\.1%/);
      assert.match(state.plain, /bookmarks 3\.4%/);
      assert.match(state.result, /DM bait/);
      assert.match(state.result, /comment-for-DM asks get marked down/);
      assert.match(state.result, /\bsignals\b/);
      assert.match(state.result, /line 1 opens with a concrete artifact/);
      assert.match(state.result, /short text-only humor/);
      assert.match(state.boot, /bookmarks scored separately/);
      assert.match(state.result, /biggest problem/);
    });
  } finally {
    server.close();
  }
});

test('UI smoke: accepts bookmark aliases and keeps likes separate', async () => {
  const server = await startStaticServer();
  const { port } = server.address();
  const payload = {
    ...MOCK_FEATURES,
    actions: { likes: 18, replies: 9, reposts: 4, saves: 29 },
    rewards: ['specific reply prompt'],
    issues: [{ lever: 'no-line1-artifact', subscore: 'hook', impact: 0.1, severity: 'medium' }],
  };
  try {
    await withPage({ width: 1280, height: 900, url: `http://127.0.0.1:${port}/` }, async (page) => {
      await scoreDraft(page, 'what broke in prod last night?', payload);
      const result = await page.eval(`document.querySelector('#result')?.innerText || ''`);
      assert.match(result, /\blikes\b/);
      assert.match(result, /\bbookmarks\b/);
      assert.match(result, /\b18\b/);
      assert.match(result, /\b29\b/);
      assert.match(result, /no line 1 artifact/);
      assert.match(result, /specific reply prompt/);
    });
  } finally {
    server.close();
  }
});

test('UI smoke: 390px layout keeps the score control and readout on screen', async () => {
  const server = await startStaticServer();
  const { port } = server.address();
  try {
    await withPage({ width: 390, height: 844, url: `http://127.0.0.1:${port}/` }, async (page) => {
      const landing = await page.eval(`({
        width: window.innerWidth,
        scoreVisible: (() => {
          const b = document.querySelector('#scoreBtn');
          if (!b) return false;
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= window.innerWidth + 1;
        })(),
      })`);
      assert.equal(landing.width, 390);
      assert.equal(landing.scoreVisible, true);

      await scoreDraft(page, 'Shipping a tiny terminal UI for scoring X drafts before you post.');
      const layout = await page.eval(`({
        result: document.querySelector('#result')?.innerText || '',
        resultRight: document.querySelector('#result')?.getBoundingClientRect().right || 0,
        resultScroll: document.querySelector('#result')?.scrollWidth || 0,
        resultClient: document.querySelector('#result')?.clientWidth || 0,
        inner: window.innerWidth,
        verdictVisible: (document.querySelector('#result')?.innerText || '').includes("won't carry this far")
          || (document.querySelector('#result')?.innerText || '').includes('weak spots'),
      })`);
      assert.match(layout.result, /weak/);
      assert.match(layout.result, /weak spots/);
      assert.equal(layout.verdictVisible, true);
      assert.ok(layout.resultRight <= layout.inner + 1, `result right ${layout.resultRight} exceeds ${layout.inner}`);
      assert.ok(layout.resultScroll <= layout.resultClient + 2, `readout still clips: scroll ${layout.resultScroll} > client ${layout.resultClient}`);
    });
  } finally {
    server.close();
  }
});

test('UI smoke: 390px layout keeps bookmark and signal rows on screen', async () => {
  const server = await startStaticServer();
  const { port } = server.address();
  const payload = {
    ...MOCK_FEATURES,
    probabilities: { like: 0.021, reply: 0.006, retweet: 0.004, bookmark: 0.034 },
    issues: [{ lever: 'dm-bait', subscore: 'engagement', impact: 0.18, severity: 'high' }],
    line1Artifact: true,
    textOnlyHumor: true,
  };
  try {
    await withPage({ width: 390, height: 844, url: `http://127.0.0.1:${port}/` }, async (page) => {
      await scoreDraft(page, 'the build failed in 11 seconds. ship it anyway.', payload);
      const layout = await page.eval(`({
        result: document.querySelector('#result')?.innerText || '',
        resultRight: document.querySelector('#result')?.getBoundingClientRect().right || 0,
        resultScroll: document.querySelector('#result')?.scrollWidth || 0,
        resultClient: document.querySelector('#result')?.clientWidth || 0,
        inner: window.innerWidth,
      })`);
      assert.match(layout.result, /\blikes\b/);
      assert.match(layout.result, /\bbookmarks\b/);
      assert.match(layout.result, /DM bait/);
      assert.match(layout.result, /text-only humor/);
      assert.ok(layout.resultRight <= layout.inner + 1, `result right ${layout.resultRight} exceeds ${layout.inner}`);
      assert.ok(layout.resultScroll <= layout.resultClient + 2, `readout still clips: scroll ${layout.resultScroll} > client ${layout.resultClient}`);
    });
  } finally {
    server.close();
  }
});
