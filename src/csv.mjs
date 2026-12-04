export function parseCSV(source) {
  const text=String(source).replace(/^\uFEFF/,'');
  const rows=[]; let row=[],field='',quoted=false;
  for(let i=0;i<text.length;i++) {
    const char=text[i];
    if(char==='"') {
      if(quoted && text[i+1]==='"'){field+='"';i++;}
      else if(quoted || field==='') quoted=!quoted;
      else throw new Error('CSV 引号格式不正确。');
    } else if(char===',' && !quoted){row.push(field);field='';}
    else if((char==='\n'||char==='\r')&&!quoted){if(char==='\r'&&text[i+1]==='\n')i++;row.push(field);if(row.some(x=>x!==''))rows.push(row);row=[];field='';}
    else field+=char;
  }
  if(quoted)throw new Error('CSV 存在未闭合的引号。');
  row.push(field);if(row.some(x=>x!==''))rows.push(row);
  return rows;
}
export function toCSV(rows) {
  return '\uFEFF'+rows.map(row=>row.map(value=>{
    let text=value===null||value===undefined?'':String(value);
    // Avoid spreadsheet formula execution when opening exported user/API strings.
    if(typeof value==='string' && /^[\s]*[=+\-@]/.test(text))text="'"+text;
    return '"'+text.replaceAll('"','""')+'"';
  }).join(',')).join('\r\n');
}
