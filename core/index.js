// @bili/core — B站 共享核心（纯 Node，零 dsh-go/cordis 依赖）。
// 阶段 1 从 local-bili/lib/bili.js 等价抽取，行为保持一致；
// 仅两处 WBI 请求（getWbiKeys / wbiRequest）增加明确超时，fallback 路径显式化。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import os from 'node:os'

const BASE = 'https://api.bilibili.com'
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36'

const HOME = process.env.DSH_HOME || join(os.homedir(), '.dsh')
const CFG_PATH = join(HOME, 'bili-config.json') // 多账号仓库（唯一权威）
// 向后兼容 fallback：权威仓库不在时退回 local-bili 插件的本地 config.json（与原 bili.js 行为等价）
const FALLBACK_CFG = join(HOME, 'dsh-go', 'plugins', 'local-bili', 'config.json')

const WBI_TIMEOUT_MS = 10_000 // WBI 请求明确超时（与 local-bgm 保持一致）

let cookieHeader = ''
let csrf = ''
let wbiCache = null

function raw(v) { try { return v.includes('%') ? decodeURIComponent(v) : v } catch { return v } }

// 读多账号仓库；兼容旧单账号格式，读到旧格式自动迁移
function readStore() {
  try {
    const cfg = JSON.parse(readFileSync(CFG_PATH, 'utf8'))
    if (cfg.accounts) return cfg
    // 旧格式 { cookie: {...} } → 迁移成多账号
    if (cfg.cookie && cfg.cookie.DedeUserID) {
      const mid = String(cfg.cookie.DedeUserID)
      const store = { accounts: { [mid]: { name: cfg.uname || `账号${mid}`, cookie: cfg.cookie } }, active: mid }
      try { writeFileSync(CFG_PATH, JSON.stringify(store, null, 2)) } catch {}
      return store
    }
    return null
  } catch {
    // 权威文件不在时退回 local-bili 插件本地 config.json（向后兼容）
    try {
      const cfg = JSON.parse(readFileSync(FALLBACK_CFG, 'utf8'))
      if (cfg.cookie && cfg.cookie.DedeUserID) {
        const mid = String(cfg.cookie.DedeUserID)
        return { accounts: { [mid]: { name: cfg.uname || `账号${mid}`, cookie: cfg.cookie } }, active: mid }
      }
    } catch {}
    return null
  }
}

function saveStore(store) {
  // 目录不存在时先建，避免首次写入（如 DSH_HOME 自定义到新目录）报错；
  // 仓库含 Cookie 明文，落盘限 0600
  mkdirSync(dirname(CFG_PATH), { recursive: true })
  writeFileSync(CFG_PATH, JSON.stringify(store, null, 2), { mode: 0o600 })
}

function cookieParts(c) {
  const parts = []
  if (c.SESSDATA) parts.push(`SESSDATA=${raw(c.SESSDATA)}`)
  if (c.bili_jct) parts.push(`bili_jct=${raw(c.bili_jct)}`)
  if (c.DedeUserID) parts.push(`DedeUserID=${raw(c.DedeUserID)}`)
  return parts
}

export function loadConfig() {
  const store = readStore()
  const active = store?.active
  const acc = store?.accounts?.[active]
  const c = acc?.cookie || {}
  const parts = cookieParts(c)
  cookieHeader = parts.join('; ')
  csrf = raw(c.bili_jct || '')
  return { loggedIn: Boolean(csrf) && Boolean(active), mid: String(active || ''), uname: acc?.name || '' }
}

// 账号仓库一览
export function listAccounts() {
  const store = readStore() || { accounts: {}, active: null }
  return Object.entries(store.accounts || {}).map(([mid, a]) => ({
    mid,
    name: a.name || `账号${mid}`,
    active: mid === store.active,
  }))
}

// 切换当前活跃账号（一次只活一个）：先验证目标 cookie 有效，成功才落盘
export async function switchAccount(mid) {
  const store = readStore()
  if (!store || !store.accounts?.[mid]) throw new Error('账号不存在')
  const prev = { cookieHeader, csrf }
  const target = store.accounts[mid]
  cookieHeader = cookieParts(target.cookie).join('; ')
  csrf = raw(target.cookie.bili_jct || '')
  let nav
  try {
    nav = await getNav()
  } catch (e) {
    cookieHeader = prev.cookieHeader; csrf = prev.csrf
    throw new Error(`账号 cookie 无效，未切换：${e.message}`)
  }
  store.active = mid
  saveStore(store)
  loadConfig()
  return { mid, uname: nav.uname, level: nav.level, coins: nav.coins }
}

// 导入账号：先用提供的 cookie 验证 nav，成功才落盘
export async function importAccount(mid, cookie, { name = '', activate = false } = {}) {
  const prev = { cookieHeader, csrf }
  cookieHeader = cookieParts(cookie).join('; ')
  csrf = raw(cookie.bili_jct || '')
  let nav
  try { nav = await getNav() } catch (e) { cookieHeader = prev.cookieHeader; csrf = prev.csrf; throw new Error(`cookie 无效：${e.message}`) }
  const store = readStore() || { accounts: {}, active: null }
  store.accounts[String(mid)] = { name: name || nav.uname || `账号${mid}`, cookie }
  if (activate || !store.active) store.active = String(mid)
  saveStore(store)
  loadConfig()
  return { mid: String(mid), uname: nav.uname, level: nav.level, coins: nav.coins }
}

const reqHeaders = (withCookie = true) => {
  const h = { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com' }
  if (withCookie && cookieHeader) h.Cookie = cookieHeader
  return h
}

// 确保配置已加载（模块加载时自举一次，之后调用方也可主动 loadConfig 刷新）
function ensureConfig() {
  if (!cookieHeader && !csrf) loadConfig()
  return { loggedIn: Boolean(csrf), mid: cookieHeader.includes('DedeUserID') ? (cookieHeader.match(/DedeUserID=([^;]+)/) || [])[1] || '' : '' }
}
loadConfig() // 模块加载即读取一次 config.json

async function request(path, { method = 'GET', query = {}, form = null, signal = null } = {}) {
  const url = new URL(BASE + path)
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }
  // 默认 10 秒超时（WBI_TIMEOUT_MS）；调用方自带的 signal 通过 AbortSignal.any 叠加取消
  const opts = { method, headers: reqHeaders(), signal: withDeadline(signal) }
  if (form) { opts.headers['Content-Type'] = 'application/x-www-form-urlencoded'; opts.body = new URLSearchParams(form).toString() }
  const res = await fetch(url, opts)
  return await res.json()
}

// 归一化 fetch 超时：把「外部取消信号 + 默认超时」合在一起（Node 20+ AbortSignal.any）
function withDeadline(signal, ms = WBI_TIMEOUT_MS) {
  const guards = [signal, AbortSignal.timeout(ms)].filter(Boolean)
  return guards.length ? AbortSignal.any(guards) : undefined
}

function ok(json, what) {
  if (json.code !== 0) throw new Error(`${what}失败 code=${json.code} ${json.message}`)
  return json.data
}

// ---------- Wbi 签名（nav 取口令，缓存 1 小时；纯 Node） ----------
const MIXIN_KEY_ENC_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]

function getMixinKey(orig) { return MIXIN_KEY_ENC_TAB.map((n) => orig[n]).join('').slice(0, 32) }

async function getWbiKeys() {
  if (wbiCache && Date.now() - wbiCache.at < 3600_000) return wbiCache
  const res = await fetch(BASE + '/x/web-interface/nav', { headers: reqHeaders(), signal: AbortSignal.timeout(WBI_TIMEOUT_MS) })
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
  clone.wts = Math.round(Date.now() / 1000)
  const query = Object.keys(clone).sort().map((k) => {
    const v = String(clone[k]).replace(/[!'()*]/g, '')
    return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`
  }).join('&')
  const wRid = createHash('md5').update(query + mixin).digest('hex')
  const res = await fetch(BASE + path + '?' + query + '&w_rid=' + wRid, { headers: reqHeaders(), signal: AbortSignal.timeout(WBI_TIMEOUT_MS) })
  return await res.json()
}

// ---------- 收藏 ----------
export async function listFolders(mid) {
  const json = await request('/x/v3/fav/folder/created/list-all', { query: { up_mid: mid } })
  const data = ok(json, '收藏夹列表')
  return (data.list || []).map((f) => ({ id: f.id, title: f.title, media_count: f.media_count, private: (f.attr & 1) === 1 }))
}

export async function listFavorites(mediaId, pn = 1, ps = 40, order = 'mtime', dir = 'desc', signal = null) {
  const json = await request('/x/v3/fav/resource/list', { query: { media_id: mediaId, pn, ps, platform: 'web', order }, signal: withDeadline(signal) })
  const data = ok(json, '收藏夹内容')
  let medias = (data.medias || []).map((m) => ({
    id: m.id, aid: m.id, bvid: m.bvid || m.bv_id, title: m.title,
    pubtime: m.pubtime, mtime: m.fav_time,
    // 播放量 / 弹幕 / 点赞等计数（order=view 排序时面板要显示播放数）
    cnt: (m.cnt_info && typeof m.cnt_info === 'object') ? { play: m.cnt_info.play, danmaku: m.cnt_info.danmaku, like: m.cnt_info.like } : undefined,
  }))
  // 接口固定返回降序（新的在前）；要「越早越前」时翻成升序（当前页内）
  if (dir === 'asc') medias = medias.reverse()
  return {
    info: data.info,
    medias,
    has_more: data.has_more,
  }
}

export async function resolveBvid(bvid) {
  const json = await request('/x/web-interface/view', { query: { bvid } })
  const data = ok(json, '解析BV')
  return { aid: data.aid, cid: data.cid, upMid: data.owner && data.owner.mid, title: data.title }
}

// ---------- 订阅来源（阶段2：指定来源播放队列） ----------
// 「我的订阅」= 订阅了别人的收藏夹。接口实测 code=0；当前账号可能为空（count=0）。
export async function listSubscribedFolders(pn = 1, ps = 20, signal = null) {
  const mid = ensureConfig().mid
  const json = await request('/x/v3/fav/folder/collected/list', {
    query: { up_mid: mid, pn, ps }, signal: withDeadline(signal),
  })
  const data = ok(json, '订阅收藏夹列表')
  return {
    folders: (data.list || []).map((f) => ({
      id: f.id, title: f.title, media_count: f.media_count ?? f.media_count,
      upper: f.upper?.name || '', private: (f.attr & 1) === 1,
    })),
    has_more: Boolean(data.has_more),
    total: data.count ?? (data.list || []).length,
  }
}

// 我关注的 UP 主列表（阶段2「订阅某UP创建的合集」的入口）
export async function listFollowedUps(pn = 1, ps = 50, order = 'desc', signal = null) {
  const mid = ensureConfig().mid
  if (!mid) throw new Error('未登录，拿不到关注列表')
  const json = await request('/x/relation/followings', { query: { vmid: mid, pn, ps, order }, signal: withDeadline(signal) })
  const data = ok(json, '关注列表')
  return {
    ups: (data.list || []).map((u) => ({ mid: String(u.mid), name: u.uname || '', sign: u.sign || '', face: u.face || '' })),
    total: data.total ?? 0,
  }
}

// 某 UP 空间里的合集 + 系列（实测：mid=UP 时返回该 UP 的合集列表）
export async function listUpSeasons(upMid, pageNum = 1, pageSize = 20, signal = null) {
  const json = await request('/x/polymer/web-space/seasons_series_list', {
    query: { mid: upMid, page_num: pageNum, page_size: pageSize }, signal: withDeadline(signal),
  })
  const data = ok(json, 'UP合集列表')
  const il = data.items_lists || {}
  const mapSeason = (s) => ({
    seasonId: String(s.meta?.season_id ?? ''), title: s.meta?.name || '', count: s.archives?.length ?? 0,
    cover: s.meta?.cover || '', kind: 'season',
  })
  const mapSeries = (s) => ({
    seasonId: String(s.meta?.series_id ?? ''), title: s.meta?.name || '', count: s.archives?.length ?? 0,
    cover: s.meta?.cover || '', kind: 'series',
  })
  return {
    seasons: (il.seasons_list || []).map(mapSeason),
    series: (il.series_list || []).map(mapSeries),
    total: il.page?.total ?? 0,
  }
}

// 合集内视频列表（合集用 season_id；系列用 series_id，走不同路径）
export async function listSeasonArchives(upMid, seasonId, kind = 'season', pageNum = 1, pageSize = 30, signal = null) {
  if (kind === 'series') {
    const json = await request('/x/polymer/web-space/seasons_series_list', { query: { mid: upMid }, signal: withDeadline(signal) })
    const il = ok(json, '系列列表').items_lists || {}
    const s = (il.series_list || []).find((x) => String(x.meta?.series_id) === String(seasonId))
    return { medias: (s?.archives || []).map((a) => ({ bvid: a.bvid, title: a.title || '', dur: a.duration || 0 })), has_more: false }
  }
  const json = await request('/x/polymer/web-space/seasons_archives_list', {
    query: { mid: upMid, season_id: seasonId, page_num: pageNum, page_size: pageSize }, signal: withDeadline(signal),
  })
  const data = ok(json, '合集视频列表')
  return {
    medias: (data.archives || []).map((a) => ({ bvid: a.bvid, title: a.title || '', dur: a.duration || 0 })),
    has_more: Boolean(data.page && data.page.page_num * data.page.page_size < data.page.total),
  }
}

export async function addFavorite(rid, mediaId) {
  const json = await request('/x/v3/fav/resource/deal', { method: 'POST', form: { rid, type: 2, add_media_ids: mediaId, csrf } })
  return ok(json, '收藏')
}

export async function delFavorite(rid, mediaId) {
  const json = await request('/x/v3/fav/resource/deal', { method: 'POST', form: { rid, type: 2, del_media_ids: mediaId, csrf } })
  return ok(json, '取消收藏')
}

export async function like(bvid, flag = 1) {
  const json = await request('/x/web-interface/archive/like', { method: 'POST', form: { bvid, like: flag, csrf } })
  return ok(json, '点赞')
}

export async function relation(fid, act) {
  const json = await request('/x/relation/modify', { method: 'POST', form: { fid, act, re_src: 11, csrf } })
  return ok(json, act === 1 ? '关注' : '取关')
}

// ---------- 稍后再看（私有队列，不进公开收藏夹） ----------
export async function addToView(bvid) {
  const json = await request('/x/v2/history/toview/add', { method: 'POST', form: { bvid, csrf } })
  if (json.code === 90001) throw new Error('列表已满（最多 100 个）')
  ok(json, '加入稍后再看')
  return { ok: true, bvid }
}

export async function listToView() {
  const json = await request('/x/v2/history/toview')
  const data = ok(json, '稍后再看')
  return {
    count: data.count,
    list: (data.list || []).map((v) => ({
      aid: v.aid, bvid: v.bvid, title: v.title,
      author: v.owner && v.owner.name, duration: v.duration,
      add_at: v.add_at, progress: v.progress,
    })),
  }
}

export async function delToView(aid) {
  const json = await request('/x/v2/history/toview/del', { method: 'POST', form: { aid, csrf } })
  ok(json, '移除稍后再看')
  return { ok: true, aid }
}

// ---------- AI 总结 ----------
export async function getSummary(bvid) {
  const view = await resolveBvid(bvid)
  const json = await wbiRequest('/x/web-interface/view/conclusion/get', { bvid, cid: view.cid, up_mid: view.upMid })
  const data = json.data
  if (json.code !== 0 || !data) throw new Error(`AI总结失败 code=${json.code} ${json.message}`)
  if (data.code !== 0 || !data.model_result) {
    return { bvid, title: view.title, available: false, reason: data.code === -1 ? '该视频不支持 AI 总结' : '还没有摘要（可能未识别到语音或正在生成）' }
  }
  const m = data.model_result
  return {
    bvid, title: view.title, available: true,
    summary: m.summary || '',
    outline: (m.outline || []).map((o) => ({ title: o.title, timestamp: o.timestamp, points: (o.part_outline || []).map((p) => ({ timestamp: p.timestamp, content: p.content })) })),
    has_subtitle: Array.isArray(m.subtitle) && m.subtitle.length > 0,
  }
}

// ---------- 浏览记录 ----------
export async function getHistory(max = 0, business = '', viewAt = 0, ps = 20) {
  const q = { ps }
  if (max) { q.max = max; q.business = business; q.view_at = viewAt }
  const json = await request('/x/web-interface/history/cursor', { query: q })
  const data = ok(json, '浏览记录')
  return {
    cursor: data.cursor || null,
    list: (data.list || []).map((h) => ({
      title: h.title, author: h.author_name, view_at: h.view_at, badge: h.badge || '',
      progress: h.progress, duration: h.duration, kid: h.kid, bvid: h.history && h.history.bvid, uri: h.uri || '',
    })),
  }
}

// ---------- 推荐（网页端） ----------
export async function getPopular(pn = 1, ps = 20) {
  const json = await request('/x/web-interface/popular', { query: { pn, ps } })
  const data = ok(json, '热门视频')
  return {
    no_more: data.no_more,
    list: (data.list || []).map((v) => ({ bvid: v.bvid, title: v.title, author: v.owner && v.owner.name, duration: v.duration, play: v.stat && v.stat.view, stat: v.stat || {} })),
  }
}

export async function getRank(rid = 0, type = 'all') {
  const json = await request('/x/web-interface/ranking/v2', { query: { rid, type } })
  const data = ok(json, '排行榜')
  return (data.list || []).map((v, i) => ({ rank: v.rank ?? i + 1, bvid: v.bvid, title: v.title, author: v.owner && v.owner.name, duration: v.duration, play: v.stat && v.stat.view, stat: v.stat || {} }))
}

export async function getNav() {
  const json = await request('/x/web-interface/nav')
  const data = ok(json, '账号信息')
  return {
    mid: data.mid, uname: data.uname, face: data.face || '',
    level: data.level_info && data.level_info.current_level,
    coins: data.money, vip: data.vipStatus === 1,
    pendant: (data.pendant && data.pendant.name) || '',
  }
}

// 头像 → data URL（≤64KiB，超限返回 null）
export async function faceToDataUrl(url) {
  if (!url) return null
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' } })
    if (!res.ok) return null
    const buf = await res.arrayBuffer()
    if (buf.byteLength > 60 * 1024) return null
    const b64 = Buffer.from(buf).toString('base64')
    const mime = res.headers.get('content-type') || 'image/jpeg'
    return `data:${mime};base64,${b64}`
  } catch { return null }
}

export * from './filter.js'
