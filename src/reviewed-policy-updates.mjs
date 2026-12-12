// A new revision gets its own stable ID so owners also receive later implementation updates.
export const reviewedPolicyUpdates = [
  {
    id: 'system-3.5.18-dated-pricing-notes', platform: 'system', market: 'all',
    title: '账本 3.5.18 更新定价页的合同适用日期',
    sourcePublishedAt: '2026-12-12', effectiveDate: '2026-12-12',
    summary: '定价页按所选市场、履约方式及日期显示俄区首评、货损和 WB 入库等合同说明。',
    systemChange: '选历史日期可查看当时适用的提示。预估费用和实际入账仍可在订单明细中分别核对。'
  },
  {
    id: 'ozon-ru-first-review-order-date-20261211', platform: 'ozon', market: 'ru',
    title: 'Ozon 俄区首批评价按评价作者下单日分界',
    sourcePublishedAt: '2026-12-11', effectiveDate: '2026-12-11',
    sourceUrl: 'https://seller.ozon.ru/media/news/privlekajte-otzyvy-na-5-zvjozd-v-2-raza-deshevle/',
    summary: '适用于已参加活动的商品。作者在 12 月 11 日前下单，沿用旧制，评价发布后即获商品价格 100% 的积分。12 月 11 日起下单，奖励比例为 50%，评价发布满 16 天后发放积分并扣服务费。卖家 RUB 扣款请核对服务报告。',
    systemChange: '定价页补充新旧订单的分界依据。'
  },
  {
    id: 'ozon-ru-loss-valuation-20261228', platform: 'ozon', market: 'ru',
    title: 'Ozon 俄区 FBO、FBS 货损赔偿扩大售价样本',
    sourcePublishedAt: '2026-12-11', effectiveDate: '2026-12-28',
    sourceUrl: 'https://seller.ozon.ru/media/news/utochnenija-v-dogovore-vozmeshhenija-shtrikhkody-i-prijomka-po-fbo/',
    summary: '在确定遗失或损坏商品的平均或最近售价时，Ozon 将已交其物流后途中取消、买家未提货的订单也纳入样本。覆盖俄区 FBO、FBS 各商品类目。',
    systemChange: '新增赔偿估值说明。取消单继续排除在有效订单销售额之外，赔偿按平台实际赔付流水核对。另按同次公告，自 2027 年 1 月 26 日起显示 FBO 验收时限与收货凭证说明。'
  },
  {
    id: 'ozon-ru-duplicate-barcodes-20270201', platform: 'ozon', market: 'ru',
    title: 'Ozon 俄区重复条码自 2027 年 2 月 1 日起按件处罚',
    sourcePublishedAt: '2026-12-11', effectiveDate: '2027-02-01',
    sourceUrl: 'https://seller-edu.ozon.ru/libra/commissions-tariffs/legal-information/full-actual-commissions#2-35-штраф-за-неуникальныи-штрихкод',
    summary: '符合条件的商品每件罚 5 RUB。FBO 看验收时实物，FBS 看交运时商品卡。首个添加条码的卖家、指定追溯码或 ISBN 商品、折价品、realFBS、FBO ПВЗ 和符合条件的转店商品可豁免。卖家可在收到平台通知后 7 天内举证申诉。',
    systemChange: '按履约方式和日期提示核查条件，罚款以实扣凭据入账。'
  },
  {
    id: 'wb-ru-offer-105-20261226', platform: 'wb', market: 'ru',
    title: 'WB 俄区第 105 版合同于 12 月 26 日生效',
    sourcePublishedAt: '2026-12-11', effectiveDate: '2026-12-26',
    sourceUrl: 'https://static-basket-02.wbbasket.ru/vol20/offers/prd/product/105/d0a940a1-b943-490d-9196-5880ea6b637b.pdf',
    summary: '俄罗斯卖家向境外销售且 WB 或合作方依法代缴当地间接税时，平台加收的税差从卖家收款和平台报酬基数中剔除。FBW 入库按创建供货单时所选交接点的处理系数核算，改点时按实际交接点核对。DBS、EDBS、自提允许符合品类和披露条件的全新轻微瑕疵品折售。',
    systemChange: '按日期区分第 104、105 版，在对应履约方式下展示条款。单笔税额、入库系数须有订单或供货凭据。'
  },
  {
    id: 'wb-ru-fbw-busy-points-20261208', platform: 'wb', market: 'ru',
    title: 'WB 俄区部分 FBW 交接点已实行仓内处理费',
    sourcePublishedAt: '2026-12-04', effectiveDate: '2026-12-08',
    sourceUrl: 'https://seller.wildberries.ru/instructions/ru/ru/material/receipt-of-goods',
    summary: '部分自提点、收货点及分拣中心按点位系数收取仓内处理费，箱装基价按 1.7 RUB/升、整托按 500 RUB/托计算。适用点位和系数须查看供货单。ПФЦ 仍免收该项处理费。交 ПВЗ 或 ППТ 的箱装供货另有备箱服务费，按实际验收件数每件 5 RUB。',
    systemChange: 'FBW 定价说明区分两项服务。仅有包裹尺寸时，无法确定单次供货的点位系数或订单应分摊金额。'
  },
  {
    id: 'yandex-ru-fby-year-end-inventory-20261229', platform: 'yandex', market: 'ru',
    title: 'Yandex 俄区公布 FBY 仓库年底盘点安排',
    sourcePublishedAt: '2026-12-09', effectiveDate: '2026-12-29',
    sourceUrl: 'https://partner.market.yandex.ru/news?directPostFeedId=4cfa0fbc697a48d2894661b8ced342c8',
    summary: '普通仓库 12 月 29–31 日暂停收货和交货，1 月 1 日起恢复，部分中转线路 1 月 2 日起转运。卖家送货或到仓提货请核对具体仓点和时段。已有买家订单的发运状态请逐单查看。',
    systemChange: '已在政策收件箱提醒备货。账单继续按平台实际履约和原始费用核算。'
  },
  {
    id: 'system-3.5.17-market-policy-review',
    platform: 'system',
    market: 'all',
    title: '账本 3.5.17 更新平台政策与定价提示',
    sourcePublishedAt: '2026-12-11',
    effectiveDate: '2026-12-11',
    summary: '本版更正 Lotmi 中国跨境合同条款号，增加 Ozon 俄罗斯本土首批评价服务及 realFBS 合作配送的日期和资格提示，并记录 WB 俄罗斯本土对账单说明。',
    systemChange: '平台服务只按选定市场、履约、实际参与资格及适用日期查看。不会给所有订单自动添加未核实的活动费用。'
  },
  {
    id: 'lotmi-cn-contract-pricing-terms-correction-20261211',
    platform: 'ozon',
    market: 'cn',
    title: 'Lotmi 中国跨境合同条款编号校正',
    sourcePublishedAt: '2026-12-02',
    effectiveDate: '2026-12-08',
    sourceUrl: 'https://help.lotmi-market.com/zh/contracts-for-sellers/dogovor?region=CHN',
    summary: '正文中第 2.2 条规定卖家以账户币种设置商品最高价；明确自 12 月 8 日生效的是第 2.3 条买家成交价规则及第 3.1 条平台报酬规则。此前提示中的 2.2 条生效说法应以合同正文更正。',
    systemChange: '已按合同正文校正定价提示。单店适用费率、履约附件和旧 Ozon Global 合同衔接继续以签约文件与结算报告为准。'
  },
  {
    id: 'ozon-ru-first-reviews-20261211', platform: 'ozon', market: 'ru',
    title: 'Ozon 本土首批评价服务于 12 月 11 日调整奖励和扣费时间',
    sourcePublishedAt: '2026-11-25', effectiveDate: '2026-12-11',
    sourceUrl: 'https://seller.ozon.ru/media/news/snizhenie-stoimosti-sbora-pervykh-otzyvov-i-drugie-obnovlenija/',
    summary: '仅适用参加首批评价服务的商品。合格评价的作者奖励按买家使用 Ozon 积分前价格的 50% 计算，上限 5,000 积分。卖家服务费含每条评价 300 ₽ 固定部分及按价目表计算的可变部分。平台在评价发布满 16 天后扣费并发放积分。评价管理订阅及品牌推广另有单店优惠，以平台确认的权益为准。',
    systemChange: '定价时请按商品实际参与情况核算。账本按平台评价服务流水记录扣费，保留原币、扣费日和可核对的订单归属。'
  },
  {
    id: 'ozon-ru-realfbs-standard-partners-20261210', platform: 'ozon', market: 'ru',
    title: 'Ozon 本土 realFBS Standard 增加 Dalli 和 5Post 配送选项',
    sourcePublishedAt: '2026-12-10',
    sourceUrl: 'https://seller.ozon.ru/media/news/novoe-na-realfbs-kak-otpravljat-fashion-tovary-i-dostavljat-v-pvz-ozon/',
    summary: '12 月 10 日公告已列出 Dalli 到门配送。选择合作配送的卖家按整单商品总体积、总重量和路线查价。自 12 月 16 日起，5Post 可送至 Ozon 自提点。两项服务都需要开通对应的 realFBS Standard 合作配送方式。',
    systemChange: '定价请使用所选承运商对该包裹及路线的报价。公告中的莫斯科运费属于特定包裹示例。'
  },
  {
    id: 'wb-ru-reconciliation-statements-20261201', platform: 'wb', market: 'ru',
    title: 'WB 本土按主体分批提供对账单，可在期限内提出差异',
    sourcePublishedAt: '2026-11-30', effectiveDate: '2026-12-01',
    sourceUrl: 'https://seller.wildberries.ru/instructions/ru/ru/material/reconciliation-report',
    summary: '首批文件涵盖 2026 年 1–10 月。同一纳税人和 ООО «РВБ» 的多份合同可能合并列示。可在门户公布对账单后 15 个自然日内提出差异。平台经电子单据交换系统发送最终文件后，另有 5 个自然日签署或提出异议。请查看自己账号内的具体日期。',
    systemChange: '按签约主体、合同及原始流水核对余额。整份对账单的余额不作为单店新增销售收入。'
  },
  {
    id: 'system-3.5.16-scoped-policy-updates',
    platform: 'system',
    market: 'all',
    title: '账本 3.5.16 按市场和生效日期提示政策变化',
    sourcePublishedAt: '2026-12-09',
    effectiveDate: '2026-12-09',
    summary: '定价页新增 Lotmi 中国跨境 12 月 8 日生效合同提示。平台政策通知按对应的市场和平台发送，不透露其他账号的店铺或订单数据。',
    systemChange: '更新政策说明和每日核查记录。没有足够依据的费用标为待核，已记账金额仍以平台原币流水为准。'
  },
  {
    id: 'lotmi-cn-contract-pricing-20261208',
    platform: 'ozon',
    market: 'cn',
    title: 'Lotmi 中国跨境合同更新商品定价和平台报酬条款',
    sourcePublishedAt: '2026-12-02',
    effectiveDate: '2026-12-08',
    sourceUrl: 'https://help.lotmi-market.com/zh/contracts-for-sellers/dogovor?region=CHN',
    summary: '适用 12 月 2 日修订的跨境商品销售合同。卖家在后台以约定币种设置最高价，平台可按定价规则确定买家成交价并折算为目的国币种。平台销售报酬和服务费须查适用费率附件，银行或合作方支付的促销补偿须查卖家报告。',
    systemChange: '中国跨境报价按适用日期提示核对买家成交价和卖家结算凭据。既有 Ozon Global 合同的适用版本以店铺签约文件为准。'
  },
  {
    id: 'ozon-ru-kaliningrad-sales-20261207',
    platform: 'ozon',
    market: 'ru',
    title: 'Ozon 开放加里宁格勒注册法人向俄罗斯其他地区销售',
    sourcePublishedAt: '2026-12-07',
    effectiveDate: '2026-12-07',
    sourceUrl: 'https://seller.ozon.ru/media/news/otkryli-prodazhi-iz-kaliningrada-v-drugie-regiony/',
    summary: '适用于在加里宁格勒州注册的法人，覆盖各类目及配送方式。网站商品价格须不超过 200 欧元，商品卡重量须不超过 31 公斤。买家未在 48 小时内提供所需通关资料时，平台会取消订单。',
    systemChange: '对账使用平台返回的取消状态，欧元限额仅用于判断商品资格。'
  },
  {
    id: 'ozon-ru-fbo-bulky-storage-20261204',
    platform: 'ozon',
    market: 'ru',
    title: 'Ozon 本土 FBO 大件仓储优惠延至 2027 年底送仓的货品',
    sourcePublishedAt: '2026-12-04',
    sourceUrl: 'https://seller.ozon.ru/media/news/fbo-prodlevaem-lgoty-dlja-kgt-do-kontsa-2027-goda/',
    summary: '符合条件的 FBO 大件在规定期限内送至物流中心，强制仓储费从验收后 60 天起计，轮胎为 90 天。适用货批的送仓期限延长至 2027 年 12 月 31 日。',
    systemChange: '按货批和仓库验收日核对仓储周期。原始仓储扣款以平台流水为准。'
  },
  {
    id: 'ozon-ru-morkovsk-20261201',
    platform: 'ozon',
    market: 'ru',
    title: 'Ozon 本土 Морковск 活动指定商品的推广费降至 1%',
    sourcePublishedAt: '2026-12-01',
    effectiveDate: '2026-12-01',
    sourceUrl: 'https://seller.ozon.ru/media/news/snizili-stavku-dlja-morkovska----prisoedinjajtes/',
    summary: '自 12 月 1 日起，卖家在按订单付费推广中选定并加入 Морковск 的商品，买家完成购买时，参加活动的费率由 2% 降至 1%。',
    systemChange: '核对这项推广支出需要确认商品参加活动及买家完成购买。'
  },
  {
    id: 'ozon-ru-fbo-partner-acceptance-20261205',
    platform: 'ozon',
    market: 'ru',
    title: 'Ozon 本土 FBO 合作网点调整入库验收费',
    sourcePublishedAt: '2026-10-20',
    effectiveDate: '2026-12-05',
    sourceUrl: 'https://seller.ozon.ru/media/news/fbo-obnovim-tarify-pri-priyomke-partnyorami-v-pvz/',
    summary: '适用俄罗斯本土卖家合同下获准通过合作自提点或收货点（ПВЗ 或 ППЗ）送仓的 FBO 货品。按网点实际验收日计费，单件体积不超过 5 L 收 4.50 RUB，超出部分每升加收 0.50 RUB。公告以体积计费，未另列类目费率。',
    systemChange: '俄罗斯本土 FBO 报价在适用日期显示该入库费用和核对条件。实际费用以平台原币流水为准，待入账订单不会仅凭下单日自动计入这项送仓费用。'
  },
  {
    id: 'ozon-ru-fashion-offer-20261204',
    platform: 'ozon',
    market: 'ru',
    title: 'Ozon 本土服装、鞋履及配饰活动费率延续',
    sourcePublishedAt: '2026-12-04',
    sourceUrl: 'https://seller.ozon.ru/media/news/superuslovija-dlja-odezhdy-obuvi-i-aksessuarov----tolko-do-20-dekabrja/',
    summary: '俄罗斯本土 FBO、FBS 和 realFBS 的服装、鞋履及配饰活动公布 27% 销售费率。符合活动条件的新卖家须在 2026 年 12 月 20 日前注册，已取得优惠的卖家继续享有相应待遇至 2028 年 1 月 31 日。单店开始适用的日期和具体类目以卖家中心确认的活动权益为准。',
    systemChange: '俄罗斯本土报价显示活动资格说明。标准类目费率、订单预估及历史入账仍使用各自适用的费率和凭据。'
  },
  {
    id: 'system-3.5.15-order-month',
    platform: 'system',
    market: 'all',
    title: '账本 3.5.15 按下单月份复核订单利润',
    summary: '未取消订单按下单日归属月份，后续到账、退款和费用回到原单更新。WB 店铺仓储和最低付款扣款按发生日单列。Yandex 跨境服务费支持核对人民币原始金额和促销抵扣。',
    systemChange: '逐单核对及导出区分实际、预估与待核金额。经营概览中的订单利润按订单收入减订单支出和产品成本计算。'
  },
  {
    id: 'system-3.5.14-market-accounting',
    platform: 'system',
    market: 'all',
    title: '账本 3.5.14 修正跨境人民币汇总和订单冲销核算',
    summary: 'Ozon 冲销后重新入账的同件商品按实际件数扣成本。WB 财报使用中俄文名称记录同一笔物流时按凭据核对重复费用。Yandex 将商品收入、补贴、退款与服务费分别核对。',
    systemChange: '跨境店在多店铺汇总中保留人民币原币金额。按下单日查看的利润随平台补录销售、退款和费用更新。'
  },
  {
    id: 'yandex-ru-placement-workbook-20270116-reviewed',
    platform: 'yandex',
    market: 'ru',
    title: 'Yandex 俄罗斯本土已公布 2027 年 1 月 16 日版类目费率',
    sourcePublishedAt: '2026-12-01',
    effectiveDate: '2027-01-16',
    sourceUrl: 'https://disk.yandex.ru/i/03Jm5mlRWFJChw',
    summary: '已从官方附件逐页核对 FBY、FBS、DBS、Express 四张表。每种履约方式有 13,392 个类目路径的标准费率可明确识别，另有 5 个路径各自列出不同费率。实际适用费用还取决于商品、订单和卖家合同条件。',
    systemChange: '在俄罗斯本土定价页选择 2027 年 1 月 16 日或之后的日期可查询新版标准费率。有歧义的类目标为待核。中国跨境定价继续读取单独的跨境合同表。'
  },
  {
    id: 'ozon-ru-buyer-paid-report-20261203',
    platform: 'ozon',
    market: 'ru',
    title: 'Ozon 本土订单报表改为显示买家实际支付金额',
    sourcePublishedAt: '2026-12-03',
    effectiveDate: '2026-12-03',
    sourceUrl: 'https://seller.ozon.ru/media/news/v-zakazakh-pokazhem-tsenu-realizatsii/',
    summary: '俄罗斯卖家后台的订单列表和新版订单报表在「Оплачено покупателем」列显示买家实际支付的成交价，已计入地区系数和额外折扣。订单详情中的「сумма для расчёта тарифа」提供另一个金额，供计算销售费率上限及部分罚款、服务费。',
    systemChange: '账本在俄罗斯本土订单详情中标出对应的两个字段。核对卖家实际入账、佣金和补贴时，请以该订单的财务流水为据。'
  },
  {
    id: 'system-3.5.13-contract-checks',
    platform: 'system',
    market: 'all',
    title: '账本 3.5.13 更新本土订单对账说明及中国跨境合同检查',
    summary: 'Ozon 本土订单详情增加买家实付和计费基数的核对说明。Yandex 中国跨境 FBP 合同中的部分 Dyson 类目采用不同的列布局，系统现可核实整张表的 11,197 个类目。',
    systemChange: '每日检查增加 WB 中国跨境卖家合同以及 Lotmi 服务协议。店铺切换、经营排名和汇总导出采用登记的市场及平台名。平台政策邮件按父账号及子账号所绑定的平台和市场投递。'
  },
  {
    id: 'system-3.5.12-shop-markets',
    platform: 'system',
    market: 'all',
    title: '账本 3.5.12 按本土和跨境区分账单、定价与政策',
    summary: '店铺名称标注适用市场。中国跨境店以人民币查看账目和定价，俄罗斯本土店以卢布查看。',
    systemChange: 'Lotmi 中国跨境政策单独追踪。人民币原币保留，异币项目按对应汇率核算。'
  },
  {
    id: 'lotmi-cn-seller-20261203',
    platform: 'ozon',
    market: 'cn',
    title: 'Lotmi 中国卖家中心公布跨境履约方式及结算周期',
    sourceUrl: 'https://seller.lotmi.cn/',
    summary: 'Lotmi 列出当地分销 GRS、卖家仓配送 FBS 和合作仓 FBP 三种方式，并说明每月结算两次。',
    systemChange: '每日核对 Lotmi 中国卖家中心的结算及履约说明。'
  },
  {
    id: 'system-3.5.11-yandex-scheduled-history',
    platform: 'system',
    title: '账本 3.5.11 自动补查 Yandex 全年财务缺口',
    summary: '已开启自动同步的店铺会分段补查最近 365 天的财务，在历史账期之间继续刷新近期收支。',
    systemChange: '付款、服务费和订单交易按各自可读日期记录。平台限流时保留补查进度。'
  },
  {
    id: 'system-3.5.10-yandex-bank-payments',
    platform: 'system',
    title: '账本 3.5.10 补记 Yandex 有银行凭据的历史订单收款',
    summary: '平台省略交易编号时，账本用付款单、日期、订单号、SKU 和卖家结算金额核对已结算款。',
    systemChange: '可核实的付款和退款按原订单入账，重复或无法区分的项目在明细中标为待核。'
  },
  {
    id: 'system-3.5.9-yandex-history',
    platform: 'system',
    title: '账本 3.5.9 支持按报表补查 Yandex 历史财务',
    summary: '选择 180 天或 365 天时，系统分别向平台读取付款和服务费报告，并根据店铺订阅读取可用的订单交易报告。',
    systemChange: '查看账期时可以核对每种报告的覆盖日期。平台未提供的订单明细保留待核状态。'
  },
  {
    id: 'system-3.5.8-wb-report-overlap',
    platform: 'system',
    title: '账本 3.5.8 修正 WB 不同类型报表的费用匹配',
    summary: '同一订单出现多笔同类物流费时，逐笔核对原币金额与出现次数。同期不同业务类型的日报可以分别计入。',
    systemChange: '店铺统计、排名和 Excel 使用已核验的日报和周报。重复费用只计一次，金额有分歧的记录标为待核。'
  },
  {
    id: 'system-3.5.7-wb-yandex-sync',
    platform: 'system',
    title: '账本 3.5.7 更新 WB 和 Yandex 订单及财务同步',
    summary: 'WB 按下单日读取订单统计，在官方财务配额内交替读取近期日报和周报。Yandex 自动补查近 90 天的历史账期和缺少订单的日期。',
    systemChange: 'WB 保留取消或退货的新状态，按订单匹配官方结算。Yandex 保留已取得的人民币结算金额，在报表暂未生成时保留原有记录。'
  },
  {
    id: 'system-3.5.6-ozon-sales-profit',
    platform: 'system',
    title: '账本 3.5.6 增加 Ozon 销售额与订单利润核对',
    summary: '按下单日查看 Ozon 有效销售额、订单收入和利润。经营概览列出销售额与订单收入之间的差额来源。',
    systemChange: '每日走势、订单明细和导出表使用同一批订单的核算结果，注明预估和待核金额。'
  },
  {
    id: 'system-3.5.5-wb-finance-recovery',
    platform: 'system',
    title: '账本 3.5.5 支持 Yandex 人民币结算，优先同步 WB 近期财报',
    summary: 'Yandex 按店铺业务设置识别人民币或卢布结算。WB 全年补账期间会优先检查上一个完整周和本周已发布的财报，限流结束后继续读取已保存的分页。',
    systemChange: '跨境订单区分买家支付币种和商家结算币种。WB 订单明细展示参考价、货物成本和费用待核原因，财报按订单匹配实际收支。'
  },
  {
    id: 'system-3.5.4-future-yandex',
    platform: 'system',
    title: '账本 3.5.4 支持按日期核对 Yandex 本土配送费',
    summary: '定价页可按新规生效日预览 FBY 和 FBS 的配送费用。新规后的未结订单区分新旧费率期间的历史样本，缺少适用费用资料时标记待核。',
    systemChange: '定价按单件重量、体积和低价条件计算，并区分法人买家和 LAAS。1 月 16 日版官方类目佣金附件下载超时，逐类费率仍待核，届时的报价会标明未确认项。已登记收支沿用平台财务流水。'
  },
  {
    id: 'ozon-ru-fbs-extra-sc-20261203',
    market: 'ru',
    platform: 'ozon',
    title: 'Ozon 俄罗斯 FBS 当日额外交货可获销售费率优惠',
    sourcePublishedAt: '2026-12-02',
    effectiveDate: '2026-12-03',
    sourceUrl: 'https://seller.ozon.ru/media/news/fbs-dadim-skidku-za-dop-otgruzku-v-sts/',
    summary: '卖家设置的发货时限在 6 小时以内（含），当天接到的订单在 16:00 前额外交到分拣中心，按电子排队记录准时到场且满足该单交货时限，可享公告所列的 0.5% 销售费率优惠。晚间常规交货适用原费率。',
    systemChange: '销售费率的折扣基数、跨境合同是否适用及逐单交货资格仍待核实。定价和暂入账预估暂不预扣优惠，已入账订单按平台实际佣金核对。'
  },
  {
    id: 'ozon-ru-merchant-push-20261203',
    market: 'ru',
    platform: 'ozon',
    title: 'Ozon 俄罗斯付费推送取消旺季系数',
    sourcePublishedAt: '2026-11-17',
    effectiveDate: '2026-12-03',
    sourceUrl: 'https://seller.ozon.ru/media/news/rassylka-pushej-obnovljaem-tarify/',
    summary: '购买推送服务时，手动单次推送每位收件人每条 ₽3，自动推送每位收件人每条 ₽2。两种推送均取消旺季系数。',
    systemChange: '这项营销费由实际推送触发，按平台扣费流水核对。单品报价和未结订单不会因为店铺可以使用推送而自动增加此项费用。中国跨境合同适用范围待核。'
  },
  {
    id: 'yandex-ru-fby-fbs-delivery-20270116',
    market: 'ru',
    platform: 'yandex',
    title: 'Yandex 预告 1 月 16 日调整俄罗斯本土 FBY、FBS 配送计费',
    sourcePublishedAt: '2026-12-01',
    effectiveDate: '2027-01-16',
    sourceUrl: 'https://partner.market.yandex.ru/news?directPostFeedId=a49da2a7b0e143e9b2b4abec14e5182d',
    summary: '以订单创建日期划分，俄罗斯本土普通 FBY 和 FBS 订单将取消按货价 5% 收取的买家配送费，改收按每件商品重量分档的拣配分拨费。法人买家销售和 LAAS 有单独规定，中段运输另按体积。',
    systemChange: '已核实新档位。每件不足 1 公斤为 ₽10，之后在 1、2、3、5、10、20 公斤分别升至 ₽20、40、60、120、160、220。普通低价商品不超过 ₽500 且不超过 5 升时，42% 综合费已含拣配与中程费。按下单日分期开启，已入账收支按实际流水核对。'
  },
  {
    id: 'system-3.5.3-yandex-refunds-costs',
    platform: 'system',
    title: '账本 3.5.3 更新 Yandex 订单退款与产品成本显示',
    summary: '按下单日期查看 Yandex 店铺时，经营概览将订单退款流水与官方订单报告中的退回扣款逐单核对，并标注金额来源。',
    systemChange: '顶部产品成本与人民币汇总采用同一批可估算利润的订单。取消订单的实际净损益在店铺经营净额中单独列示。'
  },
  {
    id: 'system-3.5.2-yandex-order-sales',
    platform: 'system',
    title: '账本 3.5.2 新增 Yandex 有效订单销售额',
    summary: '按下单时间查看 Yandex 店铺时，经营概览显示有效订单数、销售额和已取消单数，并单列财务报告已登记的买家付款。销售额可包含尚待结算的订单。',
    systemChange: '所选店铺汇总、人民币汇总和营业日报支持 Yandex 有效订单销售额。订单状态或金额待核时，概览会注明涉及的单数。'
  },
  {
    id: 'system-3.5.1-ozon-finance',
    platform: 'system',
    title: '账本 3.5.1 修复 Ozon 财务同步的佣金币种误报',
    summary: 'Ozon 部分流水改用新的佣金字段。旧字段为空时，账本会读取平台返回的卢布佣金，并逐笔核对销售、补贴、佣金和物流与平台净入账是否一致。',
    systemChange: '财务同步可以重新读取受影响日期。另列的补贴在金额核对一致后计入对应商品收入，已包含的补贴只计一次。'
  },
  {
    id: 'ozon-ru-2026-12-01-discount-commission',
    market: 'ru',
    platform: 'ozon',
    title: 'Ozon 俄罗斯卖家平台调整额外折扣与销售佣金的结算方式',
    summary: 'Ozon 在 11 月 30 日公告中说明，自 12 月 1 日起，平台给买家的额外折扣直接计入销售佣金公式，原先的折扣积分机制停止。核对时要同时看佣金和买家折扣，避免将同一折扣重复计入利润。',
    effectiveDate: '2026-12-01',
    sourcePublishedAt: '2026-11-30',
    sourceUrl: 'https://seller.ozon.ru/media/news/s-1-dekabrja-schitaem-uslugi-po-novomu/',
    systemChange: '已适配确认采用俄罗斯本土合同的店铺。按莫斯科下单时间区分新旧订单；新单优先使用成对的买家成交额和订单佣金预估，证据不足时标注估算依据。请在「店铺管理与连接」确认合同市场。'
  },
  {
    id: 'system-3.5.0-policy-monitor',
    platform: 'system',
    title: '账本 3.5.0 上线平台政策与系统更新通知',
    summary: '每天按北京时间检查三平台官方资料。父账号可在「账号与子账号」查看公告、来源检查状态、费率更新和邮箱投递状态。',
    systemChange: '定价可更新 WB 中国跨境类目佣金和 Yandex 俄罗斯类目费率。可在通知下查看费率来源、最近成功时间和失败重试状态。'
  }
];
