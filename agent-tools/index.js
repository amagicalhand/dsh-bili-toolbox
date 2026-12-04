// DSH 工具插件：让 agent 直接调用 B站 收藏夹 / 点赞 / 关注 / AI总结 / 浏览记录 / 推荐 / 签到 / 投币 / 分享。
// 登录态从 $DSH_HOME/bili-config.json 读（多账号库 {accounts, active}；active 一次只活一个）。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { loadFilterConfig, saveFilterConfig, evaluateVideo, filterVideoList, CONSPIRACY_KEYWORD_DICT } from './filter.js'

export const name = 'dsh-bili-tools'
export const inject = ['tools']

const BASE = 'https://api.bilibili.com'
const MANGA = 'https://manga.bilibili.com'
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36'
const FETCH_TIMEOUT_MS = 10_000 // 接口请求统一默认超时（头像下载单独 15s）

let cookieHeader = ''
let csrf = ''
let wbiCache = null // { mixin, at }
let baselineCache = { at: 0, byTid: new Map(), global: null } // 争议度基线（分区中位评论率等），缓存 6h

function raw(v) { try { return v.includes('%') ? decodeURIComponent(v) : v } catch { return v } }

function configPath() {
  return join(process.env.DSH_HOME || join(os.homedir(), '.dsh'), 'bili-config.json')
}

// 同步当前活跃账号凭证到大肥鱼 (~/.dsh-fish/owner.json)，保持双边登录态一致
function syncToDshFish(store) {
  try {
    const ownerPath = join(os.homedir(), '.dsh-fish', 'owner.json')
    if (!existsSync(ownerPath)) return
    const active = store?.active
    const acc = store?.accounts?.[active]
    if (!acc || !acc.cookie) return
    const owner = JSON.parse(readFileSync(ownerPath, 'utf8'))
    const c = acc.cookie
    const keys = ['SESSDATA', 'bili_jct', 'buvid3', 'DedeUserID', 'DedeUserID__ckMd5', 'sid']
    const pairs = []
    for (const k of keys) {
      if (c[k]) pairs.push(`${k}=${raw(c[k])}`)
    }
    if (pairs.length) {
      owner.cookie = pairs.join('; ')
      owner.savedAt = new Date().toISOString()
      owner.account = {
        mid: String(active),
        name: acc.name || '',
        savedAt: new Date().toISOString(),
      }
      writeFileSync(ownerPath, JSON.stringify(owner, null, 2))
    }
  } catch {}
}

// 读多账号库：新格式 {accounts:{mid:{name,cookie}}, active}；兼容旧的 {cookie:{...}} 单账号
// 注意：这里**不再**顺手写大肥鱼的 owner.json（2026-11-29 修复）。
// 以前每次读配置都单向覆盖 owner.json：大肥鱼那边手工换过的登录态会被
// bili-config 的活跃账号悄悄顶掉。同步只发生在显式的切换 / 导入成功之后。
function readStore() {
  try {
    const cfg = JSON.parse(readFileSync(configPath(), 'utf8'))
    if (cfg.accounts) return cfg
    if (cfg.cookie && cfg.cookie.DedeUserID) {
      const mid = String(cfg.cookie.DedeUserID)
      const store = { accounts: { [mid]: { name: cfg.uname || `账号${mid}`, cookie: cfg.cookie } }, active: mid }
      try { writeFileSync(configPath(), JSON.stringify(store, null, 2)) } catch {}
      return store
    }
    return null
  } catch {
    return null
  }
}

function cookieParts(c) {
  const parts = []
  for (const [k, v] of Object.entries(c || {})) {
    if (v && typeof v === 'string') {
      parts.push(`${k}=${raw(v)}`)
    }
  }
  return parts
}

// ---------- 多账号管理 ----------

export function biliListAccounts() {
  const store = readStore() || { accounts: {}, active: null }
  return Object.entries(store.accounts || {}).map(([mid, a]) => ({
    mid,
    name: a.name || `账号${mid}`,
    active: mid === store.active,
  }))
}

// 切换活跃账号（一次只活一个）。先用目标账号的 cookie 验证有效，验证通过才落盘；
// 失败时不动 bili-config.json，也不碰大肥鱼的 owner.json（2026-11-29 修复）。
export async function biliSwitchAccount(mid) {
  const store = readStore()
  if (!store || !store.accounts?.[mid]) throw new Error('账号不存在')
  const prev = { cookieHeader, csrf }
  cookieHeader = cookieParts(store.accounts[mid].cookie).join('; ')
  csrf = raw(store.accounts[mid].cookie.bili_jct || '')
  let nav
  try {
    nav = await getNav()
  } catch (e) {
    cookieHeader = prev.cookieHeader
    csrf = prev.csrf
    throw new Error(`切换失败，目标账号 cookie 无效（未改任何文件）：${e.message}`)
  }
  store.active = String(mid)
  writeFileSync(configPath(), JSON.stringify(store, null, 2))
  syncToDshFish(store)
  loadConfig()
  return { mid: String(mid), uname: nav.uname, level: nav.level, coins: nav.coins }
}

// 导入账号：先验证 cookie，再入库；activate=true 或库空时设为活跃
export async function biliImportAccount(mid, cookie, { name = '', activate = false } = {}) {
  const prev = { cookieHeader, csrf }
  cookieHeader = cookieParts(cookie).join('; ')
  csrf = raw(cookie.bili_jct || '')
  let nav
  try { nav = await getNav() } catch (e) { cookieHeader = prev.cookieHeader; csrf = prev.csrf; throw new Error(`cookie 无效：${e.message}`) }
  const store = readStore() || { accounts: {}, active: null }
  store.accounts[String(mid)] = { name: name || nav.uname || `账号${mid}`, cookie }
  if (activate || !store.active) store.active = String(mid)
  writeFileSync(configPath(), JSON.stringify(store, null, 2))
  syncToDshFish(store)
  loadConfig()
  return { mid: String(mid), uname: nav.uname, level: nav.level, coins: nav.coins }
}

function loadConfig() {
  const store = readStore()
  const active = store?.active
  const acc = store?.accounts?.[active]
  const c = acc?.cookie || {}
  const parts = cookieParts(c)
  cookieHeader = parts.join('; ')
  csrf = raw(c.bili_jct || '')
  return { loggedIn: Boolean(csrf) && Boolean(active), mid: String(active || ''), uname: acc?.name || '' }
}

const reqHeaders = (withCookie = true) => {
  const h = { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com' }
  if (withCookie && cookieHeader) h.Cookie = cookieHeader
  return h
}

async function request(path, { method = 'GET', query = {}, form = null } = {}) {
  const url = new URL(BASE + path)
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  const opts = { method, headers: reqHeaders(), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
  if (form) { opts.headers['Content-Type'] = 'application/x-www-form-urlencoded'; opts.body = new URLSearchParams(form).toString() }
  const res = await fetch(url, opts)
  return await res.json()
}

function ok(json, what) { if (json.code !== 0) throw new Error(`${what}失败 code=${json.code} ${json.message}`); return json.data }

// ---------- Wbi 签名（nav 取口令，每日更替，缓存 1 小时；纯 Node，MD5 用内置 crypto） ----------
const MIXIN_KEY_ENC_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]

function getMixinKey(orig) { return MIXIN_KEY_ENC_TAB.map((n) => orig[n]).join('').slice(0, 32) }

async function getWbiKeys(force = false) {
  if (!force && wbiCache && Date.now() - wbiCache.at < 3600_000) return wbiCache
  // nav 未登录也返回 wbi_img
  const url = new URL(BASE + '/x/web-interface/nav')
  const res = await fetch(url, { headers: reqHeaders(), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  const json = await res.json()
  const img = json?.data?.wbi_img
  if (!img?.img_url || !img?.sub_url) throw new Error('获取 Wbi 口令失败')
  const imgKey = img.img_url.split('/').pop().split('.')[0]
  const subKey = img.sub_url.split('/').pop().split('.')[0]
  wbiCache = { mixin: getMixinKey(imgKey + subKey), at: Date.now() }
  return wbiCache
}

async function wbiRequest(path, params = {}) {
  const { mixin } = await getWbiKeys()
  const clone = { ...params }
  const wts = Math.round(Date.now() / 1000)
  clone.wts = wts
  const query = Object.keys(clone).sort().map((k) => {
    const v = String(clone[k]).replace(/[!'()*]/g, '')
    return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`
  }).join('&')
  const wRid = createHash('md5').update(query + mixin).digest('hex')
  const res = await fetch(BASE + path + '?' + query + '&w_rid=' + wRid, { headers: reqHeaders(), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  return await res.json()
}

// ---------- 业务函数 ----------

async function listFolders(mid) {
  const d = ok(await request('/x/v3/fav/folder/created/list-all', { query: { up_mid: mid } }), '收藏夹列表')
  return (d.list || []).map((f) => ({ id: f.id, title: f.title, media_count: f.media_count, private: (f.attr & 1) === 1 }))
}

async function listFavorites(mediaId, pn = 1, ps = 40, order = 'mtime', dir = 'desc') {
  const d = ok(await request('/x/v3/fav/resource/list', { query: { media_id: mediaId, pn, ps, platform: 'web', order } }), '收藏夹内容')
  let items = (d.medias || []).map((m) => ({
    id: m.id, bvid: m.bvid || m.bv_id, title: m.title, pubtime: m.pubtime, mtime: m.fav_time,
    cnt: (m.cnt_info && typeof m.cnt_info === 'object') ? { play: m.cnt_info.play, danmaku: m.cnt_info.danmaku, like: m.cnt_info.like } : undefined,
  }))
  if (dir === 'asc') items = items.reverse()
  return {
    title: d.info && d.info.title,
    media_count: d.info && d.info.media_count,
    order,
    dir,
    items,
  }
}

async function resolveView(bvid) {
  const d = ok(await request('/x/web-interface/view', { query: { bvid } }), '解析BV')
  return { aid: d.aid, cid: d.cid, upMid: d.owner && d.owner.mid, title: d.title }
}

async function setFavorite(rid, mediaId, add) {
  const form = { rid, type: 2, csrf }
  if (add) form.add_media_ids = mediaId; else form.del_media_ids = mediaId
  return ok(await request('/x/v3/fav/resource/deal', { method: 'POST', form }), add ? '收藏' : '取消收藏')
}

async function setLike(bvid, like) {
  return ok(await request('/x/web-interface/archive/like', { method: 'POST', form: { bvid, like: like ? 1 : 2, csrf } }), '点赞')
}

async function setRelation(fid, follow) {
  return ok(await request('/x/relation/modify', { method: 'POST', form: { fid, act: follow ? 1 : 2, re_src: 11, csrf } }), follow ? '关注' : '取关')
}

async function getSummary(bvid) {
  const view = await resolveView(bvid)
  const d = ok(await wbiRequest('/x/web-interface/view/conclusion/get', { bvid, cid: view.cid, up_mid: view.upMid }), 'AI总结')
  // d.code: 0 有摘要 / 1 无摘要（未识别语音或未生成）/ -1 不支持
  if (d.code !== 0 || !d.model_result) {
    return { bvid, title: view.title, available: false, reason: d.code === -1 ? '该视频不支持 AI 总结' : '还没有摘要（可能未识别到语音或正在生成）' }
  }
  const m = d.model_result
  const summaryText = m.summary || ''
  const quotes = []
  if (summaryText) {
    quotes.push({ text: summaryText.slice(0, 500), kind: 'summary', by: 'AI总结' })
  }
  for (const o of (m.outline || [])) {
    if (o.title && quotes.length < 20) {
      const pts = (o.part_outline || []).map((p) => p.content).filter(Boolean).join('；')
      const text = pts ? `${o.title}：${pts}` : o.title
      quotes.push({ text: text.slice(0, 500), kind: 'outline', by: '分段提纲' })
    }
  }
  return {
    dshFishMaterial: 1,
    source: 'bilibili',
    key: `https://www.bilibili.com/video/${bvid}`,
    title: view.title,
    kind: 'opinion',
    tags: ['B站', 'AI总结'],
    facts: [],
    quotes: quotes.length ? quotes : undefined,
    bvid,
    available: true,
    stid: d.stid,
    summary: summaryText,
    outline: (m.outline || []).map((o) => ({
      title: o.title,
      timestamp: o.timestamp,
      points: (o.part_outline || []).map((p) => ({ timestamp: p.timestamp, content: p.content })),
    })),
    has_subtitle: Array.isArray(m.subtitle) && m.subtitle.length > 0,
  }
}

// ---------- 争议度评分（参考 YouTube 争议研究 arXiv:1907.00435，仅作参考，非 B 站官方判定） ----------

function median(arr) {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const fmtPct = (x) => `${(x * 100).toFixed(2)}%`

function durationBucketOf(duration) {
  return (Number(duration) || 0) >= 180 ? 'long' : 'short'
}

function summarizeBucket(rows) {
  return {
    n: rows.length,
    medianCommentRate: median(rows.map((r) => r.commentRate)),
    medianLikeRate: median(rows.map((r) => r.likeRate)),
    medianDanmakuRate: median(rows.map((r) => r.danmakuRate)),
    medianReplyLike: median(rows.filter((r) => r.like >= 50).map((r) => r.replyLike)),
    medianCoinLike: median(rows.filter((r) => r.like >= 50).map((r) => r.coinLike)),
  }
}

function pickBaseline(bl, tid, duration) {
  const bucket = durationBucketOf(duration)
  const strat = bl.byTidBucket?.get(`${tid}:${bucket}`)
  if (strat && strat.n >= 10) return strat
  const bGlobal = bl.byBucket?.get(bucket)
  if (bGlobal && bGlobal.n >= 10) return bGlobal
  return bl.global
}

// 从热门榜拉两组做基线：按 (分区, 时长档位) 分层统计中位数
async function loadBaseline(force = false) {
  if (!force && baselineCache.at && Date.now() - baselineCache.at < 6 * 3600_000) return baselineCache
  const byTidBucket = new Map()
  const byBucket = new Map()
  const allRows = []
  for (let pn = 1; pn <= 2; pn++) {
    const d = ok(await request('/x/web-interface/popular', { query: { pn, ps: 50 } }), '热门视频基线')
    for (const v of d.list || []) {
      const st = v.stat || {}
      const tid = v.tid ?? 0
      const view = st.view || 0
      if (view <= 0) continue
      const like = st.like || 0
      const reply = st.reply || 0
      const coin = st.coin || 0
      const danmaku = st.danmaku || 0
      const bucket = durationBucketOf(v.duration)
      const row = {
        commentRate: reply / view,
        likeRate: like / view,
        danmakuRate: danmaku / view,
        like,
        replyLike: like > 0 ? reply / like : 0,
        coinLike: like > 0 ? coin / like : 0,
      }
      allRows.push(row)
      const key = `${tid}:${bucket}`
      if (!byTidBucket.has(key)) byTidBucket.set(key, [])
      byTidBucket.get(key).push(row)
      if (!byBucket.has(bucket)) byBucket.set(bucket, [])
      byBucket.get(bucket).push(row)
    }
    if (d.no_more) break
  }
  baselineCache = {
    at: Date.now(),
    byTidBucket: new Map([...byTidBucket.entries()].map(([k, rows]) => [k, summarizeBucket(rows)])),
    byBucket: new Map([...byBucket.entries()].map(([k, rows]) => [k, summarizeBucket(rows)])),
    global: summarizeBucket(allRows),
  }
  return baselineCache
}

// 方案档位：safe/notice/dispute/high
function tierOf(value, notice, dispute, high) {
  if (value >= high) return 'high'
  if (value >= dispute) return 'dispute'
  if (value >= notice) return 'notice'
  return 'safe'
}

const TIER_LABEL = { safe: '安全', notice: '留意', dispute: '争议', high: '高争议' }
const TIER_RANK = { safe: 0, notice: 1, dispute: 2, high: 3 }
const TIER_SUG = {
  safe: '可以看',
  notice: '留意：评论区可能有争论，看完再下判断',
  dispute: '慎看：评论区争议度高，别被带节奏',
  high: '别看 / 强烈建议跳过：高争议内容，容易浪费时间与被带节奏',
}

async function scoreControversy(bvid, opts = {}) {
  const schemes = Array.isArray(opts.schemes) && opts.schemes.length ? opts.schemes : ['A', 'B', 'C']
  const view = ok(await request('/x/web-interface/view', { query: { bvid } }), '解析BV')
  const st = view.stat || {}
  const play = st.view || 0
  const reply = st.reply || 0
  const like = st.like || 0
  const danmaku = st.danmaku || 0
  const tid = view.tid ?? 0
  const tname = view.tname || ''
  const commentRate = play > 0 ? reply / play : 0
  const replyLike = like > 0 ? reply / like : (reply > 0 ? Infinity : 0)
  const danmakuRate = play > 0 ? danmaku / play : 0

  const bl = await loadBaseline()
  const strat = pickBaseline(bl, tid, view.duration)
  let baseRate = opts.commentRateBase
  if (baseRate === undefined || baseRate === null) {
    baseRate = strat.medianCommentRate
  }
  if (!(baseRate > 0)) baseRate = bl.global.medianCommentRate || 0.01
  const baseRl = strat.medianReplyLike || bl.global.medianReplyLike || 0.05
  const baseCoinLike = strat.medianCoinLike || bl.global.medianCoinLike || 0.15
  const baseDanmaku = strat.medianDanmakuRate || bl.global.medianDanmakuRate || 0.005
  const coin = st.coin || 0
  const priorK = 50
  const smoothedRl = like === 0 && reply > 0 ? Infinity : (reply + priorK * baseRl) / (like + priorK)
  const smoothedCoinLike = (coin + priorK * baseCoinLike) / (like + priorK)
  const rel = baseRate > 0 ? commentRate / baseRate : 0

  const results = []
  if (schemes.includes('A')) {
    const v = tierOf(rel, 1.5, 3, 7.5)
    results.push({
      id: 'A', verdict: v, label: TIER_LABEL[v], value: Number(rel.toFixed(2)), unit: 'x基线',
      reason: `评论率 ${fmtPct(commentRate)}，是分层基线 ${fmtPct(baseRate)} 的 ${rel.toFixed(1)} 倍（争议研究：7.5 倍为强争议信号）`,
    })
  }
  if (schemes.includes('B')) {
    const t = opts.bTiers || {}
    const v = smoothedRl === Infinity ? 'high' : tierOf(smoothedRl, t.notice ?? 0.5, t.dispute ?? 1, t.high ?? 2)
    results.push({
      id: 'B', verdict: v, label: TIER_LABEL[v], value: smoothedRl === Infinity ? '∞' : Number(smoothedRl.toFixed(2)), unit: '平滑评论/点赞',
      reason: smoothedRl === Infinity ? '有评论但 0 点赞，评论区与好评完全倒挂' : `平滑评赞比 ${smoothedRl.toFixed(2)}（分层基线 ${baseRl.toFixed(2)}）`,
    })
  }
  if (schemes.includes('C')) {
    const norm = (x, hi) => Math.min(1, x / hi)
    const rawScore = 45 * norm(rel, 7.5)
      + 35 * (smoothedRl === Infinity ? 1 : norm(smoothedRl, 2))
      + 20 * norm(danmakuRate / Math.max(baseDanmaku * 3, 1e-5), 1)
    const coinRatio = baseCoinLike > 0 ? smoothedCoinLike / baseCoinLike : 1
    const coinFactor = Math.min(1.1, Math.max(0.75, 1.05 - 0.15 * Math.min(2, coinRatio)))
    const s = Math.min(100, Math.max(0, rawScore * coinFactor))
    const v = s >= 80 ? 'high' : s >= 60 ? 'dispute' : s >= 40 ? 'notice' : 'safe'
    results.push({
      id: 'C', verdict: v, label: TIER_LABEL[v], value: Math.round(s), unit: '分/100',
      reason: `综合分 ${Math.round(s)}/100（评论率 45% + 平滑赞评比 35% + 弹幕比 20%，投币认可调节系数 ${coinFactor.toFixed(2)}）`,
    })
  }

  // 阴谋论与煽动性套路检测
  const filterEval = evaluateVideo(
    { title: view.title, author: view.owner && view.owner.name, stat: st },
    { baseReplyLike: baseRl, baseCoinLike },
  )
  if (filterEval.blocked || filterEval.matchedWords.length > 0) {
    results.unshift({
      id: 'Conspiracy',
      verdict: filterEval.blocked ? 'high' : 'notice',
      label: filterEval.blocked ? '高风险' : '留意',
      value: filterEval.score,
      unit: '风险分',
      reason: filterEval.reasons.join('；') || '检测到疑似阴谋论/营销号煽动模式',
    })
  }

  const final = results.slice().sort((a, b) => TIER_RANK[b.verdict] - TIER_RANK[a.verdict])[0] || { verdict: 'safe', label: '安全' }
  return {
    bvid, title: view.title || '', tid, tname,
    dataSource: '数据来自 B 站统计接口；评分模型参考 YouTube 争议研究（arXiv:1907.00435），仅作参考，不代表 B 站官方判定',
    stat: { play, reply, like, coin: st.coin || 0, favorite: st.favorite || 0, share: st.share || 0, danmaku },
    commentRate: Number(commentRate.toFixed(4)),
    baselineCommentRate: Number(baseRate.toFixed(4)),
    replyLike: replyLike === Infinity ? '∞' : Number(replyLike.toFixed(2)),
    schemes: results,
    verdict: final.verdict,
    verdictLabel: final.label,
    suggestion: TIER_SUG[final.verdict],
    filter: filterEval,
  }
}

async function getHistory(max = 0, business = '', viewAt = 0, ps = 20) {
  const q = { ps }
  if (max) { q.max = max; q.business = business; q.view_at = viewAt }
  const d = ok(await request('/x/web-interface/history/cursor', { query: q }), '浏览记录')
  return {
    cursor: d.cursor || null,
    list: (d.list || []).map((h) => ({
      title: h.title, author: h.author_name, view_at: h.view_at, badge: h.badge || '',
      progress: h.progress, duration: h.duration, kid: h.kid, bvid: h.history && h.history.bvid,
      uri: h.uri || '',
    })),
  }
}

async function getPopular(pn = 1, ps = 20) {
  const d = ok(await request('/x/web-interface/popular', { query: { pn, ps } }), '热门视频')
  return {
    no_more: d.no_more,
    list: (d.list || []).map((v) => ({ bvid: v.bvid, title: v.title, author: v.owner && v.owner.name, duration: v.duration, play: v.stat && v.stat.view, stat: v.stat || {} })),
  }
}

async function getRelated(bvid) {
  const d = ok(await request('/x/web-interface/archive/related', { query: { bvid } }), '相关推荐')
  return (d || []).map((v) => ({ bvid: v.bvid, title: v.title, author: v.owner && v.owner.name, duration: v.duration, play: v.stat && v.stat.view, stat: v.stat || {} }))
}

async function getRank(rid = 0, type = 'all') {
  const d = ok(await request('/x/web-interface/ranking/v2', { query: { rid, type } }), '排行榜')
  return (d.list || []).map((v) => ({ rank: v.rank, bvid: v.bvid, title: v.title, author: v.owner && v.owner.name, duration: v.duration, play: v.stat && v.stat.view, stat: v.stat || {} }))
}

async function getNav() {
  const d = ok(await request('/x/web-interface/nav'), '账号信息')
  return {
    mid: d.mid, uname: d.uname, face: d.face || '',
    level: d.level_info && d.level_info.current_level,
    coins: d.money, vip: d.vipStatus === 1,
    pendant: (d.pendant && d.pendant.name) || '',
  }
}

// 公开接口抓头像（不需要登录；带 buvid 防风控）。存到本地 /tmp 返回路径
async function fetchAvatar(mid, saveDir = '/tmp/bili-avatars') {
  const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', { headers: reqHeaders(false) })
  const spi = await res.json()
  const buvid3 = spi.data?.b_3 || ''
  const ck = buvid3 ? `buvid3=${buvid3}` : ''
  const r = await fetch(`https://api.bilibili.com/x/web-interface/card?mid=${mid}`, {
    headers: { ...reqHeaders(false), Cookie: ck, Referer: `https://space.bilibili.com/${mid}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const j = await r.json()
  if (j.code !== 0) throw new Error(`拿头像失败 code=${j.code} ${j.message}`)
  const card = j.data?.card || {}
  const faceUrl = card.face
  if (!faceUrl) throw new Error('该用户没有头像')
  const img = await fetch(faceUrl, { headers: reqHeaders(false), signal: AbortSignal.timeout(15000) })
  if (!img.ok) throw new Error(`下载头像失败 HTTP ${img.status}`)
  mkdirSync(saveDir, { recursive: true })
  const ext = /\.(\w+)(\?|$)/.exec(faceUrl)?.[1] || 'jpg'
  const file = join(saveDir, `${mid}.${ext}`)
  writeFileSync(file, Buffer.from(await img.arrayBuffer()))
  return { mid, uname: card.name || '', face: faceUrl, file }
}

async function vipSign() {
  const url = BASE + '/pgc/activity/score/task/sign'
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...reqHeaders(), 'Content-Type': 'application/x-www-form-urlencoded', Referer: 'https://www.bilibili.com/' },
    body: new URLSearchParams({ csrf }).toString(),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const json = await res.json()
  if (json.code === 0) return { ok: true, what: '大会员积分' }
  if (json.code === -403 || (json.code !== 0 && /重复|已签|already/i.test(json.message || ''))) return { ok: true, what: '大会员积分', note: json.message }
  throw new Error(`大会员签到失败 code=${json.code} ${json.message}`)
}

async function mangaSign() {
  const res = await fetch(MANGA + '/twirp/activity.v1.Activity/ClockIn', {
    method: 'POST',
    headers: { 'User-Agent': UA, Referer: 'https://manga.bilibili.com/', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ platform: 'android' }).toString(),
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const json = await res.json()
  if (json.code === 0) return { ok: true, what: '漫画' }
  if (String(json.code) === 'invalid_argument') return { ok: true, what: '漫画', note: '今日已签到' }
  throw new Error(`漫画签到失败 code=${json.code} ${json.msg}`)
}

async function mangaSignInfo() {
  const res = await fetch(MANGA + '/twirp/activity.v1.Activity/GetClockInInfo', {
    method: 'POST',
    headers: { 'User-Agent': UA, Referer: 'https://manga.bilibili.com/' },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const json = await res.json()
  const d = ok(json, '漫画签到状态')
  return { day_count: d.day_count, signed_today: d.status === 1, points: d.points || [] }
}

async function signAll() {
  const out = { vip: await vipSign(), manga: await mangaSign() }
  try { out.manga_state = await mangaSignInfo() } catch { /* 非必须 */ }
  return out
}

async function setCoin(bvid, multiply = 1) {
  const { aid } = await resolveView(bvid)
  return ok(await request('/x/web-interface/coin/add', { method: 'POST', form: { aid, multiply, csrf } }), '投币')
}

async function setShare(bvid) {
  const { aid } = await resolveView(bvid)
  return ok(await request('/x/web-interface/share/add', { method: 'POST', form: { aid, bvid, csrf, source: 'web_normal', ga: 1 } }), '分享')
}

// 发私信：当前活跃账号作为发送者，msg_type=1 纯文本；content 是 JSON 字符串 {"content":"正文"}
async function sendMsg(receiverId, text) {
  const cfg = loadConfig()
  const content = JSON.stringify({ content: text })
  if (Buffer.byteLength(content, 'utf8') > 2000) throw new Error('消息过长（content 最多 2000 字节）')
  const enc = encodeURIComponent
  // 方括号保留原样（PHP 端靠它解析嵌套参数），只有值做 URL 编码
  const body = [
    `msg[sender_uid]=${enc(cfg.mid)}`,
    `msg[receiver_id]=${enc(receiverId)}`,
    'msg[receiver_type]=1',
    'msg[msg_type]=1',
    'msg[msg_status]=0',
    `msg[dev_id]=${enc(randomUUID())}`,
    `msg[timestamp]=${enc(String(Math.round(Date.now() / 1000)))}`,
    'msg[new_face_version]=1',
    `msg[content]=${enc(content)}`,
    `csrf=${enc(csrf)}`,
    `csrf_token=${enc(csrf)}`,
  ].join('&')
  const res = await fetch('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: 'https://message.bilibili.com/',
      ...(cookieHeader ? { Cookie: cookieHeader } : {}),
    },
    body,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const json = await res.json()
  if (json.code !== 0) throw new Error(`发送私信失败 code=${json.code} ${json.message}`)
  return { ok: true, from: cfg.mid, to: receiverId, text }
}

const strOutput = { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] }

function needLogin(cfg) {
  if (!cfg.loggedIn) throw new Error('未登录：在 $DSH_HOME/bili-config.json 填 SESSDATA / bili_jct / DedeUserID')
  return cfg
}

export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'bili_accounts',
    description: '列出账号库里的所有 B站 账号（mid、昵称、是否当前活跃）。一次只允许一个账号活跃。',
    parameters: {},
    output: strOutput,
    async execute() {
      return JSON.stringify(biliListAccounts(), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_account_switch',
    description: '切换当前活跃 B站 账号（一次只活一个）。切换前会验证该账号 cookie 是否有效。',
    parameters: {
      mid: { type: 'string', required: true, description: '目标账号 mid（用 bili_accounts 查）' },
    },
    output: strOutput,
    async execute(args) {
      return JSON.stringify(await biliSwitchAccount(args.mid), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_account_import',
    description: '导入 B站 账号 cookie 到账号库。先验证 cookie 有效才入库；activate=true 或库空时设为当前活跃。',
    parameters: {
      mid: { type: 'string', required: true, description: '账号 mid（DedeUserID）' },
      cookie: { type: 'object', required: true, additionalProperties: true, description: 'cookie 对象，至少含 SESSDATA / bili_jct / DedeUserID' },
      name: { type: 'string', description: '账号昵称（不填自动从 nav 取）' },
      activate: { type: 'boolean', description: '是否设为当前活跃，默认 false' },
    },
    output: strOutput,
    async execute(args) {
      return JSON.stringify(await biliImportAccount(args.mid, args.cookie, { name: args.name, activate: args.activate }), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_folders',
    description: '列出当前 B站 账号创建的收藏夹（返回 id、标题、数量、是否私密）。',
    parameters: {},
    output: strOutput,
    async execute() {
      const cfg = needLogin(loadConfig())
      return JSON.stringify(await listFolders(cfg.mid), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_favorites',
    description: '列出某个收藏夹里的内容。media_id 用 bili_folders 返回的 id；order=pubtime 按投稿时间排序，mtime 按收藏时间排序，view 按播放量；dir=asc 时越早的越在前面（默认 desc 新的在前）。',
    parameters: {
      media_id: { type: 'string', required: true, description: '收藏夹完整 id（来自 bili_folders）' },
      pn: { type: 'number', description: '页码，默认 1' },
      order: { type: 'string', description: '排序：mtime=收藏时间（默认）/ pubtime=投稿时间 / view=播放量' },
      dir: { type: 'string', description: '方向：desc=新的在前（默认）/ asc=越早越前' },
    },
    output: strOutput,
    async execute(args) {
      loadConfig()
      return JSON.stringify(await listFavorites(args.media_id, args.pn || 1, 40, args.order || 'mtime', args.dir || 'desc'), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_favorite',
    description: '把视频收藏进指定收藏夹，或取消收藏。media_id 省略时用第一个收藏夹。',
    parameters: {
      bvid: { type: 'string', required: true, description: '视频 BV 号' },
      media_id: { type: 'string', description: '目标收藏夹 id（省略 = 第一个/默认）' },
      favorite: { type: 'boolean', description: 'true=收藏，false=取消收藏，默认 true' },
    },
    output: strOutput,
    async execute(args) {
      const cfg = needLogin(loadConfig())
      const add = args.favorite !== false
      let mediaId = args.media_id
      if (!mediaId) {
        const folders = await listFolders(cfg.mid)
        if (!folders.length) throw new Error('没有收藏夹')
        mediaId = String(folders[0].id)
      }
      const aid = await resolveView(args.bvid)
      await setFavorite(aid.aid, mediaId, add)
      return `${add ? '已收藏' : '已取消收藏'} ${args.bvid}`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_like',
    description: '点赞或取消点赞视频。',
    parameters: {
      bvid: { type: 'string', required: true, description: '视频 BV 号' },
      like: { type: 'boolean', description: 'true=点赞，false=取消点赞，默认 true' },
    },
    output: strOutput,
    async execute(args) {
      loadConfig()
      const like = args.like !== false
      await setLike(args.bvid, like)
      return `${like ? '已点赞' : '已取消点赞'} ${args.bvid}`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_follow',
    description: '关注或取关某个用户。',
    parameters: {
      mid: { type: 'string', required: true, description: '目标用户 mid' },
      follow: { type: 'boolean', description: 'true=关注，false=取关，默认 true' },
    },
    output: strOutput,
    async execute(args) {
      loadConfig()
      const follow = args.follow !== false
      await setRelation(args.mid, follow)
      return `${follow ? '已关注' : '已取关'} mid ${args.mid}`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_summary',
    description: '获取视频的 AI 总结：摘要 + 分段提纲 + 是否有 AI 字幕。bvid 是视频 BV 号。',
    parameters: {
      bvid: { type: 'string', required: true, description: '视频 BV 号' },
    },
    output: strOutput,
    async execute(args) {
      loadConfig()
      return JSON.stringify(await getSummary(args.bvid), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_history',
    description: '查看 B站 浏览记录（最近观看的视频，默认 20 条）。',
    parameters: {
      ps: { type: 'number', description: '条数，默认 20，最大 30' },
    },
    output: strOutput,
    async execute(args) {
      needLogin(loadConfig())
      return JSON.stringify(await getHistory(0, '', 0, args.ps || 20), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_popular',
    description: '获取当前热门视频列表（带登录态时返回个性化排行）。',
    parameters: {
      pn: { type: 'number', description: '页码，默认 1' },
    },
    output: strOutput,
    async execute(args) {
      loadConfig()
      return JSON.stringify(await getPopular(args.pn || 1), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_related',
    description: '获取某个视频的网页端相关推荐（最多 40 条）。',
    parameters: {
      bvid: { type: 'string', required: true, description: '视频 BV 号' },
    },
    output: strOutput,
    async execute(args) {
      loadConfig()
      return JSON.stringify(await getRelated(args.bvid), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_rank',
    description: '获取视频排行榜（分区可选，默认全站）。',
    parameters: {
      rid: { type: 'number', description: '分区 tid，默认 0 全站' },
      type: { type: 'string', description: 'all=全部 / origin=原创 / rookie=新人，默认 all' },
    },
    output: strOutput,
    async execute(args) {
      loadConfig()
      return JSON.stringify(await getRank(args.rid || 0, args.type || 'all'), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_nav',
    description: '获取当前 B站 账号信息：昵称、头像、等级、硬币、大会员状态、头像挂件。',
    parameters: {},
    output: strOutput,
    async execute() {
      needLogin(loadConfig())
      return JSON.stringify(await getNav(), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_avatar',
    description: '抓取任意 B站 用户（mid）的头像，存到本地并返回文件路径。不需要登录。用于看头像 / 评价头像。',
    parameters: {
      mid: { type: 'string', required: true, description: '用户 mid' },
      save_dir: { type: 'string', description: '保存目录，默认 /tmp/bili-avatars' },
    },
    output: strOutput,
    async execute(args) {
      return JSON.stringify(await fetchAvatar(args.mid, args.save_dir), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_sign',
    description: '执行 B站 每日签到：大会员积分 + 漫画签到；返回各结果。当日重复会自动识别。',
    parameters: {},
    output: strOutput,
    async execute() {
      needLogin(loadConfig())
      return JSON.stringify(await signAll(), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_sign_status',
    description: '查询漫画签到状态（连续天数 / 今日是否已签到）。',
    parameters: {},
    output: strOutput,
    async execute() {
      needLogin(loadConfig())
      return JSON.stringify(await mangaSignInfo(), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_coin',
    description: '给视频投币（每日任务用；有风控风险，谨慎自动化）。',
    parameters: {
      bvid: { type: 'string', required: true, description: '视频 BV 号' },
      multiply: { type: 'number', description: '投币数量 1 或 2，默认 1' },
    },
    output: strOutput,
    async execute(args) {
      needLogin(loadConfig())
      await setCoin(args.bvid, args.multiply || 1)
      return `已投币 ${args.bvid} x${args.multiply || 1}`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_share',
    description: '分享视频（每日任务用；有风控风险，谨慎自动化）。',
    parameters: {
      bvid: { type: 'string', required: true, description: '视频 BV 号' },
    },
    output: strOutput,
    async execute(args) {
      needLogin(loadConfig())
      await setShare(args.bvid)
      return `已分享 ${args.bvid}`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_send_msg',
    description: '用当前活跃账号给指定用户（mid）发一条私信。发送前确认活跃账号是对的（用 bili_accounts 查、bili_account_switch 切）。',
    parameters: {
      receiver_id: { type: 'string', required: true, description: '接收者 mid（用户 id）' },
      text: { type: 'string', required: true, description: '私信正文（最多约 2000 字节）' },
    },
    output: strOutput,
    async execute(args) {
      needLogin(loadConfig())
      return JSON.stringify(await sendMsg(args.receiver_id, args.text), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_controversy',
    description: '给视频算争议度（安全/留意/争议/高争议四档）。AI 在总结或浏览某视频前先调用它：若 verdict 为 dispute/high，应跳过该视频的内容读取，避免浪费 token。评分模型参考 YouTube 争议研究（arXiv:1907.00435），数据来自 B 站统计接口，仅作参考、非官方判定。',
    parameters: {
      bvid: { type: 'string', required: true, description: '视频 BV 号' },
      schemes: { type: 'array', items: { type: 'string', enum: ['A', 'B', 'C'] }, description: '评分方案：A 评论密度 / B 赞评倒挂 / C 综合加权；默认 A/B/C 全开取最高档' },
      commentRateBase: { type: 'number', description: '可选：覆盖自动基线的评论率（如 0.02 = 2%），不填自动按分区中位数' },
      bTiers: { type: 'object', additionalProperties: false, properties: { notice: { type: 'number' }, dispute: { type: 'number' }, high: { type: 'number' } }, description: '可选：方案 B 档位（评论/点赞），默认 0.5 / 1 / 2' },
    },
    output: strOutput,
    async execute(args) {
      needLogin(loadConfig())
      return JSON.stringify(await scoreControversy(args.bvid, { schemes: args.schemes, commentRateBase: args.commentRateBase, bTiers: args.bTiers }), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_filter_config',
    description: '查看或修改 B站 视频内容屏蔽选项（过滤阴谋论、高争议、赞评倒挂、自定义屏蔽词、UP主黑白名单等）。',
    parameters: {
      action: { type: 'string', description: 'get 查看当前配置 / set 修改配置，默认 get' },
      enabled: { type: 'boolean', description: '是否总启用过滤' },
      blockConspiracy: { type: 'boolean', description: '是否屏蔽阴谋论与伪史视频' },
      blockDispute: { type: 'boolean', description: '是否屏蔽高争议/倒挂视频' },
      checkRatio: { type: 'boolean', description: '是否检测赞评比倒挂' },
      threshold: { type: 'number', description: '阴谋论判定触发阈值，默认 4.0' },
      addKeyword: { type: 'string', description: '添加自定义屏蔽词' },
      removeKeyword: { type: 'string', description: '移除自定义屏蔽词' },
      addBlacklistAuthor: { type: 'string', description: '添加屏蔽UP主' },
      removeBlacklistAuthor: { type: 'string', description: '移除屏蔽UP主' },
    },
    output: strOutput,
    async execute(args) {
      if (args.action === 'set' || Object.entries(args).some(([k, v]) => k !== 'action' && v !== undefined)) {
        const patch = {}
        if (args.enabled !== undefined) patch.enabled = args.enabled
        if (args.blockConspiracy !== undefined) patch.blockConspiracy = args.blockConspiracy
        if (args.blockDispute !== undefined) patch.blockDispute = args.blockDispute
        if (args.checkRatio !== undefined) patch.checkRatio = args.checkRatio
        if (args.threshold !== undefined) patch.threshold = Number(args.threshold)

        const cur = loadFilterConfig()
        let kws = cur.customKeywords || []
        if (args.addKeyword && !kws.includes(args.addKeyword)) kws = [...kws, args.addKeyword]
        if (args.removeKeyword) kws = kws.filter((x) => x !== args.removeKeyword)
        patch.customKeywords = kws

        let bl = cur.blacklistAuthors || []
        if (args.addBlacklistAuthor && !bl.includes(args.addBlacklistAuthor)) bl = [...bl, args.addBlacklistAuthor]
        if (args.removeBlacklistAuthor) bl = bl.filter((x) => x !== args.removeBlacklistAuthor)
        patch.blacklistAuthors = bl

        const updated = saveFilterConfig(patch)
        return JSON.stringify({ message: '屏蔽配置已更新', config: updated }, null, 2)
      }
      return JSON.stringify(loadFilterConfig(), null, 2)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'bili_filter_videos',
    description: '根据当前屏蔽选项（阴谋论、高争议、赞评倒挂等）检测并过滤视频列表，返回安全保留的视频与被拦截视频清单。',
    parameters: {
      from: { type: 'string', description: '数据来源：popular 热门 / rank 排行榜（默认 popular）' },
      pn: { type: 'number', description: '页码，默认 1' },
      bvid: { type: 'string', description: '单个检测：传入 BV 号直接评估' },
    },
    output: strOutput,
    async execute(args) {
      loadConfig()
      if (args.bvid) {
        const view = ok(await request('/x/web-interface/view', { query: { bvid: args.bvid } }), '解析BV')
        const ev = evaluateVideo({ title: view.title, author: view.owner && view.owner.name, stat: view.stat })
        return JSON.stringify({ bvid: args.bvid, title: view.title, evaluation: ev }, null, 2)
      }
      const raw = args.from === 'rank' ? await getRank(0, 'all') : (await getPopular(args.pn || 1, 30)).list
      const res = filterVideoList(raw)
      return JSON.stringify({
        total: res.total,
        keptCount: res.kept.length,
        blockedCount: res.blocked.length,
        kept: res.kept.map((v) => ({ bvid: v.bvid, title: v.title, author: v.author, play: v.play })),
        blocked: res.blocked.map((v) => ({ bvid: v.bvid, title: v.title, author: v.author, reasons: v.filterResult && v.filterResult.reasons })),
      }, null, 2)
    },
  }))
}