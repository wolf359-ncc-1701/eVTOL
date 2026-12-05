(() => {
  'use strict';
  // Marked supplies tokens only. Build every element and attribute here.
  const make = (tag, cls) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    return e;
  };
  const text = value => document.createTextNode(value || '');
  const tags = {paragraph:'p', strong:'strong', em:'em', del:'del', blockquote:'blockquote'};
  function append(parent, tokens) {
    for (const t of tokens || []) {
      if (Object.hasOwn(tags,t.type)) {
        const e=make(tags[t.type]); append(e,t.tokens); parent.append(e); continue;
      }
      switch(t.type) {
        case 'space': case 'def': break;
        case 'br': case 'hr': parent.append(make(t.type)); break;
        case 'heading': {
          const e=make('h'+Math.max(3,Math.min(6,t.depth+2))); append(e,t.tokens); parent.append(e); break;
        }
        case 'text': case 'escape':
          if(t.tokens) append(parent,t.tokens); else parent.append(text(t.text));
          break;
        case 'code': case 'codespan': {
          const code=make('code'); code.textContent=t.text;
          if(t.type==='code'){const pre=make('pre');pre.append(code);parent.append(pre);}
          else parent.append(code);
          break;
        }
        case 'link': parent.append(link(t)); break;
        case 'image': parent.append(text(t.text || '图片')); break;
        case 'list': {
          const list=make(t.ordered?'ol':'ul');
          if(t.ordered && Number.isInteger(t.start))list.start=t.start;
          for(const item of t.items){const li=make('li');append(li,item.tokens);list.append(li);}
          parent.append(list); break;
        }
        case 'checkbox': parent.append(text(t.checked?'☑ ':'☐ ')); break;
        case 'table': {
          const wrap=make('div','room-table'),table=make('table'),head=make('thead'),body=make('tbody');
          function cells(section,row,tag){const tr=make('tr');for(const item of row){
            const cell=make(tag);append(cell,item.tokens);tr.append(cell);
          }section.append(tr);}
          cells(head,t.header,'th');for(const row of t.rows)cells(body,row,'td');
          table.append(head,body);wrap.append(table);parent.append(wrap);break;
        }
        default: parent.append(text(t.raw)); // Includes all raw HTML.
      }
    }
  }
  function link(t) {
    const href=String(t.href || ''),label=make('span');append(label,t.tokens);
    if(/^https?:\/\/[^/\\]/i.test(href) && !/[\\\u0000-\u001f\u007f]/.test(href)){
      try {
        const url=new URL(href);
        if(!url.username&&!url.password){
          const a=make('a');a.href=url.href;a.target='_blank';a.rel='noopener noreferrer';
          a.append(label);return a;
        }
      } catch {}
    }
    // Room members may be on another computer. A file reference reveals its
    // literal path for selection and never accesses a device or room API.
    if(/^[a-z]:[\\/]/i.test(href) || (href && !/^[a-z][a-z\d+.-]*:|^[\\/]{2}|^#/i.test(href))){
      const wrap=make('span','room-path'),button=make('button'),path=make('code');
      path.textContent=href;path.hidden=true;button.type='button';button.append(label);
      button.title='显示文件路径 · '+href;button.setAttribute('aria-expanded','false');
      button.onclick=()=>{path.hidden=!path.hidden;button.setAttribute('aria-expanded',String(!path.hidden));};
      wrap.append(button,path);return wrap;
    }
    return label;
  }
  function markdown(value) {
    const body=make('div','room-markdown');
    try {append(body,window.marked.lexer(value,{gfm:true,breaks:true}));}
    catch {const p=make('p');p.textContent=value;body.replaceChildren(p);}
    return body;
  }
  // Run only on an actual update. Native rendering supplies the complete text
  // immediately, even when animation is unavailable or disabled.
  function canMove(){return !document.hidden&&!matchMedia('(prefers-reduced-motion: reduce)').matches;}
  function motion(el,frames,ms=200){
    if(!el||!canMove()||typeof el.animate!=='function')return;
    return el.animate(frames,{duration:ms,easing:'cubic-bezier(.2,.75,.25,1)'});
  }
  function reveal(el){motion(el,[{opacity:.68,transform:'translateY(3px)'},{opacity:1,transform:'none'}],180);}
  // Keep stable Markdown nodes on append. The lexer can reinterpret the last
  // block (e.g. a closing code fence); replace incompatible structure atomically.
  function patchMarkdown(root,next,animate){
    for(const span of root.querySelectorAll('.stream-add')){
      const before=span.previousSibling;
      if(before?.nodeType===3){before.appendData(span.textContent);span.remove();}
      else span.replaceWith(text(span.textContent));
    }
    function patch(parent,fresh){
      const old=[...parent.childNodes],nodes=[...fresh.childNodes];
      for(let i=0;i<nodes.length;i++){
        const a=old[i],b=nodes[i];
        if(!a){parent.append(b);if(animate&&b.nodeType===1)reveal(b);continue;}
        if(a.isEqualNode(b))continue;
        if(a.nodeType===3&&b.nodeType===3){
          if(animate&&b.data.startsWith(a.data)&&a.length){
            const suffix=make('span','stream-add');suffix.textContent=b.data.slice(a.length);
            a.after(suffix);motion(suffix,[{opacity:.55,color:'var(--jade)'},{opacity:1}],240);
          }else a.replaceData(0,a.length,b.data);
        }else if(a.nodeType===1&&b.nodeType===1&&a.tagName===b.tagName&&
          !a.matches('a,button,.room-path')&&a.attributes.length===b.attributes.length&&[...a.attributes].every(v=>b.getAttribute(v.name)===v.value)){
          patch(a,b);
        }else a.replaceWith(b);
      }
      old.slice(nodes.length).forEach(el=>el.remove());
    }
    patch(root,next);
  }
  const liveValues=new WeakMap();
  function updateLive(host,answer,summary,key){
    let fields=liveValues.get(host);
    if(!fields){fields=new Map();liveValues.set(host,fields);}
    for(const [name,label,openLabel,value] of [['summary','思考摘要','思考摘要',summary],['answer','展开回答','收起回答',answer]]){
      const source=typeof value==='string'?value:'',field=fields.get(name);
      if(!source.trim()){if(field){field.el.remove();fields.delete(name);}continue;}
      if(!field){
        const fresh={source,el:null};
        fresh.el=disclosure('room-'+name,key+'.'+name,label,openLabel,()=>markdown(fresh.source));
        fields.set(name,fresh);if(name==='summary')host.prepend(fresh.el);else host.append(fresh.el);
      }else if(source!==field.source){
        const append=source.startsWith(field.source);field.source=source;
        const body=field.el.querySelector('.room-markdown');
        if(body)patchMarkdown(body,markdown(source),name==='answer'&&field.el.open&&append&&canMove());
      }
    }
  }
  const expanded=new Set();
  function remember(details) {
    const key=details.dataset.foldKey;
    if(details.open)expanded.add(key);else expanded.delete(key);
    // Only the choice is saved. Account, discussion and record identity are in the key.
    try{if(details.open)sessionStorage.setItem(key,'1');else sessionStorage.removeItem(key);}catch{}
  }
  function disclosure(cls,key,closedLabel,openLabel=closedLabel,onOpen){
    const details=make('details',cls),heading=make('summary');
    details.dataset.foldKey=key;
    try{details.open=sessionStorage.getItem(key)==='1';}catch{details.open=expanded.has(key);}
    let built=false;
    function update(){
      heading.textContent=details.open?openLabel:closedLabel;
      if(details.open&&!built&&onOpen){built=true;details.append(onOpen());}
    }
    details.append(heading);update();
    // Persist during activation. Navigation can discard a queued toggle event.
    // A focused native summary also emits click for Enter and Space.
    heading.addEventListener('click',event=>{
      event.preventDefault();details.open=!details.open;update();remember(details);
      if(details.open)reveal(details.querySelector('.room-markdown,.activity-list'));
    });
    details.ontoggle=()=>{if(details.isConnected){update();remember(details);}};
    return details;
  }
  function response(answer,summary,key){
    const fragment=document.createDocumentFragment();
    if(typeof summary==='string' && summary.trim()){
      fragment.append(disclosure('room-summary',key+'.summary','思考摘要','思考摘要',()=>markdown(summary)));
    }
    if(typeof answer==='string' && answer.trim())
      fragment.append(disclosure('room-answer',key+'.answer','展开回答','收起回答',()=>markdown(answer)));
    return fragment;
  }
  function rememberIn(root){
    const controls=()=>root.querySelectorAll('details[data-fold-key]');
    const focused=document.activeElement;
    const key=root.contains(focused)&&focused?.matches('summary')?focused.parentElement.dataset.foldKey:null;
    controls().forEach(remember);
    return ()=>{if(key)for(const d of controls())if(d.dataset.foldKey===key){
      d.querySelector('summary').focus({preventScroll:true});break;
    }};
  }
  window.roomFormat={response,rememberIn,disclosure,updateLive,motion,reveal,canMove};
})();
