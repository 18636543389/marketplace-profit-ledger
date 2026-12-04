// A new revision gets its own stable ID so owners also receive later implementation updates.
export const reviewedPolicyUpdates = [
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
