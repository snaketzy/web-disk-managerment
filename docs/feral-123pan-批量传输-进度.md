# Feral → 123 云盘批量传输

维护人：执行 Agent。每完成一份文件立即更新。`[ ]` 未开始，`[~]` 进行中，`[x]` 已完成。

1. [x] `server/feral-pan123-batch.mjs`：递归计算、进度和秒传任务。
2. [x] `server/index.mjs`：接入 SSH、123 开放平台和 OpenList 刷新。
3. [x] `src/features/fs/api.ts`：启动、查询、上传接口。
4. [x] `src/components/Panel.tsx`：入口、进度和结果。
5. [x] `server/feral-pan123-batch.test.mjs`：覆盖目录结构、未命中和冲突。
6. [x] `npm run build`、`node --check server/index.mjs`、4 项自动测试和隔离浏览器流程通过；未向真实 123 云盘写入测试数据，也未重启现有本地后端。

已定：仅 `/feral`（SFTP）对 `123 Open` 时显示；每个选中目录单独建立同名目录，保留子目录；不合并同名目录；只秒传，不做普通上传；任务在内存中，重启失效。

提交检查点：实现及本地验证后可提交，须另获明确授权。本次未提交。

## 发布记录

- [x] 本地后端 `6177` 已重启，新批量接口已生效。
- [x] 已按授权发布前后端并重启线上 PM2 `web-disk-manager`；正式域名验证了新静态资源、配置接口及批量任务查询接口。未向真实 123 云盘写入测试数据。
- 回滚备份：`/opt/web-disk-manager.backup.srPfnhp4`，保留上一版后端入口及前端 HTML；上一版静态资源未删除。
