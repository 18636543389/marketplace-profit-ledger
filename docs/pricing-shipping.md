# 定价中的包装与配送运费

定价页支持保存每件商品含包装的长、宽、高（cm）和重量（kg）。包装体积为 `长 × 宽 × 高 / 1000` L。运费一旦启用，将单独列在测算结果中，并作为每件成本参与成交价、上架价、目标利润和广告预算倒算；不会乘订单数量，也不写入真实财务流水。

## 按后台或承运商费率计算

适用于 Ozon、WB、Yandex，以及 API 暂未返回适用费率的渠道。需要填写仓库或配送渠道、来源、费率日期，明确费用适用条件。没有内置通用平台运费。

- 计费依据可选体积 L、实重 kg、实重与体积重取较大值、指定包装规格固定费用。
- 体积重除数必须按承运商填写，系统不会默认套用 5000 或 6000。
- 运费 = `(首段费用 + 续段次数 × 续段费用) × 运费乘数`。
- 续段次数 = `max(计费数量 - 首段包含数量, 0) / 每续段数量`，可选择实际数量或每续段向上取整。
- 可按渠道设置最大重量、最长边和三边和；超过填入上限会阻止计算，要求更换适用费率。
- 本模块只计算填写的配送项目。头程、入库操作、仓储、退货、跨境清关等费用按实际业务分别填写。
- 与平台费用模板中同名的配送费用重复时，后端会提示移除重复项。自定义名称的费用仍需由操作者核对。

旧定价方案保持原有计算。未启用运费时只保存包装参数，不把未知运费按已核实的零费用显示。

## WB 官方仓库费率

连接 WB 真实店铺后，在定价页选择 FBW 或 FBS、日期并查询仓库。使用 `GET https://common-api.wildberries.ru/api/v1/tariffs/box?date=YYYY-MM-DD`。

FBW 读取 `boxDeliveryBase`、`boxDeliveryLiter`、`boxDeliveryCoefExpr`；FBS 读取独立的 `boxDeliveryMarketplaceBase`、`boxDeliveryMarketplaceLiter`、`boxDeliveryMarketplaceCoefExpr`。API 返回的首升、续升价格**已包含仓库系数**，因此计算时乘数锁定为 1，并记录原系数供查看。续升按实际小数计算，不擅自向上取整。

仓库接口只提供首升与续升，不能据此推导 1 L 及以下的体积分档。当前官方查询模式只用于 >1 L 的普通包装，且限制重量 ≤25 kg、最长边 ≤120 cm、三边和 ≤200 cm；该限制是本软件普通包裹试算支持范围，不代表平台所有商品的统一准入规则。1 L 及以下、大件、特殊渠道应核对平台对应分档、起步/封顶价及专门规则，切换手填。接口快照也不代表历史供应批次锁定价格。

## Yandex 官方运费试算

连接 Yandex 真实店铺后，填写官方叶子类目数字编号、包装尺寸重量和参考成交价，选择 FBY、FBS、EXPRESS 或 DBS。服务端调用 `POST https://api.partner.market.yandex.ru/v2/tariffs/calculate`，发送单件报价，`sellingProgram` 明确采用表单所选履约方式。

展示配送至买家、跨地区配送、Express 配送、干线运输候选。API 可能为同一服务返回多个条件，界面要求每类手动选择一个适用条件；不会把备选价全部相加。未选择的服务不计入。佣金、支付、仓储、分拣等其他服务不自动加入配送费，需在原有费用表中分别维护。

保存报价时记录参考成交价、类目编号、包装参数、选中的配送分项和日期。改动尺寸、重量、类目或参考价后必须重查。测算成交价与报价参考价不同会明确提示重查，不能视作该新价格下的最终运费。报价为平台试算，实际扣费以平台最终账单为准。

查询响应在当前店铺实例内缓存 15 分钟。凭据只留在服务端，不返回浏览器；平台无权限、限流、缺失报价不会变成 0 运费。该功能没有实施绕过平台限制的自动重试。

## 数据与 API

- `input.shipping` 随定价方案保存，旧记录无需迁移；`result.shipping` 提供计算数量、金额和依据。
- `GET /api/pricing/shipping` 使用当前已授权店铺，查询参数包括 `platform`、`fulfillment`、`date`；Yandex 另外需要 `lengthCm`、`widthCm`、`heightCm`、`weightKg`、`categoryId`、`referenceSalePrice`。接口只读取费率，不更改平台商品价格。
- `POST /api/pricing/calculate` 和方案保存均由服务端重新计算运费，并验证同一服务的重复报价、包裹限制及来源信息。

## 官方依据（核对日期 2026-11-26）

- [WB 官方 OpenAPI 费率定义](https://dev.wildberries.ru/api/swagger/yaml/en/10-rates.yaml)：仓库运费字段、FBS 独立字段和系数已包含说明。
- [WB 官方配送种类与费用计算](https://seller.wildberries.ru/instructions/ru/ru/material/logistics-types-and-cost-calculation)：小体积分档、按实际续升计算和大件价格上下限；未将该页面的当前示例价格硬编码为通用费率。
- [WB 官方 FBS 包装说明](https://seller.wildberries.ru/instructions/ru/ru/material/how-to-pack-items-in-fbs)：普通包装尺寸重量范围。
- [Yandex 官方服务费试算 API](https://yandex.ru/dev/market/partner-api/doc/ru/reference/tariffs/calculateTariffs)：请求包装尺寸、重量、类目和价格；返回多个服务及适用条件。
- [Ozon 官方服务费入口](https://global-help.ozon.com/commissions/ozon-fees/)：渠道费率需在商家后台核实；本次公开页未能读取完整表格，因此没有添加未经核实的 Ozon 默认物流价格。

验证覆盖手填运费、体积重、向上取整、每件成本只计一次、来源与上限校验、方案重算兼容、WB 含系数价与缺失费率、Yandex 多候选与报价失效、无报价和异常响应。平台 API 测试使用可控官方结构样本；不声称已经实测当前店铺的真实费率。
