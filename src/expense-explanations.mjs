// Display-only explanations. They never reclassify ledger amounts, infer a
// tariff, or turn a positive adjustment into a proven refund.
const text=value=>typeof value==='string'?value.trim():'';
const normalized=value=>text(value).toLocaleLowerCase('ru').replaceAll('ё','е').replace(/\s+/g,' ');
const meaning=(label,explanation,trigger)=>({label,explanation,trigger,knownMeaning:true});
const OZON=[
 ['1',['Эквайринг'],'支付收单手续费','买家支付对应的收单服务费用。','支付收单环节'],
 ['3',['Продвижение бренда'],'品牌推广费','平台记录的品牌推广服务金额。','品牌推广服务'],
 ['12',['Кросс-докинг'],'越库中转费','商品经中转节点转运的服务费用。','越库中转运输'],
 ['15',['Утилизация'],'商品销毁处置费','平台记录的商品处置服务金额，不能据此认定具体损坏原因。','商品处置环节'],
 ['16',['Обработка отправления Drop-off'],'Drop-off 交货处理费','平台接收并处理 Drop-off 交货包裹的服务费用。','Drop-off 包裹接收处理'],
 ['17',['Обработка отправления Drop-off партнёрами'],'合作方 Drop-off 交货处理费','合作方接收并处理 Drop-off 交货包裹的服务费用。','合作方 Drop-off 处理'],
 ['22',['Рассрочка'],'分期付款服务费','平台记录的分期付款服务费用。','分期付款服务'],
 ['29',['Доставка до места выдачи'],'送达取货点费用','包裹配送至买家取货地点的费用。','取货点配送'],
 ['32',['Логистика'],'平台物流费','平台记录的物流服务金额；此类型没有进一步细分运输环节。','物流运输'],
 ['38',['Обеспечение материалами для упаковки товара'],'包装材料费','为商品提供包装材料的服务费用。','提供包装材料'],
 ['39',['Упаковка товара партнёрами'],'合作方商品包装费','合作方执行商品包装的服务费用。','合作方包装操作'],
 ['41',['Оплата за клик'],'按点击付费广告','广告点击对应的推广费用；本金额来自实际流水，未重新按点击量估算。','广告点击计费'],
 ['45',['Обработка возвратов, отмен и невыкупов партнёрами'],'合作方退货取消与未取货处理费','合作方处理退货、取消或买家未领取包裹的服务费用；这是处理费，不是退回商品销售款。','退货取消或未取货处理'],
 ['50',['Бонусы продавца - рассылка'],'卖家奖励消息推送费','平台记录的“卖家奖励—消息推送”服务费用。','奖励消息推送服务'],
 ['52',['Подписка Premium'],'Premium 订阅费','Premium 服务订阅的扣费或调整；未从金额推测订阅周期。','Premium 订阅'],
 ['54',['Продвижение товара','Продвижение'],'商品推广费','平台记录的商品推广服务费用；若未给出细分，不能仅凭此类型确认按点击或按订单计费。','商品推广服务'],
 ['57',['Корректировка стоимости услуг'],'平台服务费调整','平台对已计服务费用进行金额调整；具体原费用及调整原因以平台明细为准。','服务费用更正'],
 ['59',['Обратная логистика'],'逆向物流费','商品或包裹退回运输产生的物流费用；不是买家退款金额。','包裹退回运输'],
 ['71',['Вывоз товара со склада силами Ozon'],'Ozon 仓库提货运输费','由 Ozon 执行商品从仓库运出的服务费用。','仓库提货与运出'],
 ['72',['Взаимозачет требований между Договорами','Взаимозачет'],'合同间资金抵销','不同合同之间的应收应付抵销；在本账本独立列示，不作为新增经营费用。','合同资金抵销'],
 ['74',['Звёздные товары'],'“星级商品”推广费','平台名为“Звёздные товары”的推广服务金额；不据此推算具体计费费率。','星级商品推广服务'],
 ['76',['Страхование товара от массовых повреждений'],'商品批量损坏保险费','平台记录的商品批量损坏保险费用；此扣费本身不代表商品已经损坏。','商品保险服务'],
 ['79',['Временное размещение товара партнерами','Временное размещение товара партнёрами'],'合作方临时存放费','商品在合作方暂时存放产生的服务费用。','合作方临时存放'],
 ['92',['Жалобы покупателей'],'买家投诉相关费用','平台将本项标为买家投诉相关费用；具体投诉事实与收费依据需查看对应平台记录。','平台标记买家投诉'],
 ['93',['Превышение индекса ошибок'],'错误指标超标费用','平台将本项标为错误指标超标；此类型未说明具体错误、阈值或收费公式。','平台标记错误指标超标'],
 ['94',['Отгрузка в нерекомендованный слот'],'非推荐时段交货费','平台记录在非推荐交货时段产生的费用；具体时段以平台交货记录为准。','非推荐时段交货'],
 ['96',['Ускоренный сбор отзывов'],'加速收集评价费','为商品加速收集买家评价或评分的服务费用。','加速收集评价服务'],
 ['98',['Доставка до места выдачи силами Ozon'],'Ozon 送达取货点费用','由 Ozon 执行包裹到取货地点的配送费用。','Ozon 取货点配送'],
 ['116',['Сбор первых отзывов'],'首批评价收集费','平台记录的商品首批评价收集服务费用。','首批评价收集'],
 ['119',['Баллы в чате с покупателем'],'买家聊天积分费用','平台记录的买家聊天场景积分费用；不把积分数量推作新增销售。','买家聊天积分'],
 ['126',['Аналитика Premium'],'Premium 数据分析费','Premium 数据分析服务费用，区别于其他 Premium 订阅项目。','Premium 数据分析'],
 ['127',['Аналитика Plus'],'Plus 数据分析费','Plus 数据分析服务费用。','Plus 数据分析'],
];
const WB={
 retailAmount:['商品零售金额','平台零售销售或退货金额。','销售或退货'],
 vw:['平台佣金（未含税）','WB 财报独立列示的未含税佣金；退货冲回按平台符号保留。','商品佣金'],
 vwNds:['平台佣金税额','WB 财报佣金对应的税额；未另按税率重算。','佣金税额'],
 acquiringFee:['支付处理费','WB 财报支付处理服务金额。','买家支付处理'],
 grossToPayout:['零售金额至净货款差额调整','净货款减零售金额，再扣除已单列佣金、佣金税额和支付处理费后的剩余差额。平台折扣等可能包含其中；不能把全部差额直接认定为折扣或广告。','零售金额与净货款对账'],
 forPay:['货款调整或独立服务净额','来自 WB 应付卖家净额列；非标准销售、退货行不新增销量。具体原因保留在平台业务类型中。','卖家净额调整'],
 deliveryService:['配送运输费','平台独立物流费用列；具体配送或退回方向按原始业务原因核对。','配送运输'],
 paidStorage:['仓储费','平台仓储费用列；未用本金额反推仓储天数。','商品仓储'],
 paidAcceptance:['入库验收费','平台入库验收服务费用列。','入库验收'],
 penalty:['平台罚款','平台罚款列记录的扣款或冲回；没有原因时不推测违规事项。','平台罚款记录'],
 deduction:['平台扣款（原因见明细）','平台独立扣款列；扣款原因由原始业务细分类说明。','平台扣款记录'],
 additionalPayment:['平台费用调整','来自 WB 费用调整列 additionalPayment；方向按平台原始金额换算，不因列名推断为卖家收入。','平台费用调整'],
 cashbackAmount:['忠诚积分扣回','平台忠诚积分金额列；退货时按平台方向保留返还或冲回。','忠诚积分核算'],
 cashbackCommissionChange:['忠诚计划费用','平台忠诚计划服务费用列；不重复计入商品佣金。','忠诚计划服务'],
 cashbackDiscount:['忠诚折扣补偿','平台忠诚折扣对应的补偿或补偿扣回。','忠诚折扣补偿'],
};
const WB_LABEL_FIELDS={
 'WB 商品零售销售额':'retailAmount','WB 退货零售金额':'retailAmount','WB 佣金（未含税）':'vw','WB 佣金税额':'vwNds','WB 支付处理费':'acquiringFee','WB 零售至净货款调整（含平台折扣等）':'grossToPayout','WB 货款调整或独立服务净额':'forPay','WB 净货款（缺少可用零售金额）':'forPay','WB 配送':'deliveryService','WB 仓储':'paidStorage','WB 入库验收':'paidAcceptance','WB 罚款':'penalty','WB 其他扣款':'deduction','WB 平台费用调整':'additionalPayment','WB 忠诚积分扣回':'cashbackAmount','WB 忠诚计划费用':'cashbackCommissionChange','WB 忠诚折扣补偿':'cashbackDiscount',
};
const YANDEX={
 placement:['商品上架销售服务费','平台商品投放服务的实际净费用。','商品投放服务'],sale_commission:['销售委托服务费','平台销售委托服务的实际净费用。','销售委托'],item_booking:['商品预订服务费','平台商品预订服务的实际净费用。','商品预订'],
 warehouse_processing:['仓库处理费','仓库商品处理服务费用。','仓库操作'],goods_acceptance:['货品入库费','货品接收入库的服务费用。','商品入库'],loyalty_and_reviews:['忠诚计划与评价费用','平台将本项归入忠诚计划与评价服务；具体子服务以原始名称为准。','忠诚计划与评价服务'],boost:['销售推广广告费','平台销售推广服务的净费用。','销售推广'],installment_plan:['分期付款服务费','平台分期付款服务的净费用。','分期付款'],delivery:['买家配送费','商品向买家配送的服务费用。','买家配送'],crossregional_delivery:['中程运输费','跨区域中程运输的服务费用。','区域间运输'],express_delivery:['极速配送费','平台极速配送服务费用。','极速配送'],delivery_from_abroad:['跨境配送费','商品从境外配送的服务费用。','跨境配送'],agency_commission_3pl:['第三方运输服务费','第三方物流承运服务费用。','第三方运输'],payment_accepting:['收款手续费','接收买家付款的服务费用。','买家付款接收'],payment_transfer:['转款手续费','向卖家转付货款的服务费用。','卖家货款转付'],money_withdraw:['资金转出服务费','平台资金转出委托服务费用。','资金转出'],intake_logistics:['订单揽收费','平台接收订单包裹的服务费用。','订单揽收'],order_processing:['分拣中心处理费','分拣中心或收货点的订单处理服务费用。','分拣中心处理'],order_processing_on_warehouse:['仓库订单处理费','仓库对订单执行处理操作的服务费用。','仓库订单处理'],storage_of_returns:['未取货与退货仓储费','未被买家领取的商品和退货商品在平台存放的费用；不等于商品销售退款。','未取货或退货商品存放'],reception_of_surplus:['超量商品接收费','平台接收多余商品的服务费用。','超量商品接收'],product_marking:['商品贴标费','商品标识或标签处理费用。','商品贴标'],export_from_warehouse:['仓库提货费','商品从仓库提取运出的服务费用。','仓库提货'],utilization:['商品销毁处置费','商品销毁或处置服务费用；具体处置原因以平台记录为准。','商品处置'],expropriation:['商品转售服务费','平台商品转售相关服务金额。','商品转售'],extended_service_access:['扩展服务使用费','平台扩展服务访问或使用费用；具体权益以平台服务名称为准。','扩展服务'],business_subscription:['企业订阅费','平台企业订阅服务费用。','企业订阅'],personal_manager:['专属客户经理服务费','平台客户经理服务费用。','客户经理服务'],
 shelf:['货架展示广告费','平台 shelf 广告服务金额。','货架展示广告'],'cpm-boost':['曝光推广广告费','平台 cpm-boost 广告服务金额；未按曝光数量重新计费。','曝光推广'],'product-banners':['商品横幅广告费','平台商品横幅广告服务金额。','商品横幅广告'],banners:['横幅广告费','平台横幅广告服务金额。','横幅广告'],pushes:['推送广告费','平台消息推送广告服务金额。','消息推送广告'],popups:['弹窗广告费','平台弹窗广告服务金额。','弹窗广告'],mailing:['邮件推广费','平台邮件推广服务金额。','邮件推广'],web:['网页广告费','平台 web 广告服务金额。','网页广告'],tv:['电视广告费','平台 tv 广告服务金额。','电视广告'],'yandex-market':['Yandex Market 广告费','平台 yandex-market 广告服务金额。','Yandex Market 广告'],pads:['pads 广告服务费','平台将该报表归为 pads 广告服务；未提供更细投放位置。','pads 广告服务'],
};
for(const sheet of ['paid_storage_before_31-05-22','paid_storage_after_01-06-22','paid_storage_after_01-09-26'])YANDEX[sheet]=['商品仓储费','平台商品仓储费用。','商品仓储'];
const YANDEX_PAYMENTS={ '买家付款':['买家付款','有明确平台处理日期的买家付款。','买家货款登记'],'平台折扣补偿付款':['平台折扣补偿','平台折扣补偿实际付款，独立于商品销售金额。','折扣补偿登记'],'SberСпасибо 补偿付款':['SberСпасибо 积分补偿','平台 SberСпасибо 积分补偿付款。','积分补偿登记'],'Plus 积分补偿付款':['Plus 积分补偿','平台 Plus 积分补偿付款。','积分补偿登记'],'退回买家付款':['买家退款','退回买家的货款。','买家退款登记'],'退回平台折扣补偿':['平台折扣补偿扣回','退回此前平台折扣补偿的金额。','折扣补偿扣回'],'退回 SberСпасибо 补偿':['SberСпасибо 补偿扣回','退回此前 SberСпасибо 补偿的金额。','补偿扣回'],'退回 Plus 补偿':['Plus 补偿扣回','退回此前 Plus 积分补偿的金额。','补偿扣回'],'瑕疵品退货补偿扣款':['瑕疵品退货费用补偿','平台记录的瑕疵品退货费用补偿扣款。','瑕疵品退货补偿'] };

export function explainExpense(entry,platform='ozon'){
 const rawType=text(entry.rawType), parts=rawType.split(' · '),match=/^(\d+):\s*(.*)$/.exec(rawType);
 let platformOperationCode=text(entry.platformOperationCode)|| (platform==='ozon'?match?.[1]||'':''),platformOperationName=text(entry.platformOperationName)|| (platform==='ozon'?match?.[2]||rawType:platform==='wb'?parts[1]||'':text(entry.serviceName)||parts.slice(1).join(' · '));
 let platformReason=text(entry.platformReason)|| (platform==='wb'?parts.slice(2).join(' · '):text(entry.serviceName));
 let sourceField=text(entry.sourceField)|| (platform==='wb'?WB_LABEL_FIELDS[parts[0]]|| (/^wb:[^:]+:([^:]+)$/.exec(text(entry.id))?.[1]||''):'');
 if(platform==='ozon'&&!sourceField)sourceField=match?'accrued':['sale_amount','sale_amount + bonus','seller_price × quantity','sale_commission','commission'].includes(rawType)?rawType:'';
 let result;
 if(platform==='ozon'){
  const rule=OZON.find(([code,names])=>code===platformOperationCode&&names.some(name=>normalized(name)===normalized(platformOperationName)));
  if(rule)result=meaning(...rule.slice(2));
  else if(rawType==='sale_amount'||rawType==='seller_price × quantity')result=meaning('商品销售金额','平台商品销售总额；负数在本账本列为退款或冲销。','商品销售或冲销');
  else if(rawType==='sale_amount + bonus')result=meaning('商品销售金额（含折扣补贴）','商品金额与单列的折扣补贴合计，已与平台流水总额核对。平台共同出资已含在商品金额中。','商品销售或冲销');
  else if(rawType==='sale_commission'||rawType==='commission')result=meaning('商品销售佣金','平台直接返回的商品销售佣金金额。','商品销售佣金');
  else if(rawType==='未分类差额（待核对）')result=meaning('父流水与子费用的未解释差额','父流水总额减已提供子项后的算术差额。平台未给出具体收费原因，不认定为任何既定费用。','父子流水金额核对');
 }else if(platform==='wb'){
  if(WB[sourceField])result=meaning(...WB[sourceField]);
  const reason=normalized(platformReason);
  if(['deduction','additionalPayment'].includes(sourceField)&&reason==='остаток по минимальному платежу')result=meaning('最低付款余额扣款','平台细分类明确为“最低付款余额”。本项来自费用调整或扣款列，不是商品销售，也不是自动新增广告费。','最低付款余额结算');
  else if(['deduction','additionalPayment'].includes(sourceField)&&/^(оплата|услуги|удержание за|возврат за)?\s*(продвижение|реклам)/u.test(reason))result=meaning('广告推广费用调整','平台细分类明确涉及广告或推广；具体活动名称保留在原始原因中。','广告推广费用结算');
  else if(['deduction','additionalPayment'].includes(sourceField)&&/^(подписка\s+джем|джем|подписка)$/u.test(reason))result=meaning('订阅服务费用调整','平台细分类明确为订阅服务；具体方案以原始原因核对。','订阅服务结算');
  else if(['deduction','additionalPayment'].includes(sourceField)&&/^(баллы за отзывы|отзывы за баллы|вознаграждение за отзывы)$/u.test(reason))result=meaning('评价奖励费用','平台细分类明确为评价奖励或评价积分费用。','评价奖励结算');
  if(result&&platformReason)result.explanation+=' 平台具体原因：'+platformReason+'。';
  else if(result&&['deduction','additionalPayment','penalty','forPay'].includes(sourceField))result.explanation+=' 平台未提供更具体的原因，需结合业务类型核对。';
 }else if(platform==='yandex'){
  const sheet=text(entry.sourceSheet).replace(/\.json$/,'');
  if(YANDEX[sheet])result=meaning(...YANDEX[sheet]);
  else if(text(entry.financeSource)==='united-orders-payment'&&YANDEX_PAYMENTS[rawType.replace(/^YANDEX:\s*/, '')])result=meaning(...YANDEX_PAYMENTS[rawType.replace(/^YANDEX:\s*/, '')]);
  if(result&&text(entry.financeSource)==='united-marketplace-services')result.explanation+=' 账本只计平台净费用；已记录的积分抵扣与抵扣前金额供核对，不重复加入花费。';
 }
 if(!result)result={label:'未识别的具体收支（待核）',explanation:'平台未说明具体原因，原始类型：'+(rawType||'未提供')+'。已保留原始金额，未猜测为广告、罚款或其他具体费用。',trigger:'未提供可确认的业务环节',knownMeaning:false};
 const correctionFields=Array.isArray(entry.manualCorrection?.fields)?entry.manualCorrection.fields.filter(field=>['amount','date','category','quantity'].includes(field)):[];
 if(correctionFields.length)result.explanation+=' 管理员已人工更正：'+correctionFields.join('、')+'；当前金额或字段以人工更正为准，平台原服务费与积分仅作来源参考。';
 const sourceFields=[['platformOperationCode','平台费用编码',platformOperationCode],['platformOperationName','平台业务名称',platformOperationName],['platformReason','平台具体原因',platformReason],['sourceField','原金额字段',sourceField],['sourceSheet','来源报告页',text(entry.sourceSheet)],['financeSource','来源接口',text(entry.financeSource)],['documentType','平台单据类型',text(entry.documentType)]].filter(([, ,value])=>value).map(([field,label,value])=>({field,label,value}));
 return {...result,platformOperationCode,platformOperationName,platformReason,sourceField,sourceFields,manuallyCorrected:correctionFields.length>0};
}

export function expenseDirection(category,inflow,outflow){
 const direction=inflow>0&&outflow>0?'mixed':outflow>0?'outflow':inflow>0?'inflow':'zero';
 const directionLabel=direction==='mixed'?'含扣款和返还/调整':direction==='zero'?'零金额':category==='refund'?direction==='outflow'?'退款支出':'退款冲回':category==='sale'?direction==='inflow'?'销售入账':'销售冲销':category==='settlement'?'资金抵销':direction==='outflow'?'费用扣款或负向调整':'费用返还或正向调整';
 const directionExplanation=direction==='mixed'?'扣款与正向返还分别列示，净额为二者合计；不能把正调整全部认作买家退款。':direction==='outflow'?'负数减少平台净入账；是否为退款以原始收支分类和平台业务原因为准。':direction==='inflow'?'正数增加平台净入账；费用类正数表示返还或调整，不能据此认定新增销售或退货。':'此项不产生净金额变动。';
 return {direction,directionLabel,directionExplanation};
}
