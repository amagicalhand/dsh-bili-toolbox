# dsh-bili-toolbox

**适配 DSH-go，大肥鱼的 B 站工具箱。**

一套给 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 及其手机端 dsh-go App 用的 B 站工具合集：手机原生面板、Agent 工具、内容过滤引擎三件套，装完之后你的 AI（比如 dsh-fish 养的"大肥鱼"）能刷 B 站、看榜单、总结视频、避雷阴谋论和营销号。

> 本仓库由 AI 协助整理，欢迎拿去继续改。

## 结构

```
core/               共享逻辑库 @bili/core：B 站 API 封装 + 内容过滤引擎
  ├─ index.js         API：热门/排行/搜索/收藏/点赞/签到/AI总结/账号多开…
  └─ filter.js        过滤引擎：阴谋论/伪史/医疗恐慌/营销号词库 + 赞评倒挂模型
dshgo-plugin/       dsh-go 手机原生插件（面板：收藏夹 / 发现 / 我的账号 / AI总结 / 屏蔽与安全）
agent-tools/        Cordis 工具插件（给 DSH agent 注册 bili_* 工具，21+ 个）
fish-extra-filter/  给 dsh-fish（大肥鱼）的 bili_look 入口加内容过滤的单文件补丁
```

## 内容过滤引擎（filter.js）

- **四类词库**：深层政府阴谋 / 历史伪史神秘学 / 医疗健康恐慌 / 营销号煽动封杀套路
- **语境豁免**：标题是「辟谣 / 驳斥 / 中性讨论 / 资料介绍」时只计分不拦截，避免把科普和辟谣误杀
- **赞评倒挂模型**：参考 arXiv:1907.00435，评论/点赞异常偏高时加权
- **UP 主黑白名单 + 自定义屏蔽词**
- 配置存 `$DSH_HOME/bili-filter-config.json`，手机面板和大肥鱼共用同一份

## 安装（dsh-go 手机端）

1. `core/` 放到 `$DSH_HOME/dsh-go/bili-core`；
2. `dshgo-plugin/` 放到 `$DSH_HOME/dsh-go/plugins/local-bili`，并把 `lib/bili.js`
   里的相对路径改成 `../../../bili-core/index.js`（仓库内是 monorepo 路径，见文件内注释）；
3. `agent-tools/` 用 `dsh plugin --profile web add "link:<目录>"` 装进 profile，
   工具名按需加进大肥鱼的 `tools.allow` 白名单；
4. `fish-extra-filter/extra-filter.js` 复制到 dsh-fish 插件的 `lib/` 目录，
   并在 `lib/bili.js` 顶部加一行 `import { filterClientList } from './extra-filter.js'`
   （具体接线方式见 extra-filter.js 头部注释）。

## 状态

自用项目，功能按本机需求开发，接口不保证稳定。已知待办：素材契约（dshFishMaterial）的第三方接入口尚未接进 dsh-fish 的记忆引用流。

## License

MIT
