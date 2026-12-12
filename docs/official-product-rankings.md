# 官方商品搜索位置

以下按 3.5.18 中的 `src/official-product-rankings.mjs` 说明本地实现。商品在关键词中的平均搜索位置与本店销量排序、全平台销量排名、店铺类目排名分别展示，不能互换。本适配器只读取已绑定店铺的数据，不开通、购买或绕过平台订阅。

## WB

依据 [WB 官方分析 API 文档](https://dev.wildberries.cn/docs/openapi/analytics#tag/searchQueriesForYourItems/operation/postV2SearchReportProductOrders)，读取 `POST /api/v2/search-report/product/orders`。权限为 Analytics 类别 Token，平台还要求 Jam 订阅。官方页面提供该方法的请求、响应样例及限制。

指定关键词时，请求包含 `period: { start, end }`、数字 `nmId` 和单个关键词的 `searchTexts`。单次最多 7 天，最近 365 天可查询；不自动拆分年度查询。响应使用 `data.items[].text` 对应的 `dateItems[]` 中 `dt`、`avgPosition`、`orders`。`data.total` 是聚合数据，不冒充指定关键词的位置。

未指定关键词时，程序改用 `POST /api/v2/search-report/report`，按单个 `nmId` 读取全部搜索词的每日平均位置。

平均位置允许小数；零、空或未提供的位置不算有效名次。仅保存实际返回的日期，缺日不补造。没有该关键词明细时返回空序列，不将总计当成该关键词结果。数据约每两小时更新；个人/服务等令牌通常每分钟 3 次、间隔 20 秒，基础令牌可能每小时仅 1 次。适配器限制并发、遵守平台重试响应头，返回 `nextAllowedAt` 给路由层保存，不连续重试 429。

当前绑定的 WB 客户端使用俄罗斯生产 API 域名；同一方法的可访问官方中文站文档用于核对字段。权限、订阅和限流结果仍以绑定店铺生产接口的实际响应为准。本地回归使用明确标记的合成响应，不是对真实店铺已成功查询的证明。

## Ozon

[Ozon 官方公告](https://dev.ozon.ru/news/512-Novye-metody-dlia-raboty-s-analitikoi-po-zaprosam-tovarov-v-Seller-API/) 确认 `/v1/analytics/product-queries` 与 `/details` 提供商品搜索查询分析，订阅影响可用数据。[官方社区](https://dev.ozon.ru/community/1115-Metod-polucheniia-informatsii-o-zaprosakh-tovara/) 的工作人员说明了 Report 权限。

程序按 UTC 自然日发起查询。未指定关键词时读取 SKU 汇总，指定关键词时在详情接口返回的至多 10 个搜索词中匹配。仅接受时段完整、分页及 SKU 匹配的结果。缺失日期留空，店铺实际权限及数据覆盖以当次平台响应为准。

## 软件接口

`fetchOfficialProductRankings({ platform, credentials, platformSku, keyword, from, to, fetchImpl?, now? })` 返回 `series`、查询范围、官方来源、说明、获取时间与下一允许请求时间。指定关键词时 `kind` 为 `product_search_position`，全部搜索词为 `product_all_queries_position`，点字段为 `date`、`rank`、`orders`。

平台凭据只进入固定官方域名的请求头，不放入 URL、返回值或错误信息。平台 401/402/403 转成带明确原因的业务错误（HTTP 422，另带 `upstreamStatus`），避免误清除本软件登录；429 保留真实等待期限。保存与账号店铺隔离由调用侧现有 SQLite 排名模块负责；适配器本身不写账本或数据库。
