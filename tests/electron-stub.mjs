// 纯 Node 单测中替代 electron 模块，避免 ESM 命名导入 CJS 失败
export const app = {
  isPackaged: false,
  getPath: () => {
    throw new Error('electron app 未初始化')
  },
  getAppPath: () => {
    throw new Error('electron app 未初始化')
  }
}
export default { app }
