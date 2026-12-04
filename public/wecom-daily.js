import { sealMailSecret } from './mail-secret-client.js';

const endpoint = '/api/account/wecom-daily';
const deliveryLabels = { failed: '发送失败', unknown: '发送结果待确认', sending: '正在发送', preparing: '正在生成' };

function deliveryText(delivery) {
  if (!delivery) return '暂无发送记录';
  const stamp = delivery.sentAt || delivery.attemptedAt;
  const date = new Date(stamp);
  const when = stamp && Number.isFinite(+date) ? date.toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) : '';
  const status = delivery.status === 'sent' ? (delivery.channel === 'email' ? '邮件服务器已接收' : '企业微信已接收') : deliveryLabels[delivery.status] || '待确认';
  return [delivery.kind === 'test' ? '测试' : '日报', delivery.businessDate, status, when && when + '（北京时间）', delivery.error].filter(Boolean).join(' · ');
}

export async function mountWecomDaily(panel, api, current) {
  const insecure = location.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  panel.innerHTML = `<h2>营业日报</h2>
    <p>汇总父账号及子账号店铺上一个完整莫斯科营业日的销售额、未取消订单数和预计利润。</p>
    <form data-report-form autocomplete="off"><fieldset disabled>
      <div class="wecom-schedule">
        <label class="wecom-toggle"><input type="checkbox" name="enabled">每天发送日报</label>
        <label>发送时间（北京时间）<input type="time" name="time" required value="09:00"></label>
        <label>接收方式<select name="channel"><option value="email">只发到自己的邮箱</option><option value="wecom">企业微信私信</option></select></label>
      </div>
      <div data-email-settings>
        <div class="form-grid"><label>日报收件邮箱<input type="email" name="recipientEmail" maxlength="254" autocomplete="off" spellcheck="false" placeholder="填写自己的邮箱地址"></label></div>
        <p class="muted" data-mail-state aria-live="polite"></p>
        <details class="wecom-help" open><summary>个人发件邮箱设置</summary>
          <div class="form-grid">
            <label>发件邮箱<input type="email" name="mailbox" maxlength="254" spellcheck="false" autocomplete="off" placeholder="个人 SMTP 发件地址"></label>
            <label>发件邮箱 SMTP 授权码<input type="text" name="mailSecret" maxlength="256" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="填写新的授权码"></label>
          </div>
          <p>个人发件支持 QQ 邮箱、网易 163 / 126 邮箱，以及由腾讯企业邮托管的企业微信工作邮箱。授权码可在发件邮箱的 SMTP 设置中生成。</p>
          ${insecure ? '<p>当前网页使用 HTTP，授权码单独加密提交。</p>' : ''}
        </details>
      </div>
      <div data-wecom-settings hidden>
      <div class="form-grid">
        <label>企业 ID（CorpID）<input name="corpId" maxlength="128" spellcheck="false" autocomplete="off"></label>
        <label>应用 ID（AgentId）<input name="agentId" inputmode="numeric" maxlength="20" spellcheck="false" autocomplete="off"></label>
        <label>接收成员 UserID<input name="recipientUserId" maxlength="64" spellcheck="false" autocomplete="off" placeholder="企业通讯录中的成员账号"></label>
        <label>应用 Secret<input type="password" name="secret" maxlength="256" autocomplete="new-password" spellcheck="false" placeholder="企业微信自建应用的 Secret"></label>
      </div>
      <details class="wecom-help"><summary>在哪里找到这些信息？</summary><p>在企业微信管理后台「我的企业」查看企业 ID，在「应用管理 → 自建应用」查看 AgentId 和 Secret。在「通讯录」找到父账号拥有者，复制成员账号，并将该成员加入应用可见范围。</p></details>
      ${insecure ? '<p class="warning-text">当前通过公网 HTTP 访问。填写应用 Secret 前，请通过 HTTPS 或本机安全连接重新打开账本。</p>' : ''}
      </div>
      <div class="form-actions"><button class="btn primary" type="submit">保存日报设置</button>
        <button class="btn" type="button" data-preview>预览日报</button>
        <button class="btn" type="button" data-test>发送测试日报</button></div>
    </fieldset></form>
    <p data-last></p><p data-notice role="status" aria-live="polite"></p>
    <button type="button" class="btn small" data-retry hidden>重新读取</button>
    <pre class="wecom-preview" data-report-preview hidden></pre>`;
  const find = selector => panel.querySelector(selector);
  const form = find('form'), fields = form.elements, fieldset = find('fieldset');
  const test = find('[data-test]'), preview = find('[data-report-preview]'), retry = find('[data-retry]');
  const notice = find('[data-notice]'), last = find('[data-last]');
  let saved, pending = false;
  function message(text, error = false) {
    notice.textContent = text;
    notice.className = error ? 'inline-error' : 'muted';
  }
  function values() {
    const channel = fields.channel.value;
    const base = {enabled: fields.enabled.checked, time: fields.time.value, channel};
    if (channel === 'email') return {...base, recipientEmail: fields.recipientEmail.value.trim(), mailbox: fields.mailbox.value.trim()};
    return {...base, corpId: fields.corpId.value.trim(), agentId: fields.agentId.value.trim(), recipientUserId: fields.recipientUserId.value.trim()};
  }
  function updateButtons() {
    const draft = values();
    const email = draft.channel === 'email';
    find('[data-email-settings]').hidden = !email;
    find('[data-wecom-settings]').hidden = email;
    fields.recipientEmail.disabled = !email;
    fields.recipientEmail.required = email && fields.enabled.checked;
    fields.mailbox.disabled = !email;
    fields.mailSecret.disabled = !email;
    for (const key of ['corpId','agentId','recipientUserId','secret']) fields[key].disabled = email;
    const personalSender = email && draft.mailbox && (fields.mailSecret.value || (saved?.hasMailSecret && draft.mailbox === saved.mailbox));
    const senderReady = personalSender || saved?.systemMailReady;
    if (email) {
      find('[data-mail-state]').textContent = personalSender ? `发件邮箱：${draft.mailbox}` : senderReady ? '系统邮箱负责发送。' : '收件地址可以先保存。启用日报前，请配置个人发件邮箱，或联系管理员开通系统发件。';
    }
    fields.enabled.disabled = email && !senderReady && !fields.enabled.checked;
    const dirty = !saved || !!(email ? fields.mailSecret.value : fields.secret.value) || Object.keys(draft).some(key => draft[key] !== saved[key]);
    const ready = email ? saved?.recipientEmail && senderReady : saved?.hasSecret && saved.corpId && saved.agentId && saved.recipientUserId;
    test.disabled = pending || !ready || dirty;
    test.title = dirty || !ready ? '先保存当前接收设置，再发送测试日报' : '';
  }
  function update(settings) {
    saved = {...settings, channel: settings.channel || (settings.hasSecret || settings.corpId ? 'wecom' : 'email'), mailbox: settings.mailbox || '', recipientEmail: settings.recipientEmail ?? settings.mailbox ?? ''};
    fields.enabled.checked = settings.enabled === true;
    fields.time.value = settings.time || '09:00';
    fields.channel.value = saved.channel;
    fields.recipientEmail.value = saved.recipientEmail;
    fields.mailbox.value = saved.mailbox;
    fields.mailSecret.value = '';
    fields.mailSecret.placeholder = settings.hasMailSecret ? '已保存，留空保留当前授权码' : '填写新的授权码';
    for (const key of ['corpId', 'agentId', 'recipientUserId']) fields[key].value = settings[key] || '';
    fields.secret.value = '';
    fields.secret.placeholder = settings.hasSecret ? '已保存；留空保留现有密钥' : '企业微信自建应用的 Secret';
    last.textContent = '最近发送：' + deliveryText(settings.lastDelivery);
  }
  async function run(task) {
    if (pending || !current()) return;
    pending = true;
    fieldset.disabled = true;
    retry.disabled = true;
    try { await task(); }
    catch (error) { if (current()) message(error.message, true); }
    finally {
      if (current()) {
        pending = false;
        fieldset.disabled = !saved;
        retry.disabled = false;
        retry.hidden = !!saved;
        updateButtons();
      }
    }
  }
  function load() {
    return run(async () => {
      message('正在读取日报设置…');
      const result = await api(endpoint);
      if (current()) { update(result); message(''); }
    });
  }
  form.addEventListener('input', updateButtons);
  form.addEventListener('change', updateButtons);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void run(async () => {
      const payload = values();
      if (payload.channel === 'email' && payload.mailbox === saved.mailbox) delete payload.mailbox;
      if (payload.channel === 'email' && fields.mailSecret.value) {
        if (insecure) {
          message('正在加密授权码…');
          const challenge = await api(endpoint + '/mail-key');
          if (!current()) return;
          payload.mailSecretBox = await sealMailSecret(challenge, fields.mailSecret.value);
          if (!current()) return;
        } else payload.mailSecret = fields.mailSecret.value;
      }
      if (payload.channel === 'wecom' && fields.secret.value) payload.secret = fields.secret.value;
      message('正在保存…');
      const result = await api(endpoint, 'POST', payload);
      if (current()) { update(result); message(result.enabled ? `已保存，每天北京时间 ${result.time} 发送。` : '设置已保存，自动发送已关闭。'); }
    });
  });
  find('[data-preview]').addEventListener('click', () => void run(async () => {
    message('正在汇总日报…');
    const result = await api(endpoint + '/preview');
    if (current()) { preview.textContent = result.text; preview.hidden = false; message('日报预览 · ' + result.date); }
  }));
  test.addEventListener('click', () => {
    if (test.disabled) return;
    void run(async () => {
      message('正在发送测试日报…');
      try {
        const result = await api(endpoint + '/test', 'POST', {});
        if (current()) message(result.message || (saved.channel === 'email' ? '测试日报已提交邮件服务器。' : '测试日报已提交企业微信。'));
      } finally {
        if (current()) {
          try {
            const refreshed = await api(endpoint);
            if (current()) update(refreshed);
          } catch { /* Keep the delivery result if only the settings refresh failed. */ }
        }
      }
    });
  });
  retry.addEventListener('click', () => void load());
  await load();
}
