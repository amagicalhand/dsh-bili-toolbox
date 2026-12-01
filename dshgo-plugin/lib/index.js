import * as bili from './bili.js'

export const name = 'local-bili'

let selectedFid = null // 当前浏览的收藏夹 mlid
let favOrder = 'mtime' // 收藏夹排序：mtime 收藏时间 / pubtime 投稿时间 / view 播放量
let toviewMode = 'popular' // popular | rank | history | toview
let lastSummary = null // 最近一次 AI 总结结果（给结果面板用）

const ORDER_OPTS = [
  { key: 'mtime', label: '按收藏时间', tip: '收藏时间', dir: 'desc' },
  { key: 'pubtime', label: '按投稿时间·早在前', tip: '投稿时间（越早越前）', dir: 'asc' },
  { key: 'view', label: '按播放量', tip: '播放量', dir: 'desc' },
]

function orderLabel(key) {
  const o = ORDER_OPTS.find((x) => x.key === key)
  return o ? o.label : '按收藏时间'
}

function fmtDate(ts) {
  if (!ts) return ''
  const d = new Date(ts * 1000)
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

function extractBv(text) {
  const m = String(text || '').match(/BV[0-9A-Za-z]{10}/)
  return m ? m[0] : null
}

function folderItems(fav, fid, order = 'mtime') {
  return (fav.medias || []).map((m) => ({
    title: m.title,
    subtitle: `${m.bvid || ''}${m.pubtime ? ' · 投稿 ' + fmtDate(m.pubtime) : ''}${order === 'mtime' && m.mtime ? ' · 收藏 ' + fmtDate(m.mtime) : ''}`,
    action: { id: 'unfav', args: { rid: String(m.id), fid: String(fid) } },
  }))
}

function fmtDur(s) {
  if (!s) return ''
  s = Number(s)
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60)
  return h ? `${h}:${String(m).padStart(2, '0')}` : `${m}分`
}

function fmtTime(ts) {
  if (!ts) return ''
  const d = new Date(ts * 1000)
  const now = Date.now()
  const diff = now - ts * 1000
  if (diff < 60_000) return '刚刚'
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}分钟前`
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}小时前`
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function videoItems(list) {
  return (list || []).map((v) => ({
    title: v.rank ? `#${v.rank} ${v.title}` : v.title,
    subtitle: `${v.author || ''}${v.duration ? ' · ' + fmtDur(v.duration) : ''}`,
    trailing: fmtTime(v.view_at) || (v.play ? `${Math.round(v.play / 10000)}万播放` : ''),
    action: [
      v.bvid ? { id: 'summary', args: { bvid: v.bvid } } : null,
      v.bvid ? { id: 'toview', args: { bvid: v.bvid, aid: v.aid } } : null,
    ].filter(Boolean),
  }))
}

// ---------- 各面板快照 ----------

async function buildFoldersSnapshot() {
  const cfg = bili.loadConfig()
  if (!cfg.loggedIn) {
    return {
      status: '未登录：在插件目录 config.json 填 SESSDATA / bili_jct / DedeUserID',
      sectionTitle: '收藏夹',
      actions: [{ label: '刷新', action: 'refresh' }],
      list: [],
    }
  }
  try {
    const folders = await bili.listFolders(cfg.mid)
    if (!selectedFid) {
      return {
        status: `已登录 · mid ${cfg.mid}`,
        sectionTitle: `收藏夹（${folders.length}）`,
        actions: [{ label: '刷新', action: 'refresh' }],
        list: folders.map((f) => ({
          title: f.title,
          subtitle: `${f.media_count} 个`,
          trailing: f.private ? '私密' : '',
          action: { id: 'open', args: { fid: String(f.id) } },
        })),
      }
    }
    const fav = await bili.listFavorites(selectedFid, 1, 40, favOrder, ORDER_OPTS.find((x) => x.key === favOrder).dir)
    const info = fav.info || {}
    const nextOrder = ORDER_OPTS[(ORDER_OPTS.findIndex((x) => x.key === favOrder) + 1) % ORDER_OPTS.length].key
    return {
      status: `已登录 · mid ${cfg.mid}`,
      sectionTitle: `「${info.title || selectedFid}」· ${info.media_count ?? '?'} 个`,
      actions: [
        { label: '返回', action: 'back' },
        { label: orderLabel(favOrder), action: 'sort' },
        { label: '刷新', action: 'refresh' },
      ],
      list: folderItems(fav, selectedFid, favOrder),
      sortTip: `点「${orderLabel(favOrder)}」切到${ORDER_OPTS.find((x) => x.key === nextOrder).label}`,
    }
  } catch (e) {
    return {
      status: `加载失败：${e.message}`,
      sectionTitle: '收藏夹',
      actions: [{ label: '刷新', action: 'refresh' }],
      list: [],
    }
  }
}

async function buildFeedSnapshot() {
  const cfg = bili.loadConfig()
  if (!cfg.loggedIn) {
    return { status: '未登录', sectionTitle: '发现', actions: [{ label: '刷新', action: 'refresh' }], list: [] }
  }
  try {
    // 四模式：热门 → 排行 → 浏览记录 → 稍后再看
    if (toviewMode === 'toview') {
      const tv = await bili.listToView()
      return {
        status: `${tv.count} 个 · 私有队列，不进公开收藏夹`,
        sectionTitle: '稍后再看',
        actions: [
          { label: '回到热门', action: 'cycleMode' },
          { label: '刷新', action: 'refresh' },
        ],
        list: (tv.list || []).map((v) => ({
          title: v.title,
          subtitle: `${v.author || ''}${v.duration ? ' · ' + fmtDur(v.duration) : ''}`,
          trailing: fmtTime(v.add_at),
          action: [{ id: 'delToview', args: { aid: v.aid, clear: true } }, v.bvid ? { id: 'summary', args: { bvid: v.bvid } } : null].filter(Boolean),
        })),
      }
    }
    if (toviewMode === 'history') {
      const h = await bili.getHistory(0, '', 0, 30)
      return {
        status: '最近 30 条 · 点条目可总结或稍后再看',
        sectionTitle: '浏览记录',
        actions: [
          { label: '切到热门', action: 'cycleMode' },
          { label: '刷新', action: 'refresh' },
        ],
        list: (h.list || []).map((item) => ({
          title: item.title,
          subtitle: `${item.author || ''}${item.duration ? ' · 看至 ' + fmtDur(item.progress) + '/' + fmtDur(item.duration) : ''}`,
          trailing: fmtTime(item.view_at),
          action: [
            item.bvid ? { id: 'summary', args: { bvid: item.bvid } } : null,
            item.bvid ? { id: 'toview', args: { bvid: item.bvid, aid: item.aid } } : null,
          ].filter(Boolean),
        })),
      }
    }
    const raw = toviewMode === 'rank' ? await bili.getRank(0, 'all') : (await bili.getPopular(1, 20)).list
    const filterRes = bili.filterVideoList ? bili.filterVideoList(raw) : { kept: raw, blocked: [] }
    const filteredData = filterRes.kept
    const blockedCount = filterRes.blocked.length
    const filterTip = blockedCount > 0 ? ` · 🛡️已屏蔽 ${blockedCount} 个争议/阴谋论` : ''
    const title = toviewMode === 'rank' ? '排行榜（全站）' : '热门视频'
    return {
      status: (toviewMode === 'rank' ? '网页端排行' : '网页端热门') + filterTip + ' · 点条目可总结或稍后再看',
      sectionTitle: title,
      actions: [
        { label: toviewMode === 'rank' ? '切到热门' : '切到排行', action: 'cycleMode' },
        { label: '看记录', action: 'toHistory' },
        { label: '刷新', action: 'refresh' },
      ],
      list: videoItems(filteredData),
    }
  } catch (e) {
    return { status: `加载失败：${e.message}`, sectionTitle: '发现', actions: [{ label: '刷新', action: 'refresh' }], list: [] }
  }
}

async function buildNavSnapshot() {
  const cfg = bili.loadConfig()
  const accounts = bili.listAccounts()
  // 账号库行：可切换，当前活跃的置顶标「当前」
  const accRows = accounts.map((a) => ({
    title: `${a.name || `账号${a.mid}`}${a.active ? '（当前）' : ''}`,
    subtitle: `mid ${a.mid}`,
    action: a.active ? null : { id: 'switch', args: { mid: a.mid } },
  }))
  if (!cfg.loggedIn) {
    return {
      status: '未登录：没有有效 cookie',
      sectionTitle: '账号',
      actions: [{ label: '刷新', action: 'refresh' }],
      face: null,
      list: accRows.length
        ? [...accRows, { title: '当前账号 cookie 已失效', subtitle: '去 bili-config.json 检查或重新导入', action: null }]
        : [{ title: '还没有账号', subtitle: '用工具 bili_account_import 导入 cookie', action: null }],
    }
  }
  try {
    const nav = await bili.getNav()
    const face = await bili.faceToDataUrl(nav.face)
    const rows = [
      ['硬币', `${nav.coins}`],
      ['头像挂件', nav.pendant || '无'],
      ['mid', `${nav.mid}`],
      ['等级', `Lv.${nav.level}`],
    ].map(([k, v]) => ({ title: k, trailing: v }))
    return {
      status: nav.vip ? '大会员' : '普通用户',
      sectionTitle: `${nav.uname} · 当前账号`,
      actions: [{ label: '刷新', action: 'refresh' }],
      face,
      list: [...rows, ...accRows],
    }
  } catch (e) {
    return { status: `加载失败：${e.message}`, sectionTitle: '账号', actions: [{ label: '刷新', action: 'refresh' }], face: null, list: accRows }
  }
}

async function buildSummarySnapshot() {
  if (!lastSummary) {
    return { status: '还没有总结。从收藏夹 / 浏览记录 / 推荐里点一个视频，或用胶囊「总结BV」', sectionTitle: 'AI 总结', actions: [], list: [] }
  }
  const s = lastSummary
  if (!s.available) {
    return { status: s.reason || '不可用', sectionTitle: `AI 总结 · ${s.title || s.bvid}`, actions: [], list: [] }
  }
  const list = [{ title: s.summary || '（无摘要文本）', subtitle: '摘要' }]
  for (const o of s.outline || []) {
    list.push({ title: `${fmtDur(o.timestamp)} ${o.title}`, subtitle: (o.points || []).map((p) => p.content).join('；') || '' })
  }
  return {
    status: s.has_subtitle ? '含 AI 字幕' : '无字幕',
    sectionTitle: `AI 总结 · ${s.title || s.bvid}`,
    actions: [{ label: '清空', action: 'clearSummary' }],
    list,
  }
}

// ---------- 面板注册 ----------

function registerPanel(ctx, id, build, actions = {}) {
  ctx.dshGo.panel(id, {
    view: () => ({
      type: 'stack',
      children: [
        { type: 'text', text: { $: 'data.status' }, tone: 'muted' },
        { type: 'actions', items: { $: 'data.actions' } },
        { type: 'text', text: { $: 'data.sectionTitle' } },
        { type: 'list', items: { $: 'data.list' } },
      ],
    }),
    data: (scope, emit) => {
      let alive = true
      build().then((d) => { if (alive) emit(d) })
      return () => { alive = false }
    },
    actions,
  })
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    // 胶囊：把剪贴板里的 BV 号收藏到默认（第一个）收藏夹
    ctx.dshGo.on('fav-bv', (scope) => {
      const bv = extractBv(scope.clipboard)
      if (!bv) return { toast: '剪贴板里没有 BV 号' }
      if (!bili.loadConfig().loggedIn) return { toast: '未登录：去账号面板或 bili-config.json 检查 cookie' }
      return {
        pending: { label: '正在收藏', timeoutMs: 30000 },
        result: async () => {
          const cfg = bili.loadConfig()
          const folders = await bili.listFolders(cfg.mid)
          const target = folders[0]
          if (!target) return { toast: '没有收藏夹' }
          const aid = await bili.resolveBvid(bv)
          await bili.addFavorite(aid.aid, target.id)
          return { toast: `已收藏到「${target.title}」` }
        },
      }
    })

    // 胶囊：把剪贴板里的 BV 号加入稍后再看（私有队列，不进公开收藏夹）
    ctx.dshGo.on('toview-bv', (scope) => {
      const bv = extractBv(scope.clipboard)
      if (!bv) return { toast: '剪贴板里没有 BV 号' }
      if (!bili.loadConfig().loggedIn) return { toast: '未登录：去账号面板或 bili-config.json 检查 cookie' }
      return {
        pending: { label: '稍后再看', timeoutMs: 30000 },
        result: async () => {
          await bili.addToView(bv)
          return { toast: '已加入稍后再看 · 发现面板第四模式可看' }
        },
      }
    })

    // 加号工具：从剪贴板解析 cookie 文本并导入账号（SESSDATA=xxx; bili_jct=yyy; DedeUserID=zzz）
    ctx.dshGo.on('import-cookie', async (scope) => {
      const text = (scope.clipboard || '').trim()
      if (!text) return { toast: '剪贴板里没有内容。去 B站 复制 Cookie 再点' }
      // 支持三种：直接多段 "k=v; k=v"（忽略杂项）；平铺 JSON；或 {mid: {cookies:{...}}} 嵌套（B站导出/复制格式）
      const parsed = {}
      try {
        const maybe = JSON.parse(text)
        if (maybe && typeof maybe === 'object') {
          for (const k of ['SESSDATA', 'bili_jct', 'DedeUserID']) {
            const v = maybe[k] ?? maybe.cookies?.[k]
            if (v) parsed[k] = String(v)
          }
          // 嵌套格式：{ mid: { cookies: {...} } }——取第一个带 cookies 的对象
          if (!parsed.SESSDATA && typeof maybe === 'object') {
            for (const key of Object.keys(maybe)) {
              const node = maybe[key]
              if (node && typeof node === 'object' && node.cookies && typeof node.cookies === 'object') {
                for (const k of ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'buvid3']) {
                  if (node.cookies[k]) parsed[k] = String(node.cookies[k])
                }
                break
              }
            }
          }
        }
      } catch {}
      if (!parsed.SESSDATA) {
        const segs = text.split(';')
        for (const seg of segs) {
          const i = seg.indexOf('=')
          if (i < 1) continue
          const k = seg.slice(0, i).trim()
          const v = seg.slice(i + 1).trim()
          if (['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'buvid3'].includes(k)) parsed[k] = v
        }
      }
      if (!parsed.SESSDATA || !parsed.bili_jct || !parsed.DedeUserID) {
        return { toast: 'cookie 缺 SESSDATA / bili_jct / DedeUserID。浏览器复制完整 Cookie 再试' }
      }
      try {
        const r = await bili.importAccount(parsed.DedeUserID, parsed, { name: parsed.name || '', activate: true })
        return { toast: `已导入 ${r.uname}（Lv.${r.level}）并设为当前账号`, refresh: true }
      } catch (e) {
        return { toast: `导入失败：${e.message}` }
      }
    })

    // 胶囊：把剪贴板里的 BV 号做 AI 总结，结果进「AI 总结」面板
    ctx.dshGo.on('summary-bv', (scope) => {
      const bv = extractBv(scope.clipboard)
      if (!bv) return { toast: '剪贴板里没有 BV 号' }
      if (!bili.loadConfig().loggedIn) return { toast: '未登录：去账号面板或 bili-config.json 检查 cookie' }
      return {
        pending: { label: '总结中', timeoutMs: 60000 },
        result: async () => {
          lastSummary = await bili.getSummary(bv)
          return { open: 'panel:bili-summary', toast: lastSummary.available ? '总结好了，点开看' : lastSummary.reason }
        },
      }
    })

    // 收藏夹面板
    registerPanel(ctx, 'bili', buildFoldersSnapshot, {
      refresh: () => ({ refresh: true }),
      open: (scope, event) => { selectedFid = event.value && event.value.fid; return { refresh: true } },
      back: () => { selectedFid = null; return { refresh: true } },
      sort: () => {
        favOrder = ORDER_OPTS[(ORDER_OPTS.findIndex((x) => x.key === favOrder) + 1) % ORDER_OPTS.length].key
        return { refresh: true }
      },
      unfav: (scope, event) => {
        const v = event.value || {}
        if (!v.rid || !v.fid) return { toast: '参数缺失' }
        return {
          pending: { label: '正在取消', timeoutMs: 30000 },
          result: async () => {
            await bili.delFavorite(v.rid, v.fid)
            const fav = await bili.listFavorites(v.fid, 1, 40, favOrder, ORDER_OPTS.find((x) => x.key === favOrder).dir)
            const info = fav.info || {}
            return {
              toast: '已取消收藏',
              patch: {
                sectionTitle: `「${info.title || v.fid}」· ${info.media_count ?? '?'} 个`,
                list: folderItems(fav, v.fid, favOrder),
              },
            }
          },
        }
      },
    })

    // 浏览记录/推荐/稍后再看 合并为「发现」面板
    const openSummary = (bvid) => (
      bvid ? {
        pending: { label: '总结中', timeoutMs: 60000 },
        result: async () => {
          lastSummary = await bili.getSummary(bvid)
          return { open: 'panel:bili-summary', toast: lastSummary.available ? '总结好了' : lastSummary.reason }
        },
      } : { toast: '参数缺失' }
    )
    const MODE_ORDER = ['popular', 'rank', 'history', 'toview']
    const cycleMode = () => {
      toviewMode = MODE_ORDER[(MODE_ORDER.indexOf(toviewMode) + 1) % MODE_ORDER.length]
      return { refresh: true }
    }
    const backHome = () => { toviewMode = 'popular'; return { refresh: true } }
    const toHistory = () => { toviewMode = 'history'; return { refresh: true } }
    registerPanel(ctx, 'bili-feed', buildFeedSnapshot, {
      refresh: () => ({ refresh: true }),
      cycleMode,
      backHome,
      toHistory,
      summary: (scope, event) => openSummary(event.value && event.value.bvid),
      toview: (scope, event) => {
        const v = event.value || {}
        if (!v.bvid) return { toast: '参数缺失' }
        return {
          pending: { label: '稍后再看', timeoutMs: 30000 },
          result: async () => { await bili.addToView(v.bvid); return { toast: '已加入稍后再看', refresh: true } },
        }
      },
      delToview: (scope, event) => {
        const v = event.value || {}
        if (!v.aid) return { toast: '参数缺失' }
        return {
          pending: { label: '移除中', timeoutMs: 30000 },
          result: async () => { await bili.delToView(v.aid); return { toast: '已移除', refresh: true } },
        }
      },
    })

    // 账号信息面板（带头像 + 账号库切换）
    ctx.dshGo.panel('bili-nav', {
      view: () => ({
        type: 'stack',
        children: [
          { type: 'image', src: { $: 'data.face' }, alt: '头像', aspect: 1 },
          { type: 'text', text: { $: 'data.status' }, tone: 'muted' },
          { type: 'actions', items: { $: 'data.actions' } },
          { type: 'text', text: { $: 'data.sectionTitle' } },
          { type: 'list', items: { $: 'data.list' } },
        ],
      }),
      data: (scope, emit) => {
        let alive = true
        buildNavSnapshot().then((d) => { if (alive) emit(d) })
        return () => { alive = false }
      },
      actions: {
        refresh: () => ({ refresh: true }),
        switch: (scope, event) => {
          const mid = event.value && event.value.mid
          if (!mid) return { toast: '参数缺失' }
          return {
            pending: { label: '切换账号', timeoutMs: 30000 },
            result: async () => {
              const r = await bili.switchAccount(mid)
              return { toast: `已切换到 ${r.uname}（Lv.${r.level}）`, refresh: true }
            },
          }
        },
      },
    })

    // AI 总结结果面板
    registerPanel(ctx, 'bili-summary', buildSummarySnapshot, {
      clearSummary: () => { lastSummary = null; return { refresh: true } },
    })

    // 屏蔽与安全设置面板
    registerPanel(ctx, 'bili-filter', buildFilterSnapshot, {
      toggleEnabled: () => {
        const c = bili.loadFilterConfig ? bili.loadFilterConfig() : {}
        bili.saveFilterConfig({ enabled: !c.enabled })
        return { toast: `总开关已${!c.enabled ? '开启' : '关闭'}`, refresh: true }
      },
      toggleConspiracy: () => {
        const c = bili.loadFilterConfig ? bili.loadFilterConfig() : {}
        bili.saveFilterConfig({ blockConspiracy: !c.blockConspiracy })
        return { toast: `阴谋论/伪史过滤已${!c.blockConspiracy ? '开启' : '关闭'}`, refresh: true }
      },
      toggleDispute: () => {
        const c = bili.loadFilterConfig ? bili.loadFilterConfig() : {}
        bili.saveFilterConfig({ blockDispute: !c.blockDispute })
        return { toast: `高争议/倒挂过滤已${!c.blockDispute ? '开启' : '关闭'}`, refresh: true }
      },
      resetFilter: () => {
        bili.saveFilterConfig({
          enabled: true,
          blockConspiracy: true,
          blockDispute: true,
          checkRatio: true,
          threshold: 4.0,
          customKeywords: [],
          blacklistAuthors: [],
        })
        return { toast: '已恢复默认防护设置', refresh: true }
      },
      refresh: () => ({ refresh: true }),
    })
  })
}

async function buildFilterSnapshot() {
  const cfg = bili.loadFilterConfig ? bili.loadFilterConfig() : {}
  const items = [
    {
      title: `总开关：${cfg.enabled !== false ? '🟢 已生效' : '⚪ 已停用'}`,
      subtitle: '点击切换是否生效',
      action: { id: 'toggleEnabled' },
    },
    {
      title: `阴谋论/伪史过滤：${cfg.blockConspiracy !== false ? '🛡️ 拦截' : '⚪ 放行'}`,
      subtitle: '深层政府、西方伪史、医疗生化恐慌、全网封杀套路营销号',
      action: { id: 'toggleConspiracy' },
    },
    {
      title: `争议与倒挂过滤：${cfg.blockDispute !== false ? '⚖️ 拦截' : '⚪ 放行'}`,
      subtitle: '赞评比倒挂严重（评论/点赞 >= 1.0）或争议度评分过高',
      action: { id: 'toggleDispute' },
    },
    {
      title: `自定义屏蔽词（${(cfg.customKeywords || []).length} 个）`,
      subtitle: (cfg.customKeywords || []).join('、') || '暂无自定义关键词（可通过 bili_filter_config 工具添加）',
    },
    {
      title: `已屏蔽 UP 主（${(cfg.blacklistAuthors || []).length} 位）`,
      subtitle: (cfg.blacklistAuthors || []).join('、') || '暂无屏蔽UP主',
    },
  ]
  return {
    status: '根据选项自动屏蔽 B 站争议/阴谋论视频',
    sectionTitle: '防护选项（点击可切换）',
    actions: [
      { label: '恢复默认', action: 'resetFilter' },
      { label: '刷新', action: 'refresh' },
    ],
    list: items,
  }
}