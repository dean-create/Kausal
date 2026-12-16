// Bun test 进程启动隔离护卫：
// env.ts 中 KAUSAL_DATA_DIR 优先级高于 KILLSTATA_DATA_DIR。
// 若宿主环境预设了 KAUSAL_DATA_DIR，会劫持只设置 KILLSTATA_DATA_DIR 的存量测试并污染真实 ~/.kausal。
// 在加载任何测试文件前统一清除宿主 KAUSAL_DATA_DIR；明确测试 KAUSAL_DATA_DIR 优先级的用例
// （如 env-win.test.ts）仍可在测试内部动态设置并自行还原。
if (process.env.KAUSAL_DATA_DIR !== undefined) {
  delete process.env.KAUSAL_DATA_DIR
}
