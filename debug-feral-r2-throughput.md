# Feral 到 R2 吞吐诊断

- 状态：[OPEN]
- progress_status: diagnosis_verified
- 范围：仅定位并临时验证，不调整应用或生产默认值。
- 现象：rclone 面板观察到最高约 12 MB/s。
- 证据目录：`/private/tmp/wdm-feral-r2-throughput`
- 日志：`/private/tmp/wdm-feral-r2-throughput/trae-debug-log-feral-r2-throughput.ndjson`
- 环境文件：`/private/tmp/wdm-feral-r2-throughput/feral-r2-throughput.env`

| 假设 | 验证信号 | 结论 |
| --- | --- | --- |
| A：运行中的 rclone 显式限速 | 进程参数或环境存在带宽上限 | REJECTED：运行参数和所查环境未见覆盖。 |
| B：Feral 源盘固定卡在 12 MiB/s | 独立直读是否也贴近传输速率 | REJECTED：活跃源文件 32 MiB 短时直读约 214.21 MiB/s；不能排除间歇性磁盘争用。 |
| C：S3 分片并发不足 | 同链路增加每文件分片并发后速率提升，回切后下降 | CONFIRMED：4 路 10.71/11.59 MiB/s，8 路 18.54 MiB/s，比两次基线均值高约 66%。 |
| D：Feral 至 R2 网络或共享出口额外影响吞吐 | TCP 确认吞吐及网络异常信号 | INCONCLUSIVE：活跃复制约 12.10 MiB/s，其中一条 TCP 流重传明显偏多；8 路实测超过 100 Mbps，排除相同路径始终固定卡在 100 Mbps，不能定位剩余损失。 |

## 对照结果

测试等原有复制的 rclone 退出后开始。Feral 上的 rclone v1.76.0 将同一个 384 MiB 临时文件直传同一 R2 挂载，固定 5 MiB 分片，只变更单文件分片并发。耗时包含对象上传完成，不是 UI 瞬时读数。

| 单文件分片并发 | 耗时 | 吞吐 |
| --- | ---: | ---: |
| 4（基线） | 35.864 秒 | 10.71 MiB/s |
| 8（临时参数） | 20.717 秒 | 18.54 MiB/s |
| 4（回切） | 33.134 秒 | 11.59 MiB/s |

证据：NDJSON 第 1 行是活跃参数，第 2–5 行是 TCP 与读盘，第 6 行是直读。对照原始输出：`/Users/jerry/Library/Application Support/Trae/ModularData/ai-agent/command-execution/cbb8485173934eeba93d9eca0c638d1e/output.log`。18.54 MiB/s 是 384 MiB 样本结果，不保证数十 GiB 的长期平均。
