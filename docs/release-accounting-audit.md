# 发布前原始账表回归核对

在同一份 SQLite 快照上运行旧版和新版 `buildReport`，比较实际汇总、订单数、成本、选中流水数及每日/每订单实际金额。新增退款展示字段、预估结果与独立付款登记参考区不纳入不变断言；原有共同实际字段必须一致。

脚本直接将原表数据交给两个版本的 `buildReport`。`pass` 仅表示所选字段在这份输入上相同。完整线上报表还会经过 `Store` 和服务层处理，涉及 WB 财报补录、Yandex 抵销、退货回仓、店铺时区及原币转换。改动这些环节时需另行核对服务返回的逐单和汇总结果。

```sh
node /release/scripts/verify-release-accounting.mjs \
  --data /snapshot-data \
  --old /app/src/accounting.mjs \
  --new /release/src/accounting.mjs \
  --from 2025-11-26 --to 2026-11-26 --basis both
```

`/snapshot-data` 必须保留 `shops.sqlite`、默认店铺 `ledger.sqlite`、其他店铺 `shops/<internal-id>/ledger.sqlite` 的相对目录结构。两个模块文件须位于各自完整版本目录中，以便加载对应版本的依赖。默认日期范围就是以上日期，包含首尾共 366 个日历日；如需严格 365 天，使用 `--from 2025-11-27 --to 2026-11-26`。`--basis` 支持 `both`（默认）、`order`、`accrual`。

脚本只用 `DatabaseSync(...,{readOnly:true})` 与 `PRAGMA query_only=ON`，从已存在文件开启读事务。每店只取一次输入快照，再给两版独立副本；不使用 Store，不迁移表、不同步数据、不请求平台 API。缺少新增 `payment_register` 或 `order_finance` 表按空列表读取，不创建表。设置仅查询 `rubPerCny` 和 `wbSellerMarket`，不读完整凭据对象。输出只含内部店铺 ID、平台、计数、实际聚合金额、差异字段和耗时；不输出店铺名、所有者、客户、订单或商品编号。源模块自身必须来自待比较的受信任发布包。

输入为备份快照时可复现同一批数据；直接指向正在同步的生产目录只能保证每店读取的一致性，不能保证多店同一时刻。推荐在备份完成后运行，保存 JSON 输出供复核。

- 全部一致：`status: "pass"`，退出码 0。
- 任一实际字段不同、原字段被删除、每日/订单归属变化、所选流水数量变化、计算错误或缺失数据库：`status: "fail"`，退出码 1。
- 异常仅输出固定错误代码，避免错误消息携带敏感原始数据。

验证：`node --test tests/release-accounting-audit.test.mjs`。覆盖三平台同代码双口径通过、故意改动实际销售失败、数据库字节保持不变、旧表结构不迁移、输出无敏感合成标记、缺失数据库不会创建文件。
