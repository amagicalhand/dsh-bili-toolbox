// 薄壳：全部逻辑在仓库的 core/（@bili/core）。
// 仓库内 monorepo 路径指向 ../../core/index.js；
// 装到手机上时 core 位于 $DSH_HOME/dsh-go/bili-core、本插件位于
// $DSH_HOME/dsh-go/plugins/local-bili，此时把本行改成
//   export * from '../../../bili-core/index.js'
// 即可（保持 index.js 的 `import * as bili from './bili.js'` 接口不变）。
export * from '../../core/index.js'
