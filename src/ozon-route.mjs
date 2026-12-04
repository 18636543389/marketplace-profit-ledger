import { readFileSync } from 'node:fs';
const table = JSON.parse(readFileSync(new URL('./ozon-routes-20261030.json', import.meta.url),'utf8'));
const originNames = Object.keys(table.routes).sort();
const destinationNames = [...new Set(Object.values(table.routes).flatMap(Object.keys))].sort();
const clusterLabels = {
  'Алматы':'阿拉木图','Армения':'亚美尼亚','Астана':'阿斯塔纳','Беларусь':'白俄罗斯',
  'Воронеж':'沃罗涅日','Дальний Восток':'俄罗斯远东地区','Екатеринбург':'叶卡捷琳堡',
  'Казань':'喀山','Калининград':'加里宁格勒','Краснодар':'克拉斯诺达尔',
  'Красноярск':'克拉斯诺亚尔斯克','Кыргызстан':'吉尔吉斯斯坦','Махачкала':'马哈奇卡拉',
  'Москва, МО и Дальние регионы':'莫斯科、莫斯科州及偏远地区','Невинномысск':'涅温诺梅斯克',
  'Новосибирск':'新西伯利亚','Омск':'鄂木斯克','Оренбург':'奥伦堡','Пермь':'彼尔姆',
  'Ростов':'罗斯托夫','Самара':'萨马拉','Санкт-Петербург и СЗО':'圣彼得堡及西北地区',
  'Саратов':'萨拉托夫','Тверь':'特维尔','Тюмень':'秋明','Узбекистан':'乌兹别克斯坦',
  'Уфа':'乌法','Ярославль':'雅罗斯拉夫尔','Азербайджан':'阿塞拜疆','Грузия':'格鲁吉亚',
  'Туркменистан':'土库曼斯坦'
};
const routeLabel = name => clusterLabels[name] ? name+'（'+clusterLabels[name]+'）' : name;
const invalid = message => Object.assign(new Error(message),{status:400});
export const routeSource = 'https://cdn.ozone.ru/s3/ozon-disk-api/Seller-edu/files/commissions-tariffs/commissions/logistika-fbo-fbs-30102026_1789376537.xlsx';

export function ozonRoute(params) {
  if (params.options === '1') return {origins:originNames,destinations:destinationNames,labels:clusterLabels};
  const {lengthCm,widthCm,heightCm,priceBand,fulfillment,date,fromCluster='',toCluster=''} = params;
  if (!['FBO','FBS'].includes(fulfillment) || !['low','high'].includes(priceBand)) throw invalid('请选择 FBO 或 FBS 及商品成交价档。');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date || date<table.effectiveFrom || date>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow'}).format(new Date())) throw invalid('该日期缺少可核实的线路运价表。');
  const sides=[lengthCm,widthCm,heightCm].map(Number);
  if(sides.some(n=>!Number.isFinite(n)||n<=0||n>10000))throw invalid('请填写有效包装长宽高。');
  if((fromCluster && !originNames.includes(fromCluster)) || (toCluster && !destinationNames.includes(toCluster)))throw invalid('请选择运价表中的集群。');
  const liters=sides.reduce((a,b)=>a*b)/1000;
  const band=table.volumeUpperLimits.findIndex(max=>max===null||liters<=max+1e-12);
  const amounts=[];
  for(const origin of fromCluster?[fromCluster]:originNames){
    for(const [destination,rates] of Object.entries(table.routes[origin])){
      if(!toCluster||toCluster===destination) amounts.push(rates[band][priceBand==='low'?0:1]);
    }
  }
  if(!amounts.length)throw invalid('官方运价表没有这对集群的线路。');
  const range={minRub:Math.min(...amounts),maxRub:Math.max(...amounts)};
  const source='Ozon 官方线路运价表（2026-10-30 生效）';
  const shipping={mode:'ozon-route',lengthCm,widthCm,heightCm,weightKg:params.weightKg,fromCluster,toCluster,priceBand,fulfillment,rateDate:date,source,
    quote:{...range,date,fulfillment,fromCluster,toCluster,priceBand,volumeLiters:liters,routeCount:amounts.length,edition:table.effectiveFrom},
    warehouse:(routeLabel(fromCluster)||'全部发货集群')+' → '+(routeLabel(toCluster)||'全部目的集群')};
  return {source,asOf:table.effectiveFrom,url:routeSource,shipping,range};
}
