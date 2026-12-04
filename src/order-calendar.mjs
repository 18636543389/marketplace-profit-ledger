const zones=['Europe/Moscow','Asia/Shanghai'];
const formats=new Map(zones.map(zone=>[zone,new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'})]));
export function validateOrderTimeZone(zone){
  if(!formats.has(zone))throw new Error('订单日期时区仅支持 Europe/Moscow 或 Asia/Shanghai。');
  return zone;
}
export function projectOrderDate(orderAt,originalDate,zone){
  validateOrderTimeZone(zone);
  const iso=typeof orderAt==='string'&&/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(orderAt);
  const instant=iso?Date.parse(orderAt):NaN;
  if(!Number.isFinite(instant)||!Number.isFinite(Date.parse(iso[1]))||new Date(Date.parse(iso[1])).toISOString().slice(0,10)!==iso[1])return {date:originalDate??null,fallback:Boolean(originalDate)};
  return {date:formats.get(zone).format(instant),fallback:false};
}
