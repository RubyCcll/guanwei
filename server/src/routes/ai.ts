// AI 解读路由：/api/ai/interpret（非流式）+ /api/ai/interpret/stream（SSE）
import { Router } from 'express';
import { resolveTokenUser } from '../services/auth.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildMessages, buildReportMessages, buildStep1Messages, buildStep2Messages } from '../services/promptBuilder.js';
import { chatOnce, chatStream, activeProvider, providerStatus, lastFinishReason } from '../services/llmProvider.js';
import { getDivination, attachReport, markAiFailed, createDivination } from '../services/divineStore.js';
import { chartCalc, CHART_ARTS } from '../../../shared/core/engine/chart.js';
import { getUser, createUserIfAbsent, newToken } from '../services/usersStore.js';
import { allowAnonymous } from '../services/auth.js';
import { verifyRelatives, fixFamilyRelatives } from '../services/relativesCheck.js';
import { orchestrateZiweiDeep } from '../services/orchestrator.js';
import { MINGPAN_TEMPLATE } from '../services/promptBuilder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 请求 token → 用户名（统一走 services/auth：含 tokenExpires 校验，2026-09 修 P1-1）
function authedUsername(req: any): string | null {
  return resolveTokenUser(req)?.username ?? null;
}


// 解读归属校验：正式账号须本人 token；占位账号仅限「可信内网来源」无 token 访问
// （2026-09 修 P0-2：原实现 catch 分支 fail-open，读库失败即放行，配合无鉴权建档可跨用户读档案/耗 AI 额度）
function canReadChart(req: any, recUsername: string): boolean {
  // 解读 = 读取排盘记录 + 消耗 owner 的 LLM 额度：一律须持凭据（2026-09 W38 收紧）
  const authed = authedUsername(req);
  return !!authed && authed === recUsername;
}

const MINGPAN_ARTS = ['bazi', 'ziwei', 'astrology'];

/**
 * 解析「本次解读所依据的盘面」。
 *
 * 为什么需要它（2026-10-14 修）：解读原先强制要求 divineId 对应的记录存在，于是
 * 「本地存档记录 / 换过数据库（如 Docker 卷）/ 记录被清理」时点解读必然 400 DIVINE_NOT_FOUND，
 * 用户侧表现为「AI 不能用了」（实际是记录对不上，与 Key 无关）。
 *
 * 安全取舍：仍**不接受**前端直传 resultRaw（v6 的加固保留），改为让调用方带上**原始起占参数**
 * `inputs`，由服务端用同一引擎重算（引擎是唯一事实来源）并补建一条记录，报告照常落库。
 * 归属沿用 divine 路由口径：有 token 以 token 用户为准；无 token 仅限本机/内网（allowAnonymous）。
 */
function resolveChartForInterpret(req: any, body: any): { ok: true; recId: string; resultRaw: unknown; recProfile: unknown; artId: string; kind: 'mingpan' | 'zhanwen'; owner: string } | { ok: false; status: number; error: string; message: string } {
  const artId = String(body?.artId || '');
  const divineId = body?.divineId ? String(body.divineId) : '';
  const authed = authedUsername(req);

  if (divineId) {
    const rec = getDivination(divineId);
    if (rec) {
      if (!canReadChart(req, rec.username)) return { ok: false, status: 403, error: 'FORBIDDEN', message: '无权解读该记录：当前登录状态与记录所属账号不一致，请重新入馆（登录）后再试' };
      return { ok: true, recId: rec.id, resultRaw: rec.resultRaw, recProfile: rec.profile, artId, kind: MINGPAN_ARTS.includes(artId) ? 'mingpan' : 'zhanwen', owner: rec.username };
    }
    // 记录不存在 → 落到下方「重算」分支（若有 inputs 且有权限）
  }

  // 无 token 时仅允许可信来源（与起占同一口径）
  if (!authed && !allowAnonymous(req)) {
    return { ok: false, status: 401, error: 'AUTH_REQUIRED', message: '请先入馆（登录）后再解读（公网访问不开放匿名解读；本机访问请刷新页面后重试）' };
  }
  const owner = authed || String(body?.username || '').trim();
  if (!owner) return { ok: false, status: 401, error: 'UNAUTHORIZED', message: '请先入馆（登录）再解读' };
  const inputs = body?.inputs;
  if (!inputs || typeof inputs !== 'object') {
    return divineId
      ? { ok: false, status: 400, error: 'DIVINE_NOT_FOUND', message: '起占记录不存在，且未带上起占参数——请重新起占后再解读' }
      : { ok: false, status: 400, error: 'DIVINE_REQUIRED', message: '请先起占（divineId 缺失）' };
  }
  if (!CHART_ARTS.includes(artId as any)) return { ok: false, status: 400, error: '术无此名', message: '术无此名' };

  // 正式账号（有密语）必须持本人 token，避免自报他人用户名耗其额度
  let user: any = null;
  try { user = getUser(owner); } catch { /* 读失败按占位处理 */ }
  if (!authed && user && user.passHash) {
    return { ok: false, status: 401, error: 'AUTH_REQUIRED', message: '请先入馆（登录）后再解读' };
  }
  if (!user) createUserIfAbsent({ username: owner, token: newToken(), tokenExpires: Date.now() + 30 * 24 * 3600 * 1000 });

  let resultRaw: unknown;
  try {
    resultRaw = chartCalc(artId, inputs);
  } catch (e: any) {
    return { ok: false, status: 400, error: 'DIVINE_FAILED', message: e?.message?.includes('术无此名') ? '术无此名' : '起占参数不合法，无法重算盘面' };
  }
  const kind: 'mingpan' | 'zhanwen' = MINGPAN_ARTS.includes(artId) ? 'mingpan' : 'zhanwen';
  const rec = createDivination({
    username: owner, artId, kind,
    question: body?.question || undefined,
    profileId: String(body?.profileId || 'main'),
    profile: body?.profile || undefined,
    params: inputs,
    resultRaw,
  });
  console.log(`[ai] 记录缺失，已按起占参数服务端重算并补建记录: ${rec.id}（${artId} · ${owner}）`);
  return { ok: true, recId: rec.id, resultRaw, recProfile: body?.profile, artId, kind, owner };
}

// 非流式：token 优先归属
const router = Router();

// Provider 健康状态
router.get('/providers', (_req, res) => {
  res.json({ providers: providerStatus(), active: activeProvider()?.id ?? null });
});

// 非流式解读（保底通道）
router.post('/interpret', async (req, res) => {
  const { artId, question, divineId, semantic, profile, report, fit, username, orchestrate } = req.body;
  if (!artId) return res.status(400).json({ error: '缺少必要参数' });
  try {
    // 盘面来源：既有记录优先；记录缺失时按调用方带来的起占参数服务端重算并补建（见 resolveChartForInterpret）
    const chart = resolveChartForInterpret(req, req.body);
    if (!chart.ok) return res.status(chart.status).json({ error: chart.error, message: chart.message });
    const resultRaw: unknown = chart.resultRaw;
    const recProfile: unknown = chart.recProfile;
    const recId = chart.recId;
    // 真·多 Agent 编排模式（v1：紫微深度三步链式）
    if (orchestrate === 'ziwei-deep' && artId === 'ziwei') {
      const { full } = await orchestrateZiweiDeep(resultRaw, question, MINGPAN_TEMPLATE, (recProfile as any)?.gender || (profile as any)?.gender);
      const parsed2 = parseReport(full, 'mingpan');
      const relErrs2 = verifyRelatives('ziwei', resultRaw, parsed2);
      if (relErrs2.length && relErrs2.length <= 6) {
        console.warn('[ai] 六亲表述矛盾，定向修正:', relErrs2.join('；'));
        const fixed2 = await fixFamilyRelatives('ziwei', resultRaw, parsed2, relErrs2);
        if (fixed2) parsed2.family = fixed2 as any;
      }
      if (parsed2.quality === 'ok') {
        attachReport(recId, parsed2, 'ok');
        return res.json({ provider: activeProvider()?.id, report: parsed2, sections: parseSections(full), orchestrated: true });
      }
      markAiFailed(recId, 'ziwei', 'mingpan', '编排质量未达标', full.slice(0, 4000));
      return res.status(502).json({ error: 'AI_REPORT_INVALID', message: 'AI 输出不符合报告结构，请重试' });
    }
    // 统一报告模式：两步管线（Step1 盘面解析 → Step2 深度报告），Step1 失败降级单步
    const kind = ['bazi', 'ziwei', 'astrology'].includes(artId) ? 'mingpan' : 'zhanwen';
    let step1Text = '';
    try {
      step1Text = await getStep1(recId, artId, question || '', resultRaw, recProfile);
    } catch (e1: any) {
      console.warn('[ai] Step1 盘面解析失败，降级为单步模式:', e1.message);
    }
    const messages = step1Text
      ? buildStep2Messages(artId, question || '', resultRaw, step1Text, recProfile, semantic, fit)
      : buildReportMessages(artId, question || '', resultRaw, profile, semantic, fit);
    const text = await chatOnce(messages);
    const parsed = parseReport(text, kind);
    // 六亲事实校验：模型长输出常编造宫位/主星（如把父母宫写成无主星），检测到矛盾则定向重写 family 区块
    const relErrs = verifyRelatives(artId, resultRaw, parsed);
    if (relErrs.length && relErrs.length <= 6) {
      console.warn('[ai] 六亲表述矛盾，定向修正:', relErrs.join('；'));
      const fixed = await fixFamilyRelatives(artId, resultRaw, parsed, relErrs);
      if (fixed) parsed.family = fixed as any;
    } else if (relErrs.length > 6) {
      console.warn('[ai] 六亲校验异常项过多（' + relErrs.length + ' 条，疑误报），跳过修正:', relErrs.slice(0, 3).join('；'));
    }
    if (parsed.quality === 'poor') {
      console.error('[ai] 输出不符合报告结构，拒绝返回（不入库）');
      markAiFailed(recId, artId, kind, '质量评分未达标', text.slice(0, 4000));
      return res.status(502).json({ error: 'AI_REPORT_INVALID', message: 'AI 输出不符合报告结构，请重试' });
    }
    // 达标 → 报告回写存储（quality=ok 才入库）
    attachReport(recId, parsed, 'ok');
    res.json({ provider: activeProvider()?.id, report: parsed, sections: parseSections(text) });
  } catch (e: any) {
    if (e.message === 'AI_UNCONFIGURED') {
      return res.status(503).json({ error: 'AI_UNCONFIGURED', message: '未配置 AI 服务，请设置 LLM_PROVIDER 与对应 Key' });
    }
    // 透传服务商 HTTP 错误码（401 Key 无效 / 404 模型不存在 / 429 额度限流 / 5xx 故障等），前端给专门引导
    const mapped = mapLlmError(e);
    if (mapped) {
      console.error('[ai/interpret]', e.message);
      return res.status(502).json({ error: mapped.code, message: mapped.message });
    }
    console.error('[ai/interpret]', e);
    res.status(502).json({ error: 'AI_FAILED', message: 'AI 解读暂未应机' });
  }
});

// SSE 流式解读：逐字推送（含 start / done 事件）
router.post('/interpret/stream', async (req, res) => {
  const { artId, question, divineId, semantic, profile, report, fit, username } = req.body;
  if (!artId) {
    res.status(400).json({ error: '缺少必要参数' });
    return;
  }
  // 盘面来源：既有记录优先；记录缺失时按起占参数服务端重算并补建（2026-10-14 修「记录对不上即无法解读」）
  const chart = resolveChartForInterpret(req, req.body);
  if (!chart.ok) {
    res.status(chart.status).json({ error: chart.error, message: chart.message });
    return;
  }
  const recId = chart.recId;
  const recProfile = chart.recProfile;
  const resultRaw = chart.resultRaw;
  try {
    // 两步管线（2026-08-20）：Step1 盘面解析（内部非流式，短输出，带缓存）→ Step2 深度报告（流式）
    let step1Text = '';
    try {
      step1Text = await getStep1(recId, artId, question || '', resultRaw, recProfile);
    } catch (e1: any) {
      console.warn('[ai] Step1 盘面解析失败，降级为单步模式:', e1.message);
      step1Text = '';
    }
    const messages = step1Text
      ? buildStep2Messages(artId, question || '', resultRaw, step1Text, recProfile, semantic, fit)
      : buildReportMessages(artId, question || '', resultRaw, profile, semantic, fit);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.write(`data: ${JSON.stringify({ type: 'start', provider: activeProvider()?.id })}\n\n`);
    let full = '';
    for await (const chunk of chatStream(messages)) {
      full += chunk;
      res.write(`data: ${JSON.stringify({ type: 'char', char: chunk })}\n\n`);
    }
    // 统一结构化报告：后端完成文本清洗与结构归一，前端只做渲染
    const kind2 = ['bazi', 'ziwei', 'astrology'].includes(artId) ? 'mingpan' : 'zhanwen';
    const rep = parseReport(full, kind2);
    // 六亲事实校验与修正（同非流式路径）
    const relErrs = verifyRelatives(artId, resultRaw, rep);
    if (relErrs.length && relErrs.length <= 6) {
      console.warn('[ai/stream] 六亲表述矛盾，定向修正:', relErrs.join('；'));
      const fixed = await fixFamilyRelatives(artId, resultRaw, rep, relErrs);
      if (fixed) rep.family = fixed as any;
    } else if (relErrs.length > 6) {
      console.warn('[ai/stream] 六亲校验异常项过多（' + relErrs.length + ' 条，疑误报），跳过修正:', relErrs.slice(0, 3).join('；'));
    }
    const sections = parseSections(full);
    const truncated = lastFinishReason === 'length';
    // 质量门槛：ok → 报告回写入库；poor/截断 → 不入库 + fail 留档
    if (rep.quality === 'ok' && !truncated) {
      attachReport(recId, rep, 'ok');
    } else {
      const reason = truncated ? '输出截断（finish_reason=length）' : '质量评分未达标';
      markAiFailed(recId, artId, kind2, reason, full.slice(0, 4000));
    }
    res.write(`data: ${JSON.stringify({ type: 'done', report: rep, sections, full, truncated, quality: rep.quality || 'ok' })}\n\n`);
    res.end();
  } catch (e: any) {
    if (e.message === 'AI_UNCONFIGURED') {
      // 流已开始则发送错误事件；否则返回 503
      if (res.headersSent) {
        res.write(`data: ${JSON.stringify({ type: 'error', code: 'AI_UNCONFIGURED', message: '未配置 AI 服务' })}\n\n`);
        res.end();
      } else {
        res.status(503).json({ error: 'AI_UNCONFIGURED' });
      }
      return;
    }
    // 透传服务商 HTTP 错误码，前端给专门引导
    const mapped = mapLlmError(e);
    if (mapped) {
      console.error('[ai/stream]', e.message);
      if (res.headersSent) {
        res.write(`data: ${JSON.stringify({ type: 'error', code: mapped.code, message: mapped.message })}\n\n`);
        res.end();
      } else {
        res.status(502).json({ error: mapped.code, message: mapped.message });
      }
      return;
    }
    console.error('[ai/stream]', e);
    if (res.headersSent) {
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'AI_FAILED', message: 'AI 解读暂未应机' })}\n\n`);
      res.end();
    } else {
      res.status(502).json({ error: 'AI_FAILED' });
    }
  }
});


// 报告解析：按两套 Schema 归一化（命盘类/占问类），字段缺失兜底
interface RawReading { summary: string; keyPoints: string[] }

// ─── Step1 盘面解析缓存 ───
// 同一 divineId + 同一问题复用同一份盘面解析：多次解读的输入一致 → 输出不再互相矛盾
// （Step1 每次调用结果都不同是「一会严格一会宽松」的主因之一）
// 键含日期：prompt 注入了【当前时间 · 事实】，跨日/跨年复用会给出过期的"现在"——按天隔离
const step1Cache = new Map<string, string>();
const STEP1_CACHE_MAX = 300;
async function getStep1(divineId: string, artId: string, question: string, resultRaw: unknown, profile: unknown): Promise<string> {
  const day = new Date().toISOString().slice(0, 10);
  const key = divineId + '|' + day + '|' + (question || '');
  const hit = step1Cache.get(key);
  if (hit) return hit;
  try {
    const text = await chatOnce(buildStep1Messages(artId, question, resultRaw, profile));
    if (step1Cache.size > STEP1_CACHE_MAX) step1Cache.clear();
    step1Cache.set(key, text);
    return text;
  } catch (e: any) {
    console.warn('[ai] Step1 盘面解析失败，降级为单步模式:', e.message);
    return '';
  }
}

export interface AIReportNormalized {
  kind: 'mingpan' | 'zhanwen';
  title: string;
  overview: string;
  rawReading: RawReading;
  character?: { summary: string; traits: { name: string; desc: string }[]; coreConflict?: string; emotion?: string };
  family?: { background?: string; parents?: string; imprint?: string };
  mind?: { action?: string; pattern?: string; growth?: string };
  lifeStages?: { stage: string; age: string; summary: string }[];
  career?: { summary: string; direction: string; advice: string };
  love?: { summary: string; advice: string };
  wealth?: { summary: string; advice: string };
  health?: { summary: string; advice: string };
  situation?: string;
  trend?: string;
  timing?: string;
  advice: string;
  conclusion: string;
  disclaimer: string;
  suitability?: { suitable: boolean | 'partial'; note: string; suggestion: string };
  quality?: 'ok' | 'poor';
}

// 后端文本清洗：剥离 Markdown 格式标记（**、*、#、>、- 等），保留纯文本
function stripMd(s: string): string {
  return s
    .replace(/\*\*/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s*/gm, '')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/^\d+\.\s+/gm, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function str(v: unknown, fb = ''): string {
  return v === undefined || v === null ? fb : stripMd(String(v));
}

// 严格判断输出是否满足 Schema 关键要求（命盘：character+lifeStages 或 career/love/wealth；占问：situation/trend/timing）
function reportMeetsSchema(obj: any, kind: 'mingpan' | 'zhanwen'): boolean {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (kind === 'mingpan') {
    const ch = obj.character;
    const okChar = ch && (typeof ch.summary === 'string' && ch.summary.length > 10 || Array.isArray(ch.traits) && ch.traits.length > 0);
    const okLife = Array.isArray(obj.lifeStages) && obj.lifeStages.length > 0;
    const okDomains = obj.career || obj.love || obj.wealth;
    return okChar && okLife && okDomains;
  }
  return typeof obj.situation === 'string' && obj.situation.length > 10
    && typeof obj.trend === 'string' && obj.trend.length > 10
    && typeof obj.timing === 'string' && obj.timing.length > 10;
}
function stripJson(text: string): string {
  const t = text.trim().replace(/^```json\s*/i, '').replace(/\s*```$/, '');
  return t;
}

export function parseReport(text: string, kind: 'mingpan' | 'zhanwen'): AIReportNormalized {
  const cleaned = text.trim().replace(/^```json\s*/i, '').replace(/```\s*$/, '');
  let obj: any = {};
  try { obj = JSON.parse(cleaned); } catch {
    return { kind, title: '观微解读报告', overview: cleaned, rawReading: { summary: cleaned, keyPoints: [] }, advice: '', conclusion: '', disclaimer: '凡占问所得，仅供修身养性、怡情遣兴之用，不构成决策依据。' };
  }
  if (Array.isArray(obj.chapters) && obj.chapters.length && !obj.rawReading) {
    const body = obj.chapters.map((ch: any) => '【' + (ch.skill || '') + '】' + str(ch.content)).join('\n');
    return {
      kind,
      title: str(obj.title, '观微解读报告'),
      overview: str(obj.overview) || body.slice(0, 200),
      rawReading: { summary: body, keyPoints: [] },
      advice: str(obj.conclusion, ''),
      conclusion: str(obj.conclusion, ''),
      disclaimer: str(obj.disclaimer, '凡占问所得，仅供修身养性、怡情遣兴之用，不构成决策依据。'),
    };
  }
  const raw = (obj.rawReading || {}) as any;
  const out: AIReportNormalized = {
    kind,
    title: str(obj.title, '观微解读报告'),
    overview: str(obj.overview),
    rawReading: { summary: str(raw.summary), keyPoints: Array.isArray(raw.keyPoints) ? raw.keyPoints.map((k: unknown) => String(k)) : [] },
    advice: str(obj.advice),
    conclusion: str(obj.conclusion),
    disclaimer: str(obj.disclaimer, '凡占问所得，仅供修身养性、怡情遣兴之用，不构成决策依据。'),
  };
  if (kind === 'mingpan') {
    const ch = (obj.character || {}) as any;
    out.character = {
      summary: str(ch.summary),
      traits: Array.isArray(ch.traits) ? ch.traits.filter((t: any) => t && t.name).map((t: any) => ({ name: String(t.name), desc: str(t.desc) })) : [],
      coreConflict: str(ch.coreConflict),
      emotion: str(ch.emotion),
    };
    const fam = (obj.family || {}) as any;
    out.family = { background: str(fam.background), parents: str(fam.parents), imprint: str(fam.imprint) };
    const mind = (obj.mind || {}) as any;
    out.mind = { action: str(mind.action), pattern: str(mind.pattern), growth: str(mind.growth) };
    out.lifeStages = Array.isArray(obj.lifeStages) ? obj.lifeStages.filter((s: any) => s && s.stage).map((s: any) => ({ stage: String(s.stage), age: str(s.age), summary: str(s.summary) })) : [];
    const career = (obj.career || {}) as any;
    out.career = { summary: str(career.summary), direction: str(career.direction), advice: str(career.advice) };
    const love = (obj.love || {}) as any;
    out.love = { summary: str(love.summary), advice: str(love.advice) };
    const wealth = (obj.wealth || {}) as any;
    const health = (obj.health || {}) as any;
    out.health = { summary: str(health.summary), advice: str(health.advice) };
    out.wealth = { summary: str(wealth.summary), advice: str(wealth.advice) };
  } else {
    out.situation = str(obj.situation);
    out.trend = str(obj.trend);
    out.timing = str(obj.timing);
  }
  // 兜底：AI 返回的自定义字段（如 minggong/dayun/liunian）转为通用章节，保证任何输出都有结构化展示
  const KNOWN = new Set(['title', 'overview', 'rawReading', 'character', 'family', 'mind', 'lifeStages', 'career', 'love', 'wealth', 'health', 'advice', 'conclusion', 'disclaimer', 'suitability', 'situation', 'trend', 'timing', 'chapters', 'sections', 'kind']);
  const extra: { skill: string; content: string }[] = [];
  Object.keys(obj).forEach((k: string) => {
    if (KNOWN.has(k)) return;
    const v = obj[k];
    if (typeof v === 'string' && v.length > 10) extra.push({ skill: k, content: v });
  });
  if (extra.length) (out as any).extraSections = extra;
  const sui = (obj.suitability || {}) as any;
  if (obj.suitability) {
    out.suitability = {
      suitable: sui.suitable === true || sui.suitable === 'partial' ? sui.suitable : false,
      note: str(sui.note),
      suggestion: str(sui.suggestion),
    };
  }
  // 质量评分：关键字段缺失/为空 -> poor（前端据此提示本次解读可能不完整）
  let score = 0;
  const has = (v: unknown) => typeof v === 'string' && stripMd(v).length > 10;
  if (has(out.overview)) score += 15;
  if (out.rawReading && (has(out.rawReading.summary) || (out.rawReading.keyPoints?.length || 0) > 0)) score += 15;
  if (kind === 'mingpan') {
    if (out.character && (has(out.character.summary) || (out.character.traits?.length || 0) > 0)) score += 20;
    if (out.lifeStages && out.lifeStages.length > 0 && out.lifeStages.some(s => has(s.summary))) score += 20;
    if (has(out.career?.summary) || has(out.love?.summary) || has(out.wealth?.summary)) score += 15;
    if (has(out.health?.summary)) score += 5;
    // 模板要求的扩展维度（原生家庭 / 心智模式）：AI 已认真展开的内容不应被丢弃或判劣
    if (out.family && (has(out.family.background) || has(out.family.parents) || has(out.family.imprint))) score += 5;
    if (out.mind && (has(out.mind.action) || has(out.mind.pattern) || has(out.mind.growth))) score += 5;
  } else {
    if (has(out.situation)) score += 20;
    if (has(out.trend)) score += 20;
    if (has(out.timing)) score += 15;
  }
  if (has(out.advice)) score += 10;
  if (has(out.conclusion)) score += 5;
  out.quality = score >= 60 ? 'ok' : 'poor';
  return out;
}
export function parseSections(text: string): { title: string; content: string }[] {
  const cleaned = text.trim().replace(/^```json\s*/i, '').replace(/\s*```$/, '');
  try {
    const obj = JSON.parse(cleaned);
    if (Array.isArray(obj.sections)) {
      return obj.sections.filter((s: any) => s && s.title && s.content).map((s: any) => ({ title: String(s.title), content: String(s.content) }));
    }
    // 结构化报告 JSON → 多章节（兼容旧 JS 不读 report 字段时也能分节展示）
    const out: { title: string; content: string }[] = [];
    const str = (v: unknown): string => (typeof v === 'string' ? v : v ? JSON.stringify(v) : '');
    const push = (t: string, v: unknown) => { const s = str(v); if (s && s.length > 2) out.push({ title: t, content: s }); };
    push('总览', obj.overview);
    if (obj.rawReading) push('原始解读', typeof obj.rawReading === 'string' ? obj.rawReading : obj.rawReading.summary);
    if (obj.character) {
      const ch = obj.character;
      const traits = Array.isArray(ch.traits) ? ch.traits.map((t: any) => t?.name + '：' + (t?.desc || '')).join('\n') : '';
      push('性格', ch.summary + (traits ? '\n' + traits : ''));
    }
    if (obj.family) {
      const fam = obj.family;
      const parts = [fam.background && '家境与氛围：' + fam.background, fam.parents && '父母关系：' + fam.parents, fam.imprint && '家庭印记：' + fam.imprint].filter(Boolean);
      push('原生家庭', parts.join('\n\n'));
    }
    if (obj.mind) {
      const mind = obj.mind;
      const parts = [mind.action && '行动力与坚持：' + mind.action, mind.pattern && '行为循环：' + mind.pattern, mind.growth && '成长方向：' + mind.growth].filter(Boolean);
      push('心智与行动模式', parts.join('\n\n'));
    }
    if (Array.isArray(obj.lifeStages)) push('人生阶段', obj.lifeStages.map((s: any) => '【' + s.stage + (s.age ? '（' + s.age + '）' : '') + '】' + s.summary).join('\n'));
    if (obj.career) push('事业', (obj.career.summary || '') + (obj.career.direction ? '\n方向：' + obj.career.direction : '') + (obj.career.advice ? '\n建议：' + obj.career.advice : ''));
    if (obj.love) push('爱情', (obj.love.summary || '') + (obj.love.advice ? '\n建议：' + obj.love.advice : ''));
    if (obj.wealth) push('财富', (obj.wealth.summary || '') + (obj.wealth.advice ? '\n建议：' + obj.wealth.advice : ''));
    push('现状', obj.situation);
    push('趋势', obj.trend);
    push('时机', obj.timing);
    push('建议', obj.advice);
    push('结语', obj.conclusion);
    push('声明', obj.disclaimer);
    if (out.length) return out;
  } catch { /* 非 JSON，走散文兜底 */ }
  // 兜底：整段为一节
  return [{ title: 'AI 参详', content: cleaned || 'AI 未返回内容' }];
}

// LLM 服务商 HTTP 错误 → 用户可行动的引导码（AI_HTTP_401 等透传给前端）
export function mapLlmError(e: any): { code: string; message: string } | null {
  const m = /^AI_HTTP_(\d{3})$/.exec(String(e?.message || ''));
  if (!m) return null;
  const status = Number(m[1]);
  switch (status) {
    case 401: return { code: 'AI_HTTP_401', message: 'API Key 无效或已过期——请检查 server/.env 中的 Key 是否正确（guanwei doctor 可自检）' };
    case 403: return { code: 'AI_HTTP_403', message: 'API Key 无权限访问该模型——请检查账号权限或更换模型' };
    case 404: return { code: 'AI_HTTP_404', message: '模型不存在或模型名有误——请检查 .env 中 LLM_*_MODEL 配置' };
    case 402:
    case 429: return { code: 'AI_HTTP_429', message: '请求过于频繁或额度不足——请稍后重试，或检查服务商账户余额' };
    case 500:
    case 502:
    case 503:
    case 504: return { code: 'AI_HTTP_' + status, message: 'AI 服务商暂时不可用——请稍后重试' };
    default: return { code: 'AI_HTTP_' + status, message: 'AI 服务响应异常（HTTP ' + status + '）——请稍后重试' };
  }
}

export default router;