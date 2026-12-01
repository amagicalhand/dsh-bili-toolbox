/**
 * extra-filter.js —— 给 dsh-fish 的 bili 列表接口加一道内容过滤
 *（2026-11-29 由主人授权加装；不属于上游 dsh-fish 的功能，升级会覆盖丢失）
 *
 * 为什么在这里：她刷 B 站的入口（bili_look 的 home/search/related）全部走
 * createClient 的 popular / ranking / precious / search / related。
 * 在这个边界统一过滤，比在各个工具里各自拦一遍可靠。
 *
 * 配置复用 `$DSH_HOME/bili-filter-config.json`（与 bili-tools 手机面板同一份），
 * 面板上的开关对她同样生效。文件缺失或解析失败时按默认规则走（全开）。
 */

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'

const CONSPIRACY_KEYWORD_DICT = {
  deepState: ['共济会', '光明会', '深层政府', '影子政府', 'deep state', '可萨黑手', '可萨犹太', '光明会卡牌', '爬虫族', '蜥蜴人', '萝莉岛幕后黑手', '罗斯柴尔德家族', '昂撒阴谋', '盎格鲁撒克逊计划', '共济会手势', '全视之眼控制', '共济会暗号', '影子精英', '人口清除计划'],
  pseudoHistory: ['西方伪史论', '西方无信史', '希腊金字塔水泥', '古埃及伪造', '金字塔现代建造', '亚里士多德不存在', '羊皮纸伪造', '荷马史诗杜撰', '苏美尔文明伪造', '莎士比亚不存在', '庞贝古城是现代伪造', '永乐大典照亮西方', '地平说', '月球空心论', '南极地下文明', '地球监狱论', '猎户座降维', '南极冰墙'],
  healthPanic: ['疫苗芯片', '疫苗绝育', '自闭症疫苗', '转基因灭绝计划', '大豆断子绝嗣', '5g辐射致病', '自来水氟化物控制大脑', '抗癌神药被药企封杀', '癌症是谎言', '包治百病偏方', '断食排毒饿死癌细胞'],
  clickbaitOutrage: ['全网紧急封杀', '已经被紧急下架', '国家终于出手了', '背后水太深', '看完细思极恐', '资本做贼心虚', '绝密档案流出', '惊天阴谋曝光', '火速保存防删', '赶紧收藏随时被封', '触碰了谁的利益', '真相令人胆寒', '他们不敢让你知道的真相', '全世界都被骗了', '彻底撕下伪装'],
}

const SENSATIONAL_PATTERNS = [
  /(?:赶紧|火速|抓紧)(?:保存|收藏|看).*(?:要被删|被封|下架)/,
  /(?:曝光|揭秘|撕开).*(?:惊天阴谋|深层黑手|被封杀的真相)/,
  /(?:原来|真相).*(?:欺骗了全世界|全是假的|现代伪造)/,
]

const DEBUNK_PATTERNS = [
  /^(?:辟谣|驳|批驳|谣言|破除|粉碎|打假|求证|科普|盘点|历史)[：:，, ]/,
  /(?:谣言|伪史|阴谋论|骗局|假象)(?:粉碎|破除|辟谣|分析|溯源|为何|为什么|怎样|如何)/,
  /为什么.{0,12}(?:站不住脚|是错的|不可信|骗了谁|流行|越传越广|不该信|不能信|全是谣言)/,
  /(?:辟谣|澄清|反驳|纠错|真相).{0,20}(?:疫苗|芯片|共济会|光明会|伪史|金字塔|月球|地平)/,
  /(?:历史|资料|档案|文献|考据|起源|由来).{0,8}(?:介绍|梳理|科普|汇编|合集)/,
]

const DEBUNK_PREFIXES = ['辟谣', '谣言', '破除', '粉碎', '打假', '求证', '真相是', '驳', '批驳', 'debunk', '谣言粉碎机', '科学辟谣', '证据不足', '假的', '别信', '不要信', '别再传']

const DEBUNK_PREFIX_RES = DEBUNK_PREFIXES.map((prefix) => {
  try {
    return new RegExp(`^(?:${prefix})`)
  } catch {
    return null
  }
}).filter(Boolean)

function isDebunkContext(title) {
  const t = String(title || '').trim()
  if (!t) return false
  const lower = t.toLowerCase()
  for (const p of DEBUNK_PATTERNS) if (p.test(t)) return true
  for (const re of DEBUNK_PREFIX_RES) {
    if (re.test(lower)) return true
  }
  return false
}

let cfgCache = { at: 0, cfg: null }

function loadCfg() {
  if (cfgCache.cfg && Date.now() - cfgCache.at < 30_000) return cfgCache.cfg
  const p = join(process.env.DSH_HOME || join(os.homedir(), '.dsh'), 'bili-filter-config.json')
  const defaults = { enabled: true, threshold: 4.0, checkRatio: true, controversyRatio: 0.5, blockConspiracy: true, blockDispute: true, activeCategories: Object.keys(CONSPIRACY_KEYWORD_DICT), whitelistAuthors: [], blacklistAuthors: [], customKeywords: [] }
  let cfg = defaults
  try {
    if (existsSync(p)) cfg = { ...defaults, ...JSON.parse(readFileSync(p, 'utf8')) }
  } catch { /* 坏文件按默认 */ }
  cfgCache = { at: Date.now(), cfg }
  return cfg
}

/** 判定单条（形状与 bili-tools 的 evaluateVideo 一致，字段适配 fish 的 toVideo） */
export function evaluateFishVideo(v) {
  const cfg = loadCfg()
  const result = { blocked: false, score: 0, reasons: [], matchedWords: [], controversy: false }
  if (!cfg.enabled || !v) return result
  const title = String(v.title ?? '').trim()
  const author = String(v.up ?? v.author ?? '').trim()
  const lowerTitle = title.toLowerCase()

  if (author && cfg.whitelistAuthors.includes(author)) return result
  if (author && cfg.blacklistAuthors.includes(author)) {
    result.blocked = true
    result.reasons.push(`UP主命中屏蔽名单: ${author}`)
    return result
  }
  for (const kw of (cfg.customKeywords || [])) {
    if (kw && lowerTitle.includes(kw.toLowerCase())) {
      result.blocked = true
      result.reasons.push(`命中自定义屏蔽词: ${kw}`)
      return result
    }
  }

  const debunk = isDebunkContext(title)
  if (debunk) result.reasons.push('语境豁免：辟谣/中性讨论，只计分不拦截')
  if (cfg.blockConspiracy) {
    for (const cat of (cfg.activeCategories || [])) {
      for (const kw of (CONSPIRACY_KEYWORD_DICT[cat] || [])) {
        if (lowerTitle.includes(kw.toLowerCase())) {
          result.matchedWords.push(kw)
          result.score += (cat === 'pseudoHistory' || cat === 'healthPanic') ? 3.0 : 2.0
          result.reasons.push(`命中[${cat}]关键词: ${kw}`)
          if (!debunk && (cat === 'pseudoHistory' || cat === 'healthPanic' || cat === 'deepState')) result.blocked = true
        }
      }
    }
    if (!debunk) {
      for (const re of SENSATIONAL_PATTERNS) {
        if (re.test(title)) {
          result.score += 2.5
          result.reasons.push('命中营销号典型煽动/恐慌句式')
          break
        }
      }
    }
  }

  const like = Number(v.like) || 0
  const reply = Number(v.reply) || 0
  if (cfg.checkRatio && like >= 50 && reply > 0) {
    const ratio = reply / like
    if (ratio >= cfg.controversyRatio) {
      result.controversy = true
      result.reasons.push(`赞评比倒挂 (评赞比 ${(ratio * 100).toFixed(1)}%)`)
      if (cfg.blockDispute && ratio >= 1.0) result.blocked = true
      else if (result.score >= 1.5) result.score += 2.0
    }
  }
  if (!debunk && !result.blocked && result.score >= cfg.threshold) result.blocked = true
  return result
}

/**
 * 过滤一组 fish 客户端返回的视频列表。
 * 返回 { list, blockedCount }——list 是放行的，blockedCount 给日志用。
 */
export function filterClientList(list = []) {
  const kept = []
  let blockedCount = 0
  for (const v of list) {
    const ev = evaluateFishVideo(v)
    if (ev.blocked) blockedCount++
    else kept.push(v)
  }
  return { list: kept, blockedCount }
}
