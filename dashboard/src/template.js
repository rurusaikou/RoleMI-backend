export const analyticsHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RoleMI Analytics</title><link rel="stylesheet" href="/analytics/styles.css"></head><body>
<div class="app-shell">
  <aside class="sidebar">
    <div class="brand"><span class="brand-mark">R</span><div><b>RoleMI</b><small>产品分析后台</small></div></div>
    <nav aria-label="分析页面">
      <button data-page="overview" class="active"><span data-icon="dashboard"></span>数据概览</button>
      <button data-page="users"><span data-icon="users"></span>用户分析</button>
      <button data-page="features"><span data-icon="chart"></span>功能使用</button>
      <button data-page="ai"><span data-icon="sparkles"></span>AI 分析</button>
      <button data-page="feedback"><span data-icon="message"></span>用户反馈</button>
      <button data-page="system"><span data-icon="activity"></span>系统监控</button>
    </nav>
  </aside>
  <main class="main-content"><div class="page-container">
    <header class="page-header"><div><h1 id="title">数据概览</h1><p id="subtitle">快速了解产品增长、使用与 AI 效果</p></div>
      <div class="header-actions"><span id="environment" class="badge">—</span><span id="updated" class="updated">尚未刷新</span><button id="refresh" class="icon-button" aria-label="刷新数据"><span data-icon="refresh"></span></button></div>
    </header>
    <section class="toolbar" aria-label="数据筛选">
      <div class="segmented"><button data-days="1">今日</button><button data-days="7" class="selected">最近 7 天</button><button data-days="30">最近 30 天</button></div>
      <div class="toolbar-divider"></div><label class="date-field"><span data-icon="calendar"></span><input type="date" id="from" aria-label="开始日期"><i>—</i><input type="date" id="to" aria-label="结束日期"></label>
      <select id="granularity" aria-label="时间粒度"><option value="day">按日</option><option value="week">按周</option><option value="month">按月</option></select>
      <button id="apply" class="primary">应用</button>
    </section>
    <div id="status" role="status" aria-live="polite"></div><section id="content"></section>
  </div></main>
</div><script type="module" src="/analytics/app.js"></script></body></html>`;
