// 凭据过期策略回归（2026-11-26 用户报「bug 一直没修复」的真正根因）
//
// 现象：占位账号（自动建档、无密语）的 claimToken 有 30 天 TTL。到期后：
//   · 起占仍可匿名（本机）→ 排盘看着正常
//   · 但解读要读记录 → 凭据过期 → 403/401；记录同步 → 401
//   → 界面表现为「AI 不能用」，且用户**没有任何重新登录入口**（占位账号无密码）→ 永久卡死。
//   线上实况：凭据 11-13 过期，之后每次解读都失败（日志 403→401→401）。
//
// 修法：占位账号的凭据在**本机/内网来源**下不按时间过期；公网/非可信来源仍按过期失效
//       （W38 加固保留）。正式账号（有密语）依旧 30 天过期——它们可以重新登录换新。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const PORT = 3093;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-token-'));
const DB = path.join(TMP, 'guanwei.db');
let proc: ChildProcess | null = null;

async function waitReady(ms = 40000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error('后端未就绪:' + PORT);
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** 直接改库：把某用户凭据置为过期（模拟 30 天到期） */
function expireToken(username: string, { dropToken = false } = {}): string {
  const db = new DatabaseSync(DB);
  try {
    if (dropToken) db.prepare('UPDATE users SET token_expires = ? WHERE username = ?').run(Date.now() - 86400000, username);
    else db.prepare('UPDATE users SET token_expires = ? WHERE username = ?').run(Date.now() - 86400000, username);
    const row = db.prepare('SELECT token FROM users WHERE username = ?').get(username) as any;
    return row?.token ? String(row.token) : '';
  } finally { db.close(); }
}

function passHashOf(username: string): string {
  const db = new DatabaseSync(DB, { readOnly: true });
  try { return String((db.prepare('SELECT pass_hash FROM users WHERE username = ?').get(username) as any)?.pass_hash || ''); }
  finally { db.close(); }
}

beforeAll(async () => {
  proc = spawn('npx', ['tsx', 'src/index.ts'], {
    cwd: path.join(process.cwd(), 'server'),
    env: {
      ...process.env,
      PORT: String(PORT), HOST: '127.0.0.1',
      GUANWEI_DATA_DIR: TMP, GUANWEI_DB_FILE: DB, GUANWEI_USERS_DB: path.join(TMP, 'legacy.json'),
      // 置空所有 provider key（.env 不覆盖已定义变量）→ 解读止于 503，测试不触网
      LLM_PROVIDER: 'deepseek',
      LLM_DEEPSEEK_KEY: '', LLM_GEMINI_KEY: '', LLM_GROQ_KEY: '', LLM_QWEN_KEY: '', LLM_CUSTOM_KEY: '',
      GUANWEI_RATE_AI: '1000', GUANWEI_RATE_AUTH: '1000', GUANWEI_RATE_GENERIC: '5000',
    },
    stdio: 'ignore',
  });
  await waitReady();
}, 90000);

afterAll(() => {
  try { proc?.kill(); } catch { /* ignore */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('凭据过期策略', () => {
  it('占位账号（无密语）凭据过期后：本机来源仍可读档案与记录', async () => {
    const name = '占位过期' + Date.now().toString().slice(-4);
    // 起占（本机匿名）→ 自动建档，占位账号
    const d = await post(BASE + '/api/divine', { username: name, artId: 'xiaoliuren', inputs: { mode: 'time', m: 3, d: 5, h: 6 } });
    expect(d.status).toBe(200);
    const { divineId } = await d.json();
    expect(passHashOf(name), '应为占位账号').toBe('');

    const token = expireToken(name);            // 模拟 30 天到期
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    // ① 档案可读（原来 401）
    const prof = await fetch(`${BASE}/api/users/${encodeURIComponent(name)}/profile`, { headers: { 'X-Guanwei-Token': token } });
    expect(prof.status, '占位账号过期凭据在本机应仍可用').toBe(200);
    // ② 记录同步可写（原来 401）
    const sync = await fetch(`${BASE}/api/users/${encodeURIComponent(name)}/records`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Guanwei-Token': token },
      body: JSON.stringify({ records: [] }),
    });
    expect(sync.status).toBe(200);
    // ③ 历史可读、详情可读
    const hist = await fetch(`${BASE}/api/divine?username=${encodeURIComponent(name)}`, { headers: { 'X-Guanwei-Token': token } });
    expect(hist.status).toBe(200);
    const detail = await fetch(`${BASE}/api/divine/${divineId}?username=${encodeURIComponent(name)}`, { headers: { 'X-Guanwei-Token': token } });
    expect(detail.status).toBe(200);
    // ④ 解读通过鉴权（AI 未配置 → 503，而非 401/403）
    const interp = await post(`${BASE}/api/ai/interpret`, { artId: 'xiaoliuren', divineId, question: '测试' }, { 'X-Guanwei-Token': token });
    expect([200, 503], '应通过鉴权（止于 AI 配置，而非鉴权）').toContain(interp.status);
  }, 30000);

  it('同一过期凭据来自公网：仍按失效处理（W38 加固保留）', async () => {
    const name = '占位公网' + Date.now().toString().slice(-4);
    const d = await post(BASE + '/api/divine', { username: name, artId: 'liuyao', inputs: {} });
    expect(d.status).toBe(200);
    const token = expireToken(name);
    const res = await fetch(`${BASE}/api/users/${encodeURIComponent(name)}/profile`, {
      headers: { 'X-Guanwei-Token': token, 'X-Forwarded-For': '203.0.113.9' },
    });
    expect(res.status, '公网来源的过期凭据必须失效').toBe(401);
  });

  it('错误凭据依旧无效（占位账号亦然）', async () => {
    const name = '占位错凭据' + Date.now().toString().slice(-4);
    const d = await post(BASE + '/api/divine', { username: name, artId: 'liuyao', inputs: {} });
    expect(d.status).toBe(200);
    const res = await fetch(`${BASE}/api/users/${encodeURIComponent(name)}/profile`, {
      headers: { 'X-Guanwei-Token': 'a'.repeat(64) },
    });
    expect(res.status).toBe(401);
  });

  it('正式账号（有密语）过期凭据仍失效：需重新登录', async () => {
    const name = '正式过期' + Date.now().toString().slice(-4);
    const reg = await post(`${BASE}/api/users/register`, { username: name, password: 'pw123456' });
    expect(reg.status).toBe(200);
    const { token } = await reg.json();
    expect(passHashOf(name), '应为正式账号').not.toBe('');
    expireToken(name);
    const blocked = await fetch(`${BASE}/api/users/${encodeURIComponent(name)}/profile`, { headers: { 'X-Guanwei-Token': token } });
    expect(blocked.status, '正式账号过期后必须重新登录').toBe(401);
    // 重新登录 → 新凭据可用
    const relogin = await post(`${BASE}/api/users/login`, { username: name, password: 'pw123456' });
    expect(relogin.status).toBe(200);
    const fresh = (await relogin.json()).token;
    const ok = await fetch(`${BASE}/api/users/${encodeURIComponent(name)}/profile`, { headers: { 'X-Guanwei-Token': fresh } });
    expect(ok.status).toBe(200);
  });
});
