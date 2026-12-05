(() => {
  'use strict';
  const version = value => typeof value === 'string' && /^[\w.][\w.+-]{0,69}$/.test(value) && !/^__.*__$/.test(value) ? value : '';
  const loaded = version(document.querySelector('meta[name="room-release"]')?.content) || version(window.roomLoadedVersion);
  const memory = new Map(), memoryOnly = new Set();
  let current = null, who = '', signature = '', banner = null, dialog = null, launcher = null;
  const el = (tag, text) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; return e; };
  function button(text, action, style = 'minor') {
    const b = el('button', text); b.type = 'button'; b.className = style; b.onclick = action; return b;
  }
  function normalize(r) {
    if (!version(r?.version)) return null;
    return {version: r.version, date: typeof r.date === 'string' ? r.date.slice(0,40) : '',
      changes: Array.isArray(r.changes) ? r.changes.filter(c => typeof c === 'string' && c.trim()).slice(0,20).map(c => c.trim().slice(0,400)) : []};
  }
  function storeKey() { return 'room.release.v1.' + encodeURIComponent(who); }
  function read() {
    const key = storeKey(); let raw;
    try { if (!memoryOnly.has(key)) raw = localStorage.getItem(key); } catch { /* Private browsing or unavailable storage. */ }
    let value = memory.get(key);
    if (typeof raw === 'string' && raw.length < 150000) try { value = JSON.parse(raw); } catch {}
    return {
      history: Array.isArray(value?.history) ? value.history.slice(0,12).map(normalize).filter(Boolean) : [],
      seen: Array.isArray(value?.seen) ? value.seen.filter(v => typeof v === 'string' && v.length < 180).slice(0,50) : []
    };
  }
  function save(state) {
    const key = storeKey(); memory.set(key,state);
    try { localStorage.setItem(key,JSON.stringify(state)); memoryOnly.delete(key); } catch { memoryOnly.add(key); }
  }
  function style() {
    if (document.getElementById('room-release-style')) return;
    const css = el('style'); css.id = 'room-release-style'; css.textContent = `
      .release-banner{display:flex;flex:0 0 auto;align-items:center;gap:8px 14px;flex-wrap:wrap;padding:8px clamp(12px,3vw,48px);border-bottom:1px solid var(--rule,#d9dfe5);background:#edf4f8;color:#253f55;font-size:13px}
      .release-banner strong{font-size:13px}.release-banner span{flex:1 1 12em;min-width:0;overflow-wrap:anywhere}.release-banner .release-actions{display:flex;gap:5px;align-items:center}
      .release-banner button,.release-log button{cursor:pointer}.release-banner button{background:transparent;color:#24516f;border:0;padding:6px;font-size:12px;border-radius:4px}.release-banner button:hover{background:#dae8f1}
      .release-log{width:min(440px,calc(100% - 24px));max-height:82dvh;overflow:auto}.release-log-head,.release-log-foot{display:flex;align-items:center;justify-content:space-between;gap:12px}
      .release-log-head h2{margin:0}.release-log-head button{font-size:13px}.release-builds{font-size:12px;color:var(--quiet,#526575);margin:12px 0}
      .release-log section{border-top:1px solid var(--rule,#d9dfe5);padding:12px 0}.release-log h3{font-size:15px;margin:0}.release-log time{font-weight:400;font-size:12px;color:var(--quiet,#526575);margin-left:10px}
      .release-log ul{margin:6px 0 0;padding-left:20px;font-size:14px;line-height:1.6}.release-log li,.release-log h3,.release-builds{overflow-wrap:anywhere}
      .release-log-foot{justify-content:flex-end}.release-log p{font-size:13px}.release-banner button:focus-visible,.release-log button:focus-visible{outline:2px solid #285e83;outline-offset:1px}
      @media(max-width:600px){.release-banner{gap:2px 5px;padding:5px 10px}.release-banner span{flex:1 1 8em}.release-banner .release-actions{margin-left:auto}.release-banner button{padding:8px 5px}}
    `; document.head.append(css);
  }
  const different = () => !!loaded && loaded !== current.version;
  function builds() { return '本页加载 ' + (loaded || '未知') + ' · 服务发布 ' + current.version; }
  function reload() {
    const draft = document.getElementById('draft');
    const files = window.roomFiles?.hasPending?.();
    if ((files || draft?.value?.trim()) && !window.confirm(files ? '此页面还有尚未发送的附件，可能在其他对话中。刷新会清空待发送附件。仍要刷新吗？' : '刷新会离开当前页面，草稿可能丢失。仍要刷新吗？')) return;
    window.location.reload();
  }
  function renderLog() {
    if (!dialog) {
      dialog = el('dialog'); dialog.className = 'release-log'; dialog.setAttribute('aria-labelledby','room-release-title');
      document.body.append(dialog);
    }
    const head = el('div'); head.className = 'release-log-head';
    const heading = el('h2','更新记录'); heading.id = 'room-release-title';
    head.append(heading,button('关闭',() => dialog.close()));
    const info = el('p',builds()); info.className = 'release-builds';
    const nodes = [head, info];
    for (const r of read().history) {
      const s = el('section'), h = el('h3',r.version);
      if (r.date) h.append(el('time',r.date)); s.append(h);
      if (r.changes.length) {const ul=el('ul');r.changes.forEach(c=>ul.append(el('li',c)));s.append(ul);}
      else s.append(el('p','本次发布未提供变更说明。'));
      nodes.push(s);
    }
    if (different()) {
      const foot=el('div');foot.className='release-log-foot';foot.append(button('刷新以载入服务版本',reload,'primary'));nodes.push(foot);
    }
    dialog.replaceChildren(...nodes);
  }
  function openLog() { renderLog(); if (!dialog.open) dialog.showModal(); }
  function showBanner() {
    const anchor=document.querySelector('.chat-head');
    if (!anchor) return false;
    banner?.remove(); banner=el('aside'); banner.className='release-banner'; banner.setAttribute('aria-label','版本更新');
    const title=el('strong',different()?'有新版本':loaded?'本次更新':'服务版本');
    const copy=el('span',different()?builds():(current.version+' · '+(current.changes[0]||'可查看更新记录。')));
    copy.setAttribute('role','status');
    const actions=el('div');actions.className='release-actions';
    actions.append(button('查看更新',openLog));
    if(different())actions.append(button('刷新',reload));
    const dismiss=button('收起',()=>{banner?.remove();banner=null;launcher?.focus({preventScroll:true});});
    actions.append(dismiss);banner.append(title,copy,actions);anchor.after(banner);return true;
  }
  window.roomRelease = (release, meName) => {
    const r=normalize(release);if(!r||typeof meName!=='string'||!meName.trim())return;
    const actor=meName.slice(0,150);
    if(actor!==who){banner?.remove();banner=null;if(dialog?.open)dialog.close();who=actor;signature='';}
    const link=document.getElementById('release-notes');
    if(link&&link!==launcher){launcher=link;launcher.hidden=false;launcher.onclick=openLog;}
    const fingerprint=JSON.stringify(r);if(signature===fingerprint)return;
    style();current=r;
    const state=read(), key=(loaded||'?')+'>'+r.version;
    state.history=[r,...state.history.filter(old=>old.version!==r.version)].slice(0,12);
    if(!state.seen.includes(key)){
      if(showBanner())state.seen=[key,...state.seen].slice(0,50);
      else {save(state);return;}
    }else if(banner){banner.remove();banner=null;}
    save(state);signature=fingerprint;
    if(dialog?.open)renderLog();
  };
})();
