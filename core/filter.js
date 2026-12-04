/**
 * B站 争议度与阴谋论视频检测及过滤引擎 (filter.js)
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import os from 'node:os'

export const CONSPIRACY_KEYWORD_DICT = {
  // 1. 国际深层政府与集团控制阴谋论
  deepState: [
    '共济会', '光明会', '深层政府', '影子政府', 'deep state',
    '可萨黑手', '可萨犹太', '光明会卡牌', '爬虫族', '蜥蜴人',
    '萝莉岛幕后黑手', '罗斯柴尔德家族', '昂撒阴谋', '盎格鲁撒克逊计划',
    '共济会手势', '全视之眼控制', '共济会暗号', '影子精英', '人口清除计划',
  ],

  // 2. 伪史论与神秘学超自然
  pseudoHistory: [
    '西方伪史论', '西方无信史', '希腊金字塔水泥', '古埃及伪造',
    '金字塔现代建造', '亚里士多德不存在', '羊皮纸伪造', '荷马史诗杜撰',
    '苏美尔文明伪造', '莎士比亚不存在', '庞贝古城是现代伪造', '永乐大典照亮西方',
    '地平说', '月球空心论', '南极地下文明', '地球监狱论', '猎户座降维', '南极冰墙',
  ],

  // 3. 医疗健康与生化恐慌
  healthPanic: [
    '疫苗芯片', '疫苗绝育', '自闭症疫苗', '转基因灭绝计划',
    '大豆断子绝嗣', '5g辐射致病', '自来水氟化物控制大脑',
    '抗癌神药被药企封杀', '癌症是谎言', '包治百病偏方', '断食排毒饿死癌细胞',
  ],

  // 4. 营销号煽动封杀与悬疑标题套路
  clickbaitOutrage: [
    '全网紧急封杀', '已经被紧急下架', '国家终于出手了', '背后水太深',
    '看完细思极恐', '资本做贼心虚', '绝密档案流出', '惊天阴谋曝光',
    '火速保存防删', '赶紧收藏随时被封', '触碰了谁的利益', '真相令人胆寒',
    '他们不敢让你知道的真相', '全世界都被骗了', '彻底撕下伪装',
  ],
}

// 典型营销号煽动组合模式正则
const SENSATIONAL_PATTERNS = [
  /(?:赶紧|火速|抓紧)(?:保存|收藏|看).*(?:要被删|被封|下架)/,
  /(?:曝光|揭秘|撕开).*(?:惊天阴谋|深层黑手|被封杀的真相)/,
  /(?:原来|真相).*(?:欺骗了全世界|全是假的|现代伪造)/,
]

// 语境豁免前缀：标题以这些开头时，是在辟谣 / 批驳 / 介绍资料，
// 命中阴谋论词不代表视频本身在传播阴谋论（2026-11-29 修复误杀）。
// 前缀带有正则元字符（如「为什么.*是错的」），模块加载时预编译一次
// 避免每次调用 isDebunkContext 都在循环里 new RegExp。
const DEBUNK_PREFIXES = [
  '辟谣', '谣言', '破除', '粉碎', '打假', '求证', '真相是', '揭秘：谣言',
  '为什么.*是错的', '为什么.*站不住脚', '为什么.*不可信', '驳', '批驳', 'debunk',
  '谣言粉碎机', '科学辟谣', '证据不足', '假的', '别信', '不要信', '别再传',
]

// 预编译前缀正则（与旧版逐条 new RegExp(`^(?:${prefix})`) 语义一致）
const DEBUNK_PREFIX_RES = DEBUNK_PREFIXES.map((prefix) => {
  try {
    return new RegExp(`^(?:${prefix})`)
  } catch {
    return null
  }
}).filter(Boolean)

// 整段正则豁免：标题里出现这些组合时视为中性讨论/科普/反驳
const DEBUNK_PATTERNS = [
  /^(?:辟谣|驳|批驳|谣言|破除|粉碎|打假|求证|科普|盘点|历史)[：:，, ]/,
  /(?:谣言|伪史|阴谋论|骗局|假象)(?:粉碎|破除|辟谣|分析|溯源|为何|为什么|怎样|如何)/,
  /为什么.{0,12}(?:站不住脚|是错的|不可信|骗了谁|流行|越传越广|不该信|不能信|全是谣言)/,
  /(?:辟谣|澄清|反驳|纠错|真相).{0,20}(?:疫苗|芯片|共济会|光明会|伪史|金字塔|月球|地平)/,
  /(?:历史|资料|档案|文献|考据|起源|由来).{0,8}(?:介绍|梳理|科普|汇编|合集)/,
]

/**
 * 判断标题是否处于「辟谣 / 中性讨论 / 资料介绍」语境。
 * 命中豁免时阴谋论词只计分不拦截，交给阈值与其他证据决定。
 */
export function isDebunkContext(title) {
  const t = String(title || '').trim()
  if (!t) return false
  const lower = t.toLowerCase()
  for (const p of DEBUNK_PATTERNS) {
    if (p.test(t)) return true
  }
  for (const re of DEBUNK_PREFIX_RES) {
    if (re.test(lower)) return true
  }
  return false
}

function filterConfigPath() {
  return join(process.env.DSH_HOME || join(os.homedir(), '.dsh'), 'bili-filter-config.json')
}

export function loadFilterConfig() {
  const p = filterConfigPath()
  const defaults = {
    enabled: true,
    threshold: 4.0,
    checkRatio: true,
    controversyRatio: 0.5,
    blockConspiracy: true,
    blockDispute: true,
    activeCategories: ['deepState', 'pseudoHistory', 'healthPanic', 'clickbaitOutrage'],
    whitelistAuthors: [],
    blacklistAuthors: [],
    customKeywords: [],
  }
  if (!existsSync(p)) return defaults
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'))
    return { ...defaults, ...raw }
  } catch {
    return defaults
  }
}

export function saveFilterConfig(patch = {}) {
  const cur = loadFilterConfig()
  const next = { ...cur, ...patch }
  const p = filterConfigPath()
  try {
    mkdirSync(dirname(p), { recursive: true }) // 目录不存在时先建，避免首写报错
    writeFileSync(p, JSON.stringify(next, null, 2), 'utf8')
  } catch (e) {
    console.error('Failed to save filter config:', e)
  }
  return next
}

/**
 * 视频过滤规则判定核心函数
 */
export function evaluateVideo(video, options = {}) {
  const cfg = { ...loadFilterConfig(), ...options }
  const result = {
    blocked: false,
    score: 0,
    reasons: [],
    matchedWords: [],
    controversy: false,
  }

  if (!cfg.enabled) return result

  const title = (video.title || '').trim()
  const author = (video.author || (video.owner && video.owner.name) || '').trim()
  const lowerTitle = title.toLowerCase()

  // 1. UP 主白名单快速放行
  if (author && cfg.whitelistAuthors.includes(author)) {
    return result
  }

  // 2. UP 主黑名单直判
  if (author && cfg.blacklistAuthors.includes(author)) {
    result.blocked = true
    result.reasons.push(`UP主命中屏蔽名单: ${author}`)
    return result
  }

  // 3. 用户自定义关键词
  for (const kw of (cfg.customKeywords || [])) {
    if (kw && lowerTitle.includes(kw.toLowerCase())) {
      result.blocked = true
      result.reasons.push(`命中自定义屏蔽词: ${kw}`)
      return result
    }
  }

  // 4. 阴谋论/伪科学分类词库扫描与权重加和
  const debunk = isDebunkContext(title)
  if (debunk) {
    result.reasons.push('语境豁免：标题为辟谣/驳斥/中性讨论，阴谋论词只计分不拦截')
  }
  if (cfg.blockConspiracy) {
    for (const cat of (cfg.activeCategories || [])) {
      const words = CONSPIRACY_KEYWORD_DICT[cat] || []
      for (const kw of words) {
        if (lowerTitle.includes(kw.toLowerCase())) {
          result.matchedWords.push(kw)
          const weight = (cat === 'pseudoHistory' || cat === 'healthPanic') ? 3.0 : 2.0
          result.score += weight
          result.reasons.push(`命中[${cat}]关键词: ${kw}`)
          // 伪史 / 医疗恐慌 / 深层政府属于**单个词就足够定性**的硬信号——
          // 但仅当标题不是在辟谣或中性讨论时（2026-11-29 修复误杀）。
          if (!debunk && (cat === 'pseudoHistory' || cat === 'healthPanic' || cat === 'deepState')) {
            result.blocked = true
          }
        }
      }
    }

    // 营销号强煽动组合正则扫描（套路词太泛，只计分不单独定性）
    if (!debunk) {
      for (const regex of SENSATIONAL_PATTERNS) {
        if (regex.test(title)) {
          result.score += 2.5
          result.reasons.push('命中营销号典型煽动/恐慌句式')
          break
        }
      }
    }
  }

  // 5. 结合经验贝叶斯平滑的赞评比与币赞比模型 (arXiv:1907.00435)
  const stat = video.stat || {}
  const view = Number(stat.view || video.play || 0)
  const like = Number(stat.like || 0)
  const reply = Number(stat.reply || 0)
  const coin = Number(stat.coin || 0)
  const baseReplyLike = Number(options.baseReplyLike) > 0 ? Number(options.baseReplyLike) : 0.05
  const baseCoinLike = Number(options.baseCoinLike) > 0 ? Number(options.baseCoinLike) : 0.15
  const priorK = 50
  const smoothedReplyLike = like >= 0 ? (reply + priorK * baseReplyLike) / (like + priorK) : 0
  const smoothedCoinLike = like >= 0 ? (coin + priorK * baseCoinLike) / (like + priorK) : 0
  const positiveEndorsement = like >= 50 && smoothedReplyLike < baseReplyLike * 1.5 && smoothedCoinLike >= baseCoinLike * 0.5

  if (cfg.checkRatio && like >= 50 && reply > 0) {
    const ratio = smoothedReplyLike
    if (ratio >= cfg.controversyRatio) {
      result.controversy = true
      result.reasons.push(`赞评比倒挂 (平滑评赞比 ${(ratio * 100).toFixed(1)}% >= ${(cfg.controversyRatio * 100).toFixed(1)}%)`)
      if (cfg.blockDispute && ratio >= 1.0) {
        result.blocked = true
      } else if (result.score >= 1.5) {
        result.score += 2.0
      }
    }
  }

  // 6. 最终判定：总分越线才拦截。
  // 辟谣/中性讨论语境下阴谋论词只计分不拦截（与上方 docstring 一致），
  // 若仅命中软性营销号/煽动特征且互动正常（高赞低争议+有投币认可），降权放行避免误杀反讽整活。
  if (!debunk && result.score >= cfg.threshold) {
    if (!result.blocked && positiveEndorsement) {
      result.reasons.push('互动正常且无明显争议（平滑评赞比低、投币认可正常），未仅凭软性标题分拦截')
    } else {
      result.blocked = true
    }
  }

  return result
}

/**
 * 批量过滤一组视频
 */
export function filterVideoList(list = [], options = {}) {
  const kept = []
  const blocked = []
  for (const v of list) {
    const ev = evaluateVideo(v, options)
    if (ev.blocked) {
      blocked.push({ ...v, filterResult: ev })
    } else {
      kept.push(v)
    }
  }
  return { kept, blocked, total: list.length }
}
