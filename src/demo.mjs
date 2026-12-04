export function demoData() {
  const entries=[]; const base=new Date();
  const products=[['DEMO-101','极简收纳盒 · 大号',1190,248],['DEMO-102','桌面补光灯 · 白色',2690,890],['DEMO-103','保温随行杯 · 雾灰',1690,510],['DEMO-104','编织储物篮 · 原色',990,null]];
  for(let i=0;i<18;i++) {
    const date=new Date(base.getTime()-(17-i)*86400000).toISOString().slice(0,10);
    const [sku,name,price]=products[i%4], quantity=i%5===0?2:1;
    const postingNumber=`DEMO-${String(800001+i)}-001`;
    const add=(suffix,category,amount,qty=null)=>entries.push({id:postingNumber+'-'+suffix,date,postingNumber,sku,offerId:sku,name,category,amount,quantity:qty,currency:'RUB',rawType:'演示 · '+category});
    add('sale','sale',price*quantity,quantity);add('commission','commission',-Math.round(price*quantity*.24));add('delivery','logistics',-150-quantity*35);add('acquiring','other',-Math.round(price*quantity*.015));
    if(i===5||i===14)add('refund','refund',-price,1);
  }
  const today=base.toISOString().slice(0,10);
  entries.push({id:'DEMO-SHARED',date:today,postingNumber:'',sku:'',offerId:'',name:'店铺仓储费',category:'other',amount:-320,quantity:null,currency:'RUB',rawType:'演示 · 未分配仓储费'});
  return {entries,costs:products.filter(p=>p[3]!==null).map(p=>({sku:p[0],unitCost:p[3],currency:'RUB',effectiveFrom:'2020-01-01'})),from:entries[0].date,to:today};
}
