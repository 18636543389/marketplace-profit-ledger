const DAY=86400000;
const validDay=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString().slice(0,10)===value;
const span=(from,to)=>(Date.parse(to)-Date.parse(from))/DAY+1;
const validRange=(task,maxDays)=>validDay(task?.from)&&validDay(task.to)&&span(task.from,task.to)>=1&&span(task.from,task.to)<=maxDays;

export function wbFinanceWeek(day) {
  const daysSinceMonday=(new Date(day+'T00:00:00Z').getUTCDay()+6)%7;
  const monday=new Date(Date.parse(day)-daysSinceMonday*DAY).toISOString().slice(0,10);
  return {monday,windowDays:8+daysSinceMonday};
}

export function wbTaskWindow(task,from,to){
  if(!validRange({from,to},31))return false;
  if(task.recent?.from===from&&task.recent.to===to)return true;
  const offset=Date.parse(from)-Date.parse(task.from);
  return offset>=0&&offset%(31*DAY)===0&&from<=task.to&&Date.parse(to)===Math.min(Date.parse(task.to),Date.parse(from)+30*DAY);
}

export function wbFinanceTaskFresh(task,tokenHash,now){
  const progress=task?.progressAt??task?.startedAt;
  return task?.version===1&&task.tokenHash===tokenHash&&validRange(task,365)&&Number.isFinite(task.startedAt)&&
    Number.isFinite(progress)&&task.startedAt<=progress&&progress<=now&&now-progress<14*DAY;
}

export function startWbFinanceTask(store,{tokenHash,from,to,source,purpose,now}){
  const saved=store.get('wbFinanceTask');
  const continuing=wbFinanceTaskFresh(saved,tokenHash,now)&&(source==='automatic'||saved.from===from&&saved.to===to);
  if(!continuing){
    store.set('wbFinanceCheckpoints',{version:1,tokenHash,windows:[]});
    store.set('wbFinanceTask',{version:1,tokenHash,from,to,startedAt:now,source});
    return {from,to,taskSource:source};
  }
  if(source==='automatic'){
    let recent=saved.recent;
    if(!recent&&purpose==='recent'&&span(saved.from,saved.to)>31&&span(from,to)<=31){
      const moscowDay=new Date(now+3*3600000).toISOString().slice(0,10);
      const {monday}=wbFinanceWeek(moscowDay);
      if(saved.recentWeek!==monday){
        recent={from,to,week:monday};
        store.set('wbFinanceTask',{...saved,recent});
      }
    }
    if(recent&&validRange(recent,31)&&validDay(recent.week))return {...recent,taskSource:'automatic'};
  }
  return {from:saved.from,to:saved.to,taskSource:saved.source??null};
}

export function finishWbFinanceTask(store,work,{receivedRows}){
  if(!work.week){
    store.set('wbFinanceTask',null);
    store.set('wbFinanceCheckpoints',null);
    return;
  }
  const task=store.get('wbFinanceTask');
  const state=store.get('wbFinanceCheckpoints');
  // A later reconciliation supersedes older, overlapping cached snapshots.
  // Keep cursors and empty/successful windows outside the refreshed dates.
  if(state?.tokenHash===task.tokenHash)store.set('wbFinanceCheckpoints',{...state,windows:state.windows.filter(w=>
    !(w.from===work.from&&w.to===work.to)&&!(receivedRows&&w.from<=work.to&&w.to>=work.from))});
  const {recent,...rest}=task;
  store.set('wbFinanceTask',{...rest,recentWeek:recent.week});
}
