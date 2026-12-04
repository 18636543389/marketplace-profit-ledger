import {createDatabaseAdmin} from '/admin/database.js';
const $=(selector,root=document)=>root.querySelector(selector);
const $$=(selector,root=document)=>[...root.querySelectorAll(selector)];
const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const num=value=>Number.isFinite(value)?value.toLocaleString('zh-CN'):'—';
const timeFormat=value=>value&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleString('zh-CN',{hour12:false}):'—';
const dateFormat=value=>value&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleDateString('zh-CN'):'—';
const platformName=value=>({ozon:'Ozon',wb:'Wildberries',yandex:'Yandex Market'})[value]||value;
const icon=()=>'';
const authState={user:null};
let adminData=null,adminAudit=[],adminError='',generation=0,toastTimer,adminSection='system';
const databaseAdmin=createDatabaseAdmin({api,toast});
function toast(message,error=false){const target=$('#admin-toast');clearTimeout(toastTimer);target.textContent=message;target.className='toast'+(error?' error':'');target.hidden=false;toastTimer=setTimeout(()=>target.hidden=true,5000);}
function loginView(message=''){
  closeCredentialEditor();
  generation++;authState.user=null;adminData=null;adminAudit=[];adminError='';databaseAdmin.reset();adminSection='system';
  $('#admin-dashboard').replaceChildren();$('#admin-shell').hidden=true;$('#admin-login').hidden=false;$('#admin-login-error').textContent=message;
  $('#admin-user').textContent='';$('#admin-login-form').reset();
}
async function api(path,method='GET',body){
  const response=await fetch(path,{method,credentials:'same-origin',cache:'no-store',headers:{'X-Ozon-Local':'1',...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const result=await response.json().catch(()=>({}));
  if(!response.ok){if([401,403].includes(response.status)&&path!=='/api/admin/auth/login')loginView('管理登录已失效或权限已变更，请重新登录。');throw new Error(result.error||`请求失败（HTTP ${response.status}）`);}
  return result;
}
function renderDashboard(){if(!authState.user)return;for(const button of $$('[data-admin-section]')){button.classList.toggle('primary',button.dataset.adminSection===adminSection);button.setAttribute('aria-pressed',String(button.dataset.adminSection===adminSection));}if(adminSection==='database'){void databaseAdmin.mount($('#admin-dashboard'));return;}$('#admin-dashboard').innerHTML=adminView();bindAdminEvents();}
async function loadAdmin(){
  const current=++generation;adminError='';
  try{const [result,audit]=await Promise.all([api('/api/admin'),api('/api/admin/audit')]);if(current!==generation||!authState.user)return;adminData=result;adminAudit=Array.isArray(audit.entries)?audit.entries:[];}
  catch(error){if(current!==generation||!authState.user)return;adminData=null;adminAudit=[];adminError=error.message;}
  renderDashboard();
}
async function enterAdmin(user){authState.user=user;$('#admin-login').hidden=true;$('#admin-shell').hidden=false;$('#admin-user').textContent=user.displayName||user.username;renderDashboard();await loadAdmin();}
async function busy(button,action){button.disabled=true;try{await action();}catch(error){toast(error.message,true);}finally{button.disabled=false;}}
function adminSyncCell(sync = {}, ownerDisabled = false) {
  const retry = sync.retryAt || sync.nextRunAt;
  const label = ownerDisabled ? '账号已停用' : sync.running ? '同步中' : sync.enabled === false ? '已暂停' : sync.status === 'unconfigured' ? '待配置连接' : sync.status === 'demo' ? '演示模式' : sync.status === 'backoff' ? '等待重试' : sync.hasError ? '同步未完成' : '自动同步已启用';
  const hint = sync.lastSuccessAt ? `最近成功 ${timeFormat(sync.lastSuccessAt)}` : '尚无成功同步记录';
  return `<span class="tag ${sync.running || sync.status === 'backoff' || sync.hasError ? 'pending' : sync.enabled === false || ownerDisabled ? 'neutral' : ''}">${label}</span><span class="cell-secondary">${esc(hint)}</span>${sync.enabled && !ownerDisabled && retry ? `<span class="cell-secondary">${sync.status === 'backoff' ? '重试' : '下次'} ${esc(timeFormat(retry))}</span>` : ''}`;
}
function adminAuditDescription(entry) {
  const detail = entry.detail || {};
  if(entry.action==='wb_tariff_token')return detail.stored?'保存 WB 中国费率令牌':'清除 WB 中国费率令牌';
  if (detail.usernameChanged || detail.passwordChanged || detail.passwordReset) {
    return [detail.usernameChanged && '修改登录账号', (detail.passwordChanged || detail.passwordReset) && '重设密码'].filter(Boolean).join('、');
  }
  if (typeof detail.disabled === 'boolean') return detail.disabled ? '停用账号' : '启用账号';
  const values = [];
  if (typeof detail.ordersEnabled === 'boolean') values.push(`订单自动同步${detail.ordersEnabled ? '开启' : '暂停'}`);
  if (typeof detail.financeEnabled === 'boolean') values.push(`财务自动同步${detail.financeEnabled ? '开启' : '暂停'}`);
  return values.join(' · ') || entry.action || '管理操作';
}
function wbTariffSettings(status){
  if(!status)return '';
  const source={admin:'已保存',environment:'使用服务器配置',none:'未配置'}[status.source]||'未配置';
  const editor=status.canEdit?`<form data-wb-tariff><label>WB 中国 API Token <input name="tariffToken" type="password" autocomplete="off" maxlength="8192" required></label> <button class="btn small" type="submit">保存令牌</button> ${status.source==='admin'?'<button class="btn small" type="button" data-clear-wb-tariff>清除已存令牌</button>':''}</form>`:'<p>请从服务器本机或已配置的 HTTPS 管理网址修改。</p>';
  return `<section class="panel admin-panel" id="wb-cn-tariff"><div class="panel-head"><div class="panel-title"><h2>WB 中国跨境定价费率</h2><p>${source} · 类目佣金接口</p></div>${editor}</div></section>`;
}
function adminView() {
  if (authState.user?.isAdmin !== true) return `<section class="empty-state admin-denied"><div class="empty-visual">${icon('shield')}</div><h2>没有管理后台权限</h2><p>软件管理员权限单独授权。父账号身份不自动拥有软件管理权限。</p><a class="btn primary" href="/#overview">返回我的账本</a></section>`;
  const toolbar = `<section class="admin-toolbar"><div><span class="tag">软件管理员</span><p>账号状态、平台连接和同步运行情况集中管理。</p></div><div><a class="btn small" href="/#overview">返回账本</a><button class="btn primary small" data-admin-refresh>${icon('refresh')}刷新后台</button></div></section>`+wbTariffSettings(adminData?.wbTariff);
  if (adminError) return `${toolbar}<div class="notice error">${icon('alert')}<span>${esc(adminError)}</span></div>`;
  if (!adminData) return `${toolbar}<div class="loading-card">正在读取软件管理后台…</div>`;
  const counters = adminData.counters || {}, users = adminData.users || [], shops = adminData.shops || [];
  const schedulerNotice = adminData.automaticSync === false ? '<div class="notice warning"><span>全局自动同步未启动。各店铺的自动同步开关仍会保存，但当前服务已暂停自动调度。</span></div>' : '';
  const metrics = [ ['账号总数', counters.users, `${num(counters.parents)} 父账号 · ${num(counters.children)} 子账号`], ['店铺总数', counters.shops, `${num(counters.connectedShops)} 家已保存连接`], ['订单记录', counters.orderCount, '全部店铺已保存订单'], ['财务流水', counters.entryCount, `${num(counters.runningSyncs)} 个同步任务运行中`] ];
  const userRows = users.map(user => {
    const parent = users.find(item => item.id === user.parentId);
    const protectedUser = user.id === authState.user.id || user.isAdmin;
    return `<tr><td><strong>${esc(user.username)}</strong>${user.displayName && user.username !== user.displayName ? `<span class="cell-secondary">${esc(user.displayName)}</span>` : ''}</td><td>${user.isAdmin ? '<span class="tag">软件管理员</span>' : ''}<span class="cell-secondary">${user.role === 'parent' ? '父账号' : '子账号'}</span></td><td>${parent ? esc(parent.displayName || parent.username) : '—'}</td><td class="num">${num(user.shopCount)}</td><td><span class="tag ${user.disabled ? 'pending' : ''}">${user.disabled ? '已停用' : '正常'}</span></td><td>${esc(dateFormat(user.createdAt))}</td><td class="num"><div class="credential-actions"><button type="button" class="btn small" data-edit-credentials="${esc(user.id)}">修改账号或密码</button><button class="btn small ${user.disabled ? '' : 'danger'}" data-admin-user="${esc(user.id)}" ${protectedUser ? 'disabled title="不能停用当前账号或软件管理员"' : ''}>${user.disabled ? '启用' : '停用'}</button></div></td></tr>`;
  }).join('');
  const shopRows = shops.map(shop => `<tr><td><span class="platform-chip ${esc(shop.platform)}">${esc(platformName(shop.platform))}</span><strong class="portfolio-shop-name">${esc(shop.name)}</strong><span class="cell-secondary">${shop.connected ? '连接已保存' : '尚未配置连接'}</span></td><td>${esc(shop.ownerName || '—')}${shop.ownerDisabled ? '<span class="cell-secondary negative">所属账号已停用</span>' : ''}</td><td class="num">${num(shop.orderCount)}<span class="cell-secondary">订单</span></td><td class="num">${num(shop.entryCount)}<span class="cell-secondary">财务流水</span></td><td>${adminSyncCell(shop.orders, shop.ownerDisabled)}</td><td>${adminSyncCell(shop.finance, shop.ownerDisabled)}</td><td><form class="admin-sync-form" data-admin-shop="${esc(shop.id)}"><label><input type="checkbox" name="ordersEnabled" ${shop.orders?.enabled ? 'checked' : ''} ${shop.ownerDisabled ? 'disabled' : ''}>订单自动同步</label><label><input type="checkbox" name="financeEnabled" ${shop.finance?.enabled ? 'checked' : ''} ${shop.ownerDisabled ? 'disabled' : ''}>财务自动同步</label><button class="btn small" type="submit" ${shop.ownerDisabled ? 'disabled' : ''}>保存设置</button></form></td></tr>`).join('');
  const auditRows = adminAudit.map(entry => {
    const target = entry.targetType === 'user' ? users.find(user => user.id === entry.targetId) : shops.find(shop => shop.id === entry.targetId);
    return `<tr><td>${esc(timeFormat(entry.createdAt))}</td><td>${esc(entry.actorName || '—')}</td><td>${esc(adminAuditDescription(entry))}</td><td>${esc(target?.displayName || target?.username || target?.name || entry.targetId || '—')}</td></tr>`;
  }).join('');
  return `${toolbar}${schedulerNotice}<section class="metrics admin-metrics">${metrics.map(([label, value, note]) => `<article class="metric-card"><div class="metric-label">${label}</div><div class="metric-value">${num(value)}</div><div class="metric-detail">${note}</div></article>`).join('')}</section><section class="panel table-panel admin-panel"><div class="panel-head"><div class="panel-title"><h2>用户与父子账号</h2><p>${num(counters.disabledUsers)} 个已停用 · ${num(counters.admins)} 个软件管理员</p></div></div><div class="table-scroll"><table><thead><tr><th>用户</th><th>角色</th><th>父账号</th><th class="num">店铺数</th><th>状态</th><th>注册时间</th><th class="num">管理</th></tr></thead><tbody>${userRows || '<tr><td colspan="7" class="empty-inline">暂无用户</td></tr>'}</tbody></table></div></section><section class="panel table-panel admin-panel"><div class="panel-head"><div class="panel-title"><h2>全部店铺与同步</h2><p>分别暂停或恢复订单、财务自动同步。已运行的任务按服务器规则完成。</p></div></div><div class="table-scroll"><table><thead><tr><th>平台 / 店铺</th><th>所属账号</th><th class="num">订单记录</th><th class="num">财务流水</th><th>订单同步</th><th>财务同步</th><th>自动同步设置</th></tr></thead><tbody>${shopRows || '<tr><td colspan="7" class="empty-inline">暂无店铺</td></tr>'}</tbody></table></div></section><section class="panel table-panel admin-panel"><div class="panel-head"><div class="panel-title"><h2>最近管理记录</h2><p>记录管理员对账号和同步设置的修改</p></div></div><div class="table-scroll"><table><thead><tr><th>时间</th><th>操作人</th><th>操作</th><th>对象</th></tr></thead><tbody>${auditRows || '<tr><td colspan="4" class="empty-inline">暂无管理操作记录</td></tr>'}</tbody></table></div></section><p class="muted admin-version">版本 ${esc(adminData.version || '—')} · 服务启动 ${esc(timeFormat(adminData.startedAt))}</p>`;
}
function bindAdminEvents() {
  const tariffForm=$('[data-wb-tariff]');
  tariffForm?.addEventListener('submit',event=>{
    event.preventDefault();
    const token=tariffForm.elements.tariffToken.value.trim();
    if(!token)return;
    tariffForm.elements.tariffToken.value='';
    void busy($('button[type=submit]',tariffForm),async()=>{
      await api('/api/admin/wb-cn-tariff','POST',{token});
      await loadAdmin();toast('已保存 WB 中国费率令牌。');
    });
  });
  $('[data-clear-wb-tariff]')?.addEventListener('click',event=>{
    if(window.confirm('清除管理后台保存的 WB 中国费率令牌？'))void busy(event.currentTarget,async()=>{
      await api('/api/admin/wb-cn-tariff','POST',{clear:true});
      await loadAdmin();toast('已清除后台保存的令牌。');
    });
  });
  for (const button of $$('[data-edit-credentials]')) button.addEventListener('click', () => {
    const target = adminData?.users.find(user => user.id === button.dataset.editCredentials);
    if (target && authState.user?.isAdmin) openCredentialEditor(target);
  });
  $('[data-admin-refresh]')?.addEventListener('click', event => busy(event.currentTarget, loadAdmin));
  for (const button of $$('[data-admin-user]')) button.addEventListener('click', async () => {
    const user = adminData?.users?.find(item => item.id === button.dataset.adminUser);
    if (!user || user.id === authState.user?.id || user.isAdmin || authState.user?.isAdmin !== true) return;
    const disabled = !user.disabled;
    const message = disabled ? `确认停用“${user.displayName || user.username}”？该账号将不能登录，现有登录会失效，所属店铺自动同步暂停。已保存账本数据保留。` : `确认启用“${user.displayName || user.username}”？该账号将恢复登录，店铺按已保存的自动同步设置运行。`;
    if (!window.confirm(message)) return;
    await busy(button, async () => { await api(`/api/admin/users/${encodeURIComponent(user.id)}/status`, 'POST', { disabled }); await loadAdmin(); toast(disabled ? '账号已停用。' : '账号已启用。'); });
  });
  for (const form of $$('[data-admin-shop]')) form.addEventListener('submit', async event => {
    event.preventDefault();
    const shop = adminData?.shops?.find(item => item.id === form.dataset.adminShop);
    if (!shop || shop.ownerDisabled || authState.user?.isAdmin !== true) return;
    const ordersEnabled = form.elements.ordersEnabled.checked, financeEnabled = form.elements.financeEnabled.checked;
    if (ordersEnabled === shop.orders?.enabled && financeEnabled === shop.finance?.enabled) { toast('同步设置没有变化。'); return; }
    if (!window.confirm(`确认修改“${shop.name}”的自动同步？订单：${ordersEnabled ? '开启' : '暂停'}；财务：${financeEnabled ? '开启' : '暂停'}。已保存数据保留。`)) return;
    await busy($('button[type=submit]', form), async () => { await api(`/api/admin/shops/${encodeURIComponent(shop.id)}/sync-settings`, 'POST', { ordersEnabled, financeEnabled }); await loadAdmin(); toast('店铺自动同步设置已保存。'); });
  });
}

const credentialDialog = $('#credential-editor');
const credentialForm = $('#credential-form');
let credentialTarget = null;

function setPasswordVisibility(visible) {
  credentialForm.elements.newPassword.type = visible ? 'text' : 'password';
  const button = $('#credential-show-password');
  button.textContent = visible ? '隐藏新密码' : '显示新密码';
  button.setAttribute('aria-pressed', String(visible));
}

function configurePasswordReset(enabled) {
  const field = credentialForm.elements.newPassword;
  field.disabled = !enabled;
  field.required = enabled;
  field.value = '';
  setPasswordVisibility(false);
  $('#credential-new-fields').hidden = !enabled;
  if (enabled) field.focus();
}

function closeCredentialEditor() {
  if (!credentialTarget) return;
  credentialTarget = null;
  credentialForm.reset();
  configurePasswordReset(false);
  $('#credential-error').textContent = '';
  if (credentialDialog.open) credentialDialog.close();
}

function openCredentialEditor(target) {
  closeCredentialEditor();
  credentialTarget = target;
  credentialForm.reset();
  credentialForm.querySelector('fieldset').disabled = false;
  configurePasswordReset(false);
  credentialForm.elements.username.value = target.username;
  $('#credential-target').textContent = '当前登录账号 ' + target.username;
  credentialDialog.showModal();
}

$('#credential-cancel').addEventListener('click', closeCredentialEditor);
credentialDialog.addEventListener('cancel', event => {
  event.preventDefault();
  if (!credentialForm.querySelector('fieldset').disabled) closeCredentialEditor();
});
$('#credential-form [name=resetPassword]').addEventListener('change', event => {
  configurePasswordReset(event.currentTarget.checked);
});
$('#credential-show-password').addEventListener('click', () => {
  setPasswordVisibility(credentialForm.elements.newPassword.type === 'password');
});
credentialForm.addEventListener('submit', async event => {
  event.preventDefault();
  const target = credentialTarget, fields = credentialForm.elements;
  const controls = credentialForm.querySelector('fieldset');
  if (!target || controls.disabled || !authState.user?.isAdmin) return;
  const username = fields.username.value.trim().normalize('NFKC').toLowerCase();
  const changes = {userId:target.id, adminPassword:fields.adminPassword.value};
  if (username !== target.username) changes.username = username;
  if (fields.resetPassword.checked) changes.newPassword = fields.newPassword.value;
  const errorField = $('#credential-error');
  if (!Object.hasOwn(changes, 'username') && !Object.hasOwn(changes, 'newPassword')) {
    errorField.textContent = '请修改登录账号或勾选重设密码。';
    return;
  }
  errorField.textContent = '';
  setPasswordVisibility(false);
  controls.disabled = true;
  try {
    await api('/api/admin/users/credentials', 'POST', changes);
    if (credentialTarget !== target) return;
    closeCredentialEditor();
    if (target.id === authState.user?.id) {
      loginView('账号已更新，请重新登录。');
      $('#admin-login-form').elements.username.value = username;
      return;
    }
    toast('已更新账号 ' + username + '。');
    await loadAdmin();
  } catch (error) {
    if (credentialTarget === target) {
      fields.adminPassword.value = '';
      errorField.textContent = error.message;
    }
  } finally {
    controls.disabled = false;
  }
});

$('#admin-login-form').addEventListener('submit',async event=>{
  event.preventDefault();generation++;const form=event.currentTarget,button=$('button[type=submit]',form);button.disabled=true;$('#admin-login-error').textContent='';
  try{const result=await api('/api/admin/auth/login','POST',{username:form.elements.username.value,password:form.elements.password.value});form.reset();await enterAdmin(result.user);}
  catch(error){$('#admin-login-error').textContent=error.message;}
  finally{button.disabled=false;}
});
$('#admin-logout').addEventListener('click',event=>busy(event.currentTarget,async()=>{await api('/api/admin/auth/logout','POST',{});loginView('已退出管理后台。');}));
for(const button of $$('[data-admin-section]'))button.addEventListener('click',()=>{if(!authState.user)return;adminSection=button.dataset.adminSection;if(adminSection!=='database')databaseAdmin.reset();renderDashboard();});
async function init(){const current=++generation;try{const result=await api('/api/admin/auth/state');if(current!==generation)return;if(result.user)await enterAdmin(result.user);else loginView();}catch(error){if(current===generation)loginView(error.message);}}
init();
