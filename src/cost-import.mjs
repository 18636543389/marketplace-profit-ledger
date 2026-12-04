import {inflateRawSync,crc32} from 'node:zlib';
import {posix} from 'node:path';
import {writeXlsx} from './xlsx-backup.mjs';

const MAX_FILE=3*1024*1024,MAX_XML=12*1024*1024,MAX_ROWS=10000,MAX_COLUMNS=64;
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const text=value=>String(value??'').trim();
const validDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
const aliases={sku:['sku','商品sku','平台sku'],unitCost:['unitcost','单位成本','采购单价','单件进货成本'],currency:['currency','币种','成本币种'],effectiveFrom:['effectivefrom','生效日期','成本生效日期']};

function xmlText(value){
 return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,(_m,name)=>{
  if(name[0]==='#'){const n=name[1].toLowerCase()==='x'?parseInt(name.slice(2),16):Number(name.slice(1));if(n<1||n>0x10ffff||n>=0xd800&&n<=0xdfff)throw fail('Excel 含无效字符。');return String.fromCodePoint(n);}
  return {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"}[name.toLowerCase()];
 });
}
const attr=source=>Object.fromEntries([...source.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(m=>[m[1],xmlText(m[2]??m[3])]));
export function zipFiles(buffer,{maxFile=MAX_FILE,maxXml=MAX_XML}={}){
 const invalid=()=>fail('Excel 文件损坏、加密或格式不受支持，请另存为 .xlsx 后重试。');
 if(buffer.length<22||buffer.length>maxFile)throw invalid();
 let end=buffer.length-22;for(;end>=Math.max(0,buffer.length-65557);end--)if(buffer.readUInt32LE(end)===0x06054b50&&end+22+buffer.readUInt16LE(end+20)===buffer.length)break;
 if(end<0||buffer.readUInt32LE(end)!==0x06054b50||buffer.readUInt16LE(end+4)||buffer.readUInt16LE(end+6))throw invalid();
 const count=buffer.readUInt16LE(end+10),start=buffer.readUInt32LE(end+16),size=buffer.readUInt32LE(end+12);
 if(count<1||count>200||count!==buffer.readUInt16LE(end+8)||start+size!==end)throw invalid();
 const files=new Map();let offset=start,total=0;
 try{for(let i=0;i<count;i++){
  if(offset+46>end||buffer.readUInt32LE(offset)!==0x02014b50)throw invalid();
  const flags=buffer.readUInt16LE(offset+8),method=buffer.readUInt16LE(offset+10),checksum=buffer.readUInt32LE(offset+16),compressed=buffer.readUInt32LE(offset+20),length=buffer.readUInt32LE(offset+24),nameLength=buffer.readUInt16LE(offset+28),extra=buffer.readUInt16LE(offset+30),comment=buffer.readUInt16LE(offset+32),local=buffer.readUInt32LE(offset+42);
  const name=buffer.toString('utf8',offset+46,offset+46+nameLength);offset+=46+nameLength+extra+comment;
  if(offset>end||!name||name.includes('\\')||name.startsWith('/')||name.split('/').includes('..')||files.has(name)||/vbaProject|\.bin$/i.test(name)||flags&1||![0,8].includes(method)||length>maxXml||(total+=length)>maxXml||local+30>start||buffer.readUInt32LE(local)!==0x04034b50)throw invalid();
  const localNameLength=buffer.readUInt16LE(local+26),localExtra=buffer.readUInt16LE(local+28),dataStart=local+30+localNameLength+localExtra;
  if(buffer.readUInt16LE(local+8)!==method||buffer.readUInt16LE(local+6)!==flags||buffer.toString('utf8',local+30,local+30+localNameLength)!==name||dataStart+compressed>start)throw invalid();
  const bytes=buffer.subarray(dataStart,dataStart+compressed),data=method===8?inflateRawSync(bytes,{maxOutputLength:maxXml}):bytes;
  if(data.length!==length||crc32(data)!==checksum)throw invalid();files.set(name,data);
 }}catch(e){if(e?.status)throw e;throw invalid();}
 if(offset!==end)throw invalid();
 const read=name=>{
  if(!files.has(name))throw fail('Excel 缺少必要工作表结构：'+name);
  let value;try{value=new TextDecoder('utf-8',{fatal:true}).decode(files.get(name));}catch{throw invalid();}
  if(/<!DOCTYPE|<!ENTITY/i.test(value))throw fail('Excel 不支持 DTD 或自定义实体。');return value;
 };
 return {files,read};
}
export function xlsxRecords(buffer,{maxColumns=MAX_COLUMNS,singleSheet=false,sheetName,maxRows=MAX_ROWS,maxFile,maxXml}={}){
 const {files,read}=zipFiles(buffer,{maxFile,maxXml}),workbook=read('xl/workbook.xml'),relations=read('xl/_rels/workbook.xml.rels');
 if(singleSheet&&[...workbook.matchAll(/<(?:\w+:)?sheet\b/g)].length!==1)throw fail('周报包含多张工作表，请上传单表明细。');
 const sheets=[...workbook.matchAll(/<(?:\w+:)?sheet\b([^>]*?)\/?\s*>/g)].map(m=>attr(m[1]));
 const sheet=sheetName?sheets.find(s=>s.name===sheetName):sheets[0];
 if(!sheet)throw fail('Excel 中缺少指定工作表。');
 const relation=[...relations.matchAll(/<(?:\w+:)?Relationship\b([^>]*?)\/?\s*>/g)].map(m=>attr(m[1])).find(r=>r.Id===sheet['r:id']);
 if(!relation||relation.TargetMode==='External')throw fail('Excel 的首个工作表不是内嵌工作表。');
 const path=relation.Target.startsWith('/')?relation.Target.slice(1):posix.normalize('xl/'+relation.Target);if(!path.startsWith('xl/worksheets/')||path.includes('..'))throw fail('Excel 工作表路径无效。');
 const strings=[];
 const getTexts=source=>[...source.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)].map(m=>xmlText(m[1])).join('');
 if(files.has('xl/sharedStrings.xml'))for(const m of read('xl/sharedStrings.xml').matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)){strings.push(getTexts(m[1]));if(strings.length>maxRows*maxColumns)throw fail('Excel 字符串数量过多。');}
 const zeroStyles=new Map();
 if(files.has('xl/styles.xml')){
  const styles=read('xl/styles.xml'),formats=new Map([...styles.matchAll(/<(?:\w+:)?numFmt\b([^>]*)\/?\s*>/g)].map(m=>attr(m[1])).map(a=>[a.numFmtId,a.formatCode]));
  const xfs=/<(?:\w+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:\w+:)?cellXfs>/.exec(styles)?.[1]||'';
  [...xfs.matchAll(/<(?:\w+:)?xf\b([^>]*)>/g)].forEach((m,index)=>{const code=formats.get(attr(m[1]).numFmtId);if(/^0{2,128}$/.test(code||''))zeroStyles.set(String(index),code.length);});
 }
 const records=[],rows=read(path),seenRows=new Set();let implicit=0;
 for(const row of rows.matchAll(/<(?:\w+:)?row\b([^>]*?)>([\s\S]*?)<\/(?:\w+:)?row>/g)){
  const n=Number(attr(row[1]).r||++implicit);implicit=n;if(!Number.isSafeInteger(n)||n<1||n>1048576||seenRows.has(n))throw fail('Excel 行编号无效或重复。');seenRows.add(n);
  const cells=[];let next=0;
  for(const cell of row[2].matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)){
   const a=attr(cell[1]),content=cell[2]||'',ref=/^([A-Z]+)(\d+)$/.exec(a.r||'');let column=next;
   if(a.r&&!ref)throw fail('Excel 单元格位置无效。');if(ref){if(Number(ref[2])!==n)throw fail('Excel 单元格行号不一致。');column=[...ref[1]].reduce((v,c)=>v*26+c.charCodeAt(0)-64,0)-1;}
   if(column>=maxColumns||cells[column])throw fail('Excel 列数超过限制或单元格重复。');next=column+1;
   const raw=/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(content)?.[1]??'';let value=xmlText(raw),issue=null;
   if(a.t==='s'){if(!/^\d+$/.test(raw)||!Object.hasOwn(strings,Number(raw)))throw fail('Excel 共享文本索引无效。');value=strings[Number(raw)];}
   else if(a.t==='inlineStr')value=getTexts(content);
   if(/<(?:\w+:)?f\b/.test(content))issue='公式不能直接导入，请复制并粘贴为值。';
   if(a.t==='e'||a.t==='b')issue='单元格错误或布尔值不能导入。';
   if(value.length>32767)throw fail('Excel 单元格内容过长。');
   cells[column]={value,type:a.t||'n',zeroWidth:zeroStyles.get(a.s),issue};
  }
  if(cells.some(cell=>text(cell?.value)!==''||cell?.issue))records.push({row:n,cells});
  if(records.length>maxRows+1)throw fail('Excel 工作表行数超过上限，请缩短日期范围或分批上传。');
 }
 return {records,sheetName:sheet.name||'首个工作表',date1904:/\bdate1904\s*=\s*["'](?:1|true)["']/.test(workbook)};
}
function csvRecords(source){
 const records=[];let cells=[],value='',quoted=false,line=1,start=1;
 const cell=()=>{cells.push({value,type:'text'});value='';if(cells.length>MAX_COLUMNS)throw fail('CSV 列数超过 64 列。');};
 const row=()=>{cell();if(cells.some(c=>text(c.value)!==''))records.push({row:start,cells});cells=[];if(records.length>MAX_ROWS+1)throw fail('一次最多导入 10,000 行成本。');};
 source=source.replace(/^\uFEFF/,'');
 for(let i=0;i<source.length;i++){
  const c=source[i];if(c==='"'){if(quoted&&source[i+1]==='"'){value+='"';i++;}else if(quoted||value==='')quoted=!quoted;else throw fail('CSV 引号格式不正确。');}
  else if(c===','&&!quoted)cell();
  else if(c==='\n'||c==='\r'){if(c==='\r'&&source[i+1]==='\n')i++;if(quoted)value+='\n';else row();line++;if(!quoted)start=line;}
  else value+=c;
  if(value.length>32767)throw fail('CSV 单元格内容过长。');
 }
 if(quoted)throw fail('CSV 存在未闭合的引号。');row();return {records,sheetName:null,date1904:false};
}
export function readCostUpload(input){
 let filename=text(input.filename)||'SKU成本.csv',parsed;
 if(typeof input.csv==='string'){if(Buffer.byteLength(input.csv)>MAX_FILE)throw fail('表格超过 3 MB，请分批上传。',413);parsed=csvRecords(input.csv);filename=filename.toLowerCase().endsWith('.csv')?filename:'SKU成本.csv';}
 else{
  if(!/\.(xlsx|csv)$/i.test(filename))throw fail('只支持 .xlsx 或 .csv；旧版 .xls 请先另存为 .xlsx。');
  if(typeof input.data!=='string'||!input.data||input.data.length>4*1024*1024||input.data.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(input.data))throw fail('上传文件编码无效或超过 3 MB。');
  const buffer=Buffer.from(input.data,'base64');if(buffer.toString('base64')!==input.data)throw fail('上传文件编码无效。');if(buffer.length>MAX_FILE)throw fail('表格超过 3 MB。',413);
  if(/\.xlsx$/i.test(filename))parsed=xlsxRecords(buffer);
  else{let source;try{source=new TextDecoder(buffer[0]===255&&buffer[1]===254?'utf-16le':'utf-8',{fatal:true}).decode(buffer);}catch{throw fail('CSV 编码不支持，请另存为 CSV UTF-8 后上传。');}parsed=csvRecords(source);}
 }
 return {filename:filename.slice(0,200),...parsed};
}
function key(cost){return JSON.stringify([cost.sku,cost.effectiveFrom]);}
function same(a,b){return a.currency===b.currency&&Number(a.unitCost)===Number(b.unitCost);}
export function previewCostUpload(input,{existing=[],validateCost}={}){
 const {filename,records,sheetName,date1904}=readCostUpload(input);if(records.length<2)throw fail('表格至少需要表头和一行成本记录。');
 const header=records[0].cells.map(c=>text(c?.value).toLowerCase()),indices={};
 for(const [name,names]of Object.entries(aliases)){const matches=header.flatMap((h,index)=>names.includes(h)?[index]:[]);if(matches.length!==1)throw fail('表头必须各有一列：sku、unitCost（单位成本）、currency（币种）、effectiveFrom（生效日期）。');indices[name]=matches[0];}
 const existingByKey=new Map(existing.map(c=>[key(c),c])),seen=new Map(),rows=[];
 for(const record of records.slice(1)){
  const row={row:record.row,sku:'',unitCost:'',currency:'',effectiveFrom:'',status:'valid',message:''};
  try{
   for(const [name,index]of Object.entries(indices)){const cell=record.cells[index];if(cell?.issue)throw fail(cell.issue);row[name]=text(cell?.value);}
   const skuCell=record.cells[indices.sku];
   if(skuCell?.type==='n'&&row.sku){if(!/^\d{1,15}$/.test(row.sku))throw fail('数字格式 SKU 可能已丢失精度，请将 SKU 列设为文本后重新填写。');if(skuCell.zeroWidth)row.sku=row.sku.padStart(skuCell.zeroWidth,'0');}
   if(!row.unitCost)throw fail('单位成本未填写；缺失成本不会自动按 0 保存。');
   if(!/^\d+(?:\.\d+)?$/.test(row.unitCost))throw fail('单位成本必须填写非负数字。');
   row.currency=row.currency.toUpperCase();
   const dateCell=record.cells[indices.effectiveFrom];
   if(dateCell?.type==='n'&&/^\d+(?:\.0+)?$/.test(row.effectiveFrom)){
    const serial=Number(row.effectiveFrom);if(!Number.isSafeInteger(serial)||serial<0||serial>2958465||!date1904&&serial===60)throw fail('Excel 日期无效。');
    const epoch=date1904?Date.UTC(1904,0,1):Date.UTC(1899,11,31);row.effectiveFrom=new Date(epoch+(serial-(!date1904&&serial>60?1:0))*86400000).toISOString().slice(0,10);
   }else row.effectiveFrom=row.effectiveFrom.replace(/^(\d{4})\/(\d{2})\/(\d{2})$/,'$1-$2-$3');
   if(!validDate(row.effectiveFrom))throw fail('请填写有效的生效日期 YYYY-MM-DD。');
   const cost=validateCost({sku:row.sku,unitCost:row.unitCost,currency:row.currency,effectiveFrom:row.effectiveFrom});Object.assign(row,cost);
   const id=key(cost),previous=seen.get(id);if(previous){row.status=previous.status='duplicate';row.message=previous.message='文件中同一 SKU 和生效日期重复，请合并后重传。';}else seen.set(id,row);
   if(row.status==='valid'&&existingByKey.has(id)){row.status='existing';if(same(existingByKey.get(id),cost))row.message='相同成本已存在，将跳过。';else{row.status='error';row.message='该 SKU 和生效日期已有不同成本；请在成本库编辑，或填写新的生效日期。';}}
  }catch(e){row.status='error';row.message=e.message;}
  rows.push(row);
 }
 const valid=rows.filter(row=>row.status==='valid'),duplicateCount=rows.filter(row=>row.status==='duplicate').length,errorCount=rows.filter(row=>row.status==='error').length,existingCount=rows.filter(row=>row.status==='existing').length;
 return {filename,sheetName,totalRows:rows.length,validCount:valid.length,errorCount,duplicateCount,existingCount,canImport:!errorCount&&!duplicateCount&&valid.length>0,rows,costs:valid.map(({sku,unitCost,currency,effectiveFrom})=>({sku,unitCost,currency,effectiveFrom}))};
}
export function costTemplateWorkbook(){
 return writeXlsx([{name:'SKU成本',columns:[{title:'sku',type:'text',width:30},{title:'unitCost',type:'number',width:20},{title:'currency',type:'text',width:16},{title:'effectiveFrom',type:'date',width:20}],rows:[['001234567',null,'CNY',new Date().toISOString().slice(0,10)]]}]);
}
