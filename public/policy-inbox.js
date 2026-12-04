const platformNames = {ozon:'Ozon', wb:'Wildberries', yandex:'Yandex Market', system:'账本系统'};
const marketNames = {ru:'俄罗斯本土', cn:'中国跨境', all:'本土与跨境', review:'适用市场待核实'};
const deliveryLabels = {inbox_only:'已送达站内', queued:'邮件待发送', preparing:'邮件准备中', sending:'邮件发送中', retry:'邮件等待重试', unknown:'邮件送达待确认', sent:'邮件服务器已接受'};
const rateLabels = {pending:'等待首次检查', baseline:'已保存首次费率', changed:'已更新费率', unchanged:'费率未变', unavailable:'等待重试'};
const make = (tag, text, className) => {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
};
const time = value => value ? new Date(value).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai', hour12:false}) : '尚未检查';

export function mountPolicyInbox(panel, api, current) {
  let page = 0, seq = 0;
  const limit = 10;
  function button(label, run) {
    const el = make('button', label, 'btn small');
    el.type = 'button';
    el.addEventListener('click', async () => {
      el.disabled = true;
      try { await run(); }
      catch (e) { if (current()) panel.append(make('p', e.message, 'negative')); }
      finally { el.disabled = false; }
    });
    return el;
  }
  async function load() {
    const attempt = ++seq;
    const result = await api('/api/account/policy-updates?offset=' + page * limit + '&limit=' + limit);
    if (!current() || attempt !== seq) return;
    const head = make('div', '', 'panel-head');
    head.append(make('h2','政策与系统更新'), button('刷新', load));
    panel.replaceChildren(head);
    panel.append(make('p', '每日北京时间 09:00 检查官方来源。' + (result.emailConfigured ? '邮件发至本账号已设置的邮箱。' : '可在下方营业日报设置中配置邮箱，接收后续更新。')));
    const sources = make('details');
    sources.append(make('summary','查看官方来源和费率检查状态'));
    for (const row of result.sources || []) {
      const info = [row.name, marketNames[row.market], '最近成功 ' + time(row.lastSuccessAt)].filter(Boolean);
      if (row.error) info.push(row.error);
      if (row.nextCheckAt) info.push('下次检查 ' + time(row.nextCheckAt));
      sources.append(make('p', info.join(' · ')));
    }
    for (const row of result.rates || []) {
      const source = row.id === 'wb-cn' ? 'WB 中国跨境类目佣金' : 'Yandex 俄罗斯类目费率';
      sources.append(make('p', [source,rateLabels[row.status] || row.status,row.summary,row.checkedAt && time(row.checkedAt)].filter(Boolean).join(' · ')));
    }
    panel.append(sources);
    if (!result.items.length) panel.append(make('p', '暂无已发布的更新。'));
    for (const item of result.items) {
      const article = make('article');
      const platform=item.platform==='ozon'&&item.market==='cn'?'Lotmi':platformNames[item.platform];
      article.append(make('small', [platform, item.marketLabel, item.readAt ? '已读' : '未读', deliveryLabels[item.emailStatus]].filter(Boolean).join(' · ')));
      article.append(make('h3', item.title), make('p', item.summary));
      const dates = [item.sourcePublishedAt && '官方发布 ' + item.sourcePublishedAt.slice(0,10), item.effectiveDate && '生效 ' + item.effectiveDate, '账本登记 ' + time(item.publishedAt)];
      article.append(make('small', dates.filter(Boolean).join(' · ')));
      if (item.systemChange) article.append(make('p', '账本处理：' + item.systemChange));
      if (item.sourceUrl && new URL(item.sourceUrl).protocol === 'https:') {
        const link = make('a','查看官方原文 ↗');
        link.href = item.sourceUrl; link.target = '_blank'; link.rel = 'noopener noreferrer';
        article.append(link);
      }
      if (!item.readAt) article.append(button('标为已读',async () => { await api('/api/account/policy-updates/read','POST',{id:item.id}); await load(); }));
      panel.append(article);
    }
    const pages = make('div','','policy-pages');
    if (page > 0) pages.append(button('上一页',async () => { page--; await load(); }));
    if ((page + 1) * limit < result.total) pages.append(button('下一页',async () => { page++; await load(); }));
    panel.append(pages);
  }
  return load();
}
