const round = value => Math.round((value + Number.EPSILON)*100)/100;
const fail = message => Object.assign(new Error(message),{status:400});

function currentComponents(item,fulfillment){
  if(!item || !['FBS','FBO'].includes(fulfillment) || item.price?.currency_code!=='RUB')return [];
  const schema=fulfillment.toLowerCase(), fees=item.commissions||{};
  const bases=[
    ['direct_flow_trans','正向运输',true],['deliv_to_customer','末端配送',false],
    ...(fulfillment==='FBS'?[['first_mile','首程接收',true]]:[['fulfillment','履约处理',false]]),
  ];
  const amount=v=>v!==null && v!==undefined && /^\d+(?:\.\d+)?$/.test(String(v)) && Number.isFinite(Number(v))?Number(v):null;
  const rows=[];
  for(const [key,label,range] of bases){
    const prefix=schema+'_'+key;
    const minRub=amount(fees[prefix+(range?'_min_amount':'_amount')]);
    const maxRub=amount(fees[prefix+(range?'_max_amount':'_amount')]);
    if(minRub===null || maxRub===null || maxRub<=0 || minRub>maxRub)continue;
    rows.push({type:key,label,minRub,maxRub});
  }
  return rows;
}

export async function fetchOzonShipping({client,sku,fulfillment,date,now=new Date()}){
  if(!/^[1-9]\d{0,29}$/.test(sku||''))throw fail('请输入本店商品的 Ozon 平台数字 SKU。');
  if(!['FBO','FBS','RFBS','FBP'].includes(fulfillment))throw fail('请选择 Ozon 履约方式。');
  const warnings=[];
  let rates=[];
  if(['FBO','FBS'].includes(fulfillment)){
    try{
      const products=await client.request('/v3/product/info/list',{sku:[sku]});
      const found=(products.items||[]).filter(item=>String(item.sku)===sku || item.sources?.some(source=>String(source.sku)===sku));
      const id=found.length===1?String(found[0].id):'';
      if(/^[1-9]\d*$/.test(id)){
        const data=await client.request('/v5/product/info/prices',{filter:{product_id:[id],visibility:'ALL'},limit:1});
        const matched=data.items?.filter(item=>String(item.product_id)===id)||[];
        if(matched.length===1)rates=currentComponents(matched[0],fulfillment);
      }
      if(!rates.length)warnings.push('当前商品价格接口未返回可识别的 RUB 配送分项。');
    }catch(error){
      const message=error.code==='RATE_LIMIT'?'Ozon 当前运费查询达到平台限额。':'暂时无法读取 Ozon 商品配送费分项。';
      throw Object.assign(new Error(message),{status:error.code==='RATE_LIMIT'?429:502});
    }
  }
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow'}).format(now);
  const required=fulfillment==='FBS'?['direct_flow_trans','deliv_to_customer','first_mile']:['direct_flow_trans','deliv_to_customer'];
  const parts=rates.filter(rate=>required.includes(rate.type));
  const official=today===date && parts.length===required.length ? {
    kind:'current-upper',sku,fulfillment,asOf:now.toISOString(),date,
    minRub:round(parts.reduce((sum,r)=>sum+r.minRub,0)),amountRub:round(parts.reduce((sum,r)=>sum+r.maxRub,0)),components:parts
  } : null;
  return {platform:'ozon',sku,fulfillment,date,asOf:now.toISOString(),source:'Ozon Seller API 商品配送报价',url:'https://docs.ozon.ru/api/seller/#operation/ProductAPI_GetProductInfoPricesV5',rates,official,warnings};
}
