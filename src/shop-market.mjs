const marketCode = value => ['cn','ru'].includes(value) ? value : '';

export function ozonCompanyMarket(company) {
  const country=String(company?.country??'').trim().toLowerCase();
  if (['cn','chn','china','китай','кнр','中国','香港','中国香港','hk','hong kong','гонконг'].includes(country)) return 'cn';
  if (['ru','rus','russia','russian federation','россия','российская федерация','俄罗斯'].includes(country)) return 'ru';
  return '';
}

export function sellerMarket(platform,settings={}) {
  if (platform==='ozon') return marketCode(settings.ozonOfficialMarket)||marketCode(settings.ozonSellerMarket);
  if (platform==='wb') return marketCode(settings.wbSellerMarket)||(settings.accountId?'ru':'');
  if (platform==='yandex') return ({CNY:'cn',RUB:'ru'})[settings.yandexBusinessCurrency]||marketCode(settings.yandexSellerMarket);
  return '';
}

export function shopPresentation(platform,settings={},fallback='') {
  const market=sellerMarket(platform,settings);
  const baseName=settings.shopName||fallback;
  const suffix=market==='cn'?'跨境':market==='ru'?'本土':'';
  // Strip only an existing display suffix. A shop actually named “跨境店” keeps its name.
  const clean=baseName.replace(/\s*(?:[（(](?:跨境|本土)[）)]|[·｜|]\s*(?:跨境|本土))\s*$/u,'').trim()||baseName;
  const bound=Boolean(settings.clientId||settings.campaignId||settings.accountId);
  const name=suffix?clean+' · '+suffix:bound?clean+' · 市场待确认':baseName;
  const platformName=platform==='ozon'&&market==='cn'?'Lotmi':({ozon:'Ozon',wb:'Wildberries',yandex:'Yandex Market'})[platform]||platform;
  return {name,baseName,platformName,sellerMarket:market,displayCurrency:market==='cn'?'CNY':'RUB'};
}

export function ozonStoredRates(store) {
  const finance=store.db.prepare(`SELECT DISTINCT json_extract(value,'$.rubPerCny') rate,json_extract(value,'$.fxSource') source
    FROM entries WHERE mode='live' AND id>=? AND id<? AND json_extract(value,'$.originalCurrency')='CNY'`);
  const orders=store.db.prepare("SELECT value FROM order_meta WHERE mode='live' AND posting_number=?");
  function known(rates) {
    if (!rates.length) return null;
    const {rate,source}=rates[0];
    if (!Number.isFinite(rate)||rate<=0||!['configured','default'].includes(source)||rates.some(r=>r.rate!==rate||r.source!==source))
      throw new Error('同一笔人民币记录的历史汇率缺失或冲突，请核对原始流水。');
    return {rubPerCny:rate,fxSource:source};
  }
  return {
    findFinanceFx(id) { const prefix='ozon:'+id;return known(finance.all(prefix+':',prefix+';')); },
    findOrderFx(posting,sku) { const row=orders.get(String(posting));if(!row)return null;
      return known((JSON.parse(row.value).products||[]).filter(p=>(p.originalCurrency==='CNY'||p.originalPricing||p.ozonPostingCommissionCny!=null)&&String(p.sku)===String(sku)).map(p=>({rate:p.rubPerCny,source:p.fxSource}))); }
  };
}
