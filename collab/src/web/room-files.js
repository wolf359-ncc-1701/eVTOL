(() => {
  'use strict';
  const queues=new Map(), busy=new Map(), limit=25*1024*1024;
  const thumbs=new Map(),pendingThumbs=new Map();
  const tiles=new Map(); // Only the visible composer's tiles own local blob URLs.
  let stagedList,stagedCount,suspended=false;
  let observer=null,activeFile=null;
  let ctx={},thread='',account='',initialized=false,tray,dialog,controller,returnFocus;
  const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=text;return n;};
  const button=(text,fn,label)=>{const b=el('button','rf-action',text);b.type='button';b.onclick=fn;if(label)b.setAttribute('aria-label',label);return b;};
  const bytes=n=>!Number.isSafeInteger(n)||n<0?'大小未知':n<1024?n+' B':n<1048576?(n/1024).toFixed(n<10240?1:0)+' KB':(n/1048576).toFixed(1)+' MB';
  const kindIcon=n=>{const ext=String(n||'').match(/\.([A-Za-z\d]{1,8})$/)?.[1]?.toUpperCase()||'FILE';return el('span','rf-kind',ext.slice(0,5));};
  const queue=id=>queues.get(id)||[];
  const nonce=()=>{const a=new Uint8Array(16);crypto.getRandomValues(a);return 'file-'+Array.from(a,x=>x.toString(16).padStart(2,'0')).join('');};
  const current=()=>String(ctx.getThread?.()||thread||'');
  const notice=(s,isError=false)=>ctx.notice?.(s,isError);
  function css(){
    if(document.getElementById('room-file-style'))return;
    const st=el('style');st.id='room-file-style';st.textContent=`
    .rf-tray{min-width:0;max-width:100%;padding:9px 12px 0}.rf-tray[hidden]{display:none}
    .rf-tray>small{display:block;font:500 11px/1.4 system-ui;color:var(--quiet,#596370)}
    .rf-tray ul{display:flex;gap:8px;padding:3px 1px 4px;margin:3px 0 0;list-style:none;max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:thin}
    .rf-chip{--tile:108px;--tint:#f0f3f2;--accent:#42645e;box-sizing:border-box;position:relative;flex:0 0 var(--tile);width:var(--tile);height:var(--tile);overflow:hidden;background:var(--tint);border:1px solid #d5dad6;border-radius:12px;color:#192d2d;isolation:isolate}
    .rf-chip[data-family=word]{--tint:#edf3fa;--accent:#426b9d}.rf-chip[data-family=sheet]{--tint:#edf5ed;--accent:#39734d}
    .rf-chip[data-family=slides]{--tint:#fbf1e9;--accent:#a26335}.rf-chip[data-family=pdf]{--tint:#fbefee;--accent:#a6554e}
    .rf-chip[data-family=image]{--tint:#f0eff7;--accent:#756998}.rf-chip.failed{border:2px solid #a64f34}
    .rf-paper{position:absolute;top:12px;left:12px;width:30px;height:37px;border:1.5px solid var(--accent);border-radius:3px;background:#fff}
    .rf-paper:before{content:"";position:absolute;right:-2px;top:-2px;width:11px;height:11px;background:linear-gradient(45deg,#dce5e4 46%,var(--accent) 48% 54%,var(--tint) 56%);border-radius:0 0 0 2px}
    .rf-paper>b{position:absolute;left:-3px;bottom:4px;min-width:29px;padding:3px 4px;border-radius:3px;text-align:center;background:var(--accent);color:#fff;font:700 9px/1 system-ui;letter-spacing:.02em}
    .rf-chip img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;visibility:hidden}.rf-chip.rf-photo img{visibility:visible}.rf-chip.rf-photo .rf-paper{display:none}
    .rf-caption{position:absolute;inset:auto 0 0;display:grid;gap:2px;padding:7px 9px;pointer-events:none}
    .rf-caption strong{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere;font:600 12px/1.22 system-ui}
    .rf-caption small{font:500 10px/1.3 system-ui;color:#4c5d5a}.rf-chip.rf-photo .rf-caption{padding-top:18px;background:linear-gradient(transparent,rgba(0,0,0,.78) 55%);color:white}.rf-chip.rf-photo .rf-caption small{color:#fff}
    .rf-action{font:inherit;cursor:pointer;background:transparent;border:0;color:var(--blue,#215586);border-radius:4px}
    .rf-chip .rf-remove{position:absolute;right:0;top:0;width:32px;height:32px;padding:0;display:grid;place-items:center;border:0;background:transparent;cursor:pointer}
    .rf-remove>span{display:grid;place-items:center;width:21px;height:21px;background:#fff;color:#25312f;border-radius:50%;border:1px solid #c4cdca;box-shadow:0 1px 3px #15221c2e;font:600 16px/1 Arial,sans-serif}
    .rf-remove:hover>span{background:#edf3ef}.rf-chip .rf-remove:focus-visible{outline-offset:-3px}.rf-chip button:disabled{opacity:.5;cursor:default}
    .rf-card{display:flex;align-items:center;gap:6px;flex-wrap:wrap;max-width:100%;min-width:0;padding:6px 8px;margin:5px 0;background:var(--paper,#fff);border:1px solid var(--rule,#e2dfd7);border-radius:6px;color:var(--ink,#1c2430)}
    .rf-card-main{border:0;background:transparent;display:flex;gap:8px;align-items:center;min-width:0;flex:1 1 99px;text-align:left;color:inherit;cursor:pointer;padding:0}
    .rf-kind{display:grid;place-items:center;width:36px;min-width:36px;height:38px;border:1px solid #ced9d9;border-radius:4px;background:#edf3f2;color:#285750;font:700 9px/1 system-ui;letter-spacing:.03em}
    .rf-kind.has-thumb{position:relative;width:58px;min-width:58px;height:48px;overflow:hidden}.rf-kind img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
    .rf-info{min-width:0;display:grid}.rf-info strong,.rf-head h2{overflow-wrap:anywhere}.rf-info strong{font-size:13px}.rf-info small,.rf-sub{color:var(--quiet,#596370);font-size:12px}
    .rf-action,.rf-link{padding:6px;font-size:12px;color:var(--blue,#215586);text-decoration:none;white-space:nowrap}.rf-action:hover,.rf-link:hover{text-decoration:underline}
    .rf-card button:focus-visible,.rf-link:focus-visible,.rf-action:focus-visible,.rf-chip button:focus-visible{outline:2px solid #2563eb;outline-offset:1px}
    .rf-dialog{width:min(780px,calc(100% - 24px));max-height:88dvh;overflow:auto}.rf-head,.rf-foot{display:flex;align-items:center;justify-content:space-between;gap:8px}.rf-head h2{font-size:17px;line-height:1.4;margin:0}.rf-sub{margin:3px 0 12px}
    .rf-view{padding:8px;background:#f5f5f1;border:1px solid var(--rule,#e2dfd7);border-radius:5px;min-height:60px}.rf-view p{font-size:13px;line-height:1.6;overflow-wrap:anywhere}.rf-view pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 ui-monospace,monospace;max-height:54dvh;overflow:auto;margin:0}
    .rf-view img,.rf-view video{display:block;max-width:100%;max-height:58dvh;object-fit:contain;margin:auto}.rf-view audio{width:100%}.rf-view iframe{width:100%;height:54dvh;border:0;background:white}.rf-foot{justify-content:flex-end;margin-top:7px}
    .rf-drag{outline:3px dashed #287568;outline-offset:-4px}.rf-drag .compose{border-color:#287568}
    @media(pointer:coarse){.rf-chip button,.rf-action,.rf-link,.rf-card-main{min-height:44px;min-width:44px}.rf-link{display:inline-flex;align-items:center}.rf-card{gap:4px}.rf-kind{width:32px;min-width:32px}}
    @media(max-width:650px){.rf-chip{--tile:96px}.rf-paper{width:25px;height:30px;top:9px;left:10px}.rf-tray{padding:7px 8px 0}.rf-tray ul{gap:6px}.rf-caption{padding:5px 7px}.rf-caption strong{font-size:11px}}
    `;document.head.append(st);
  }
  const imageTypes={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp'};
  const docFamilies={word:['DOC','DOCX','ODT','RTF'],sheet:['XLS','XLSX','ODS','CSV'],slides:['PPT','PPTX','ODP'],pdf:['PDF'],image:['PNG','JPG','JPEG','GIF','WEBP','SVG','HEIC','AVIF','BMP','TIFF']};
  function rasterType(b){
    if([137,80,78,71,13,10,26,10].every((n,i)=>b[i]===n))return 'image/png';
    if(b[0]===255&&b[1]===216&&b[2]===255)return 'image/jpeg';
    const head=String.fromCharCode(...b);
    if(/^GIF8[79]a/.test(head))return 'image/gif';
    if(head.startsWith('RIFF')&&head.slice(8,12)==='WEBP')return 'image/webp';
    return null;
  }
  function releasePhoto(tile){
    if(tile.photo){tile.photo.onload=tile.photo.onerror=null;tile.photo.removeAttribute('src');tile.photo.remove();tile.photo=null;}
    if(tile.url){URL.revokeObjectURL(tile.url);tile.url=null;}
    tile.li.classList.remove('rf-photo');
  }
  async function localPhoto(item,tile,ext){
    const file=item.file;
    if(!Object.hasOwn(imageTypes,ext.toLowerCase())&&!Object.values(imageTypes).includes(file.type))return;
    try{
      // Check the bytes before assigning a local URL. Never open Office, SVG, HTML or PDF here.
      const mime=rasterType(new Uint8Array(await file.slice(0,12).arrayBuffer()));
      if(!mime||tiles.get(item)!==tile)return;
      tile.url=URL.createObjectURL(file.slice(0,file.size,mime));
      const photo=tile.photo=el('img');photo.alt='';photo.decoding='async';photo.draggable=false;
      photo.onload=()=>{if(tiles.get(item)===tile)tile.li.classList.add('rf-photo');};
      photo.onerror=()=>releasePhoto(tile);tile.li.prepend(photo);photo.src=tile.url;
    }catch{releasePhoto(tile);}
  }
  function makeTile(item){
    const label=item.file.name||'粘贴的文件',ext=(label.match(/\.([a-z0-9]{1,8})$/i)?.[1]||Object.keys(imageTypes).find(k=>imageTypes[k]===item.file.type)||'FILE').toUpperCase();
    const li=el('li','rf-chip');li.title=label;li.dataset.family=Object.keys(docFamilies).find(k=>docFamilies[k].includes(ext))||'file';
    const paper=el('span','rf-paper');paper.setAttribute('aria-hidden','true');paper.append(el('b','',ext.slice(0,5)));
    const caption=el('span','rf-caption'),status=el('small');caption.append(el('strong','',label),status);
    const rm=button('',()=>{
      const q=queue(thread),i=q.indexOf(item);if(i<0||item.uploading)return;
      const focused=document.activeElement===rm;q.splice(i,1);draw();
      if(focused)(tiles.get(q[i]||q[i-1])?.rm||document.getElementById('draft'))?.focus({preventScroll:true});
    },'移除 '+label);
    rm.className='rf-remove';const cross=el('span','','×');cross.setAttribute('aria-hidden','true');rm.append(cross);
    li.append(paper,caption,rm);
    const tile={li,rm,status};tiles.set(item,tile);stagedList.append(li);void localPhoto(item,tile,ext);return tile;
  }
  function draw(){
    if(!tray)return;
    const items=suspended?[]:queue(thread),keep=new Set(items);tray.hidden=!items.length;
    for(const [item,tile] of tiles)if(!keep.has(item)){tiles.delete(item);releasePhoto(tile);tile.li.remove();}
    for(const item of items){
      const tile=tiles.get(item)||makeTile(item);
      tile.status.textContent=item.uploading?'正在上传':item.error?'上传失败 · 待重试':bytes(item.file.size);
      tile.li.classList.toggle('failed',!!item.error);tile.rm.disabled=!!item.uploading;
    }
    const text='待发送附件 · '+items.length;if(stagedCount.textContent!==text)stagedCount.textContent=text;
    ctx.onChange?.();
  }
  function stage(files){
    const id=current();if(!account||!id||!files.length)return false;
    const q=queue(id);queues.set(id,q);
    const errors=new Set();
    for(const file of files){
      if(!(file instanceof File))continue;
      if(file.size>limit){errors.add('单个附件不能超过 25 MB');continue;}
      if(q.length>=20||q.reduce((n,x)=>n+x.file.size,0)+file.size>100*1024*1024){errors.add('每条消息最多暂存 20 个附件，共 100 MB');continue;}
      q.push({file,nonce:nonce()});
    }
    draw();if(errors.size)notice([...errors].join('。'),true);return true;
  }
  function extract(transfer){
    if(!transfer)return [];
    const list=Array.from(transfer.files||[]);
    // Some paste sources expose items only; others expose separate File wrappers for the same item.
    const sig=f=>JSON.stringify([f.name,f.size,f.type,f.lastModified]);
    const seen=new Map();for(const f of list){const k=sig(f);seen.set(k,(seen.get(k)||0)+1);}
    for(const i of transfer.items||[]){
      if(i.kind!=='file')continue;const f=i.getAsFile();if(!f)continue;
      const k=sig(f),n=seen.get(k)||0;if(n){seen.set(k,n-1);continue;}list.push(f);
    }
    return list;
  }
  function select(id,name){
    const changed=arguments.length>1&&String(name||'')!==account;
    if(changed){
      for(const b of busy.values())b.abort();busy.clear();queues.clear();account=String(name||'');
      for(const entry of thumbs.values())entry.ctrl.abort();thumbs.clear();observer?.disconnect();pendingThumbs.clear();activeFile=null;
      if(dialog?.open)dialog.close();controller?.abort();thread='';
    }
    const next=String(id||'');if(next===thread&&!changed)return;thread=next;draw();
  }
  function init(handlers){
    ctx=handlers||{};if(initialized)return;const draft=document.getElementById('draft'),root=document.querySelector('.conversation'),attach=document.getElementById('attach'),input=document.getElementById('upload');
    if(!draft||!root||!attach||!input)return;
    initialized=true;css();tray=el('section','rf-tray');tray.hidden=true;tray.setAttribute('aria-label','待发送附件');draft.before(tray);
    stagedCount=el('small');stagedCount.setAttribute('role','status');stagedList=el('ul');tray.append(stagedCount,stagedList);
    window.addEventListener('pagehide',()=>{suspended=true;draw();});
    window.addEventListener('pageshow',()=>{if(suspended){suspended=false;draw();}});
    input.multiple=true;attach.onclick=()=>input.click();input.onchange=()=>{stage(Array.from(input.files||[]));input.value='';};
    root.addEventListener('paste',event=>{
      if(event.target!==draft&&event.target?.closest?.('input,textarea,select,[contenteditable=true]'))return;
      const t=event.clipboardData,files=extract(t);if(!files.length||!stage(files))return;
      event.preventDefault();
      const text=t.getData('text/plain');
      // Browsers can expose a native file path as companion clipboard text; never insert that path.
      if(text&&!text.split(/\r?\n/).some(line=>/^\s*(?:[A-Za-z]:[\\/]|\\\\|file:\/\/|\/(?:home|Users|tmp)\/)/i.test(line))){
        draft.setRangeText(text,draft.selectionStart,draft.selectionEnd,'end');draft.dispatchEvent(new Event('input',{bubbles:true}));
      }
    });
    const carries=e=>Array.from(e.dataTransfer?.types||[]).includes('Files');
    let depth=0;
    root.addEventListener('dragenter',e=>{if(carries(e)&&account&&current()){e.preventDefault();depth++;root.classList.add('rf-drag');}});
    root.addEventListener('dragover',e=>{if(carries(e)){e.preventDefault();e.dataTransfer.dropEffect='copy';}});
    root.addEventListener('dragleave',()=>{if(--depth<=0){depth=0;root.classList.remove('rf-drag');}});
    root.addEventListener('drop',e=>{depth=0;root.classList.remove('rf-drag');if(carries(e)){e.preventDefault();stage(extract(e.dataTransfer));}});
  }
  async function send(id,{replyTo}={}){
    id=String(id||'');if(busy.has(id))throw Error('附件正在发送。');
    const q=queue(id);if(!q.length)return [];
    const scope=account,ctl=new AbortController();busy.set(id,ctl);const sent=[];
    try{
      for(const item of [...q]){
        if(!q.includes(item))continue;
        if(account!==scope||ctl.signal.aborted)throw Error('登录身份已变更。');
        item.uploading=true;item.error=false;draw();
        const params=new URLSearchParams({thread:id,name:item.file.name||'clipboard.bin',nonce:item.nonce});
        if(replyTo!=null&&replyTo!=='')params.set('replyTo',String(replyTo));
        try{
          const res=await fetch('/api/files?'+params,{method:'POST',credentials:'same-origin',redirect:'error',body:item.file,signal:ctl.signal});
          if(!res.ok)throw Error('上传失败（HTTP '+res.status+'）。');
          const data=await res.json();if(!data?.id)throw Error('服务器未确认上传。');
          q.splice(q.indexOf(item),1);sent.push(data.id);
        }catch(error){item.error=true;throw Error('未能确认上传「'+(item.file.name||'粘贴的文件')+'」。已保留待重试。',{cause:error});}
        finally{item.uploading=false;draw();}
      }
      return sent;
    }finally{if(busy.get(id)===ctl)busy.delete(id);}
  }
  async function sendBundle(id,payload){
    if(busy.has(id))throw Error('附件正在发送。');
    const q=queue(id),items=[...q],owner=account;if(!items.length)throw Error('请重新选择要发送的附件。');
    const ctl=new AbortController(),form=new FormData();busy.set(id,ctl);
    try{
      form.append('payload',JSON.stringify(payload));
      for(const item of items){form.append('files',item.file,item.file.name||'clipboard.bin');item.uploading=true;item.error=false;}
      draw();const r=await fetch('/api/compose',{method:'POST',body:form,signal:ctl.signal,credentials:'same-origin',redirect:'error'});
      const out=await r.json();if(!r.ok||!out.id)throw Error(out.error||('发送失败（HTTP '+r.status+'）'));
      for(const item of items){const i=q.indexOf(item);if(i>=0)q.splice(i,1);}
      return out;
    }catch(e){for(const it of items)it.error=true;throw e;}
    finally{if(busy.get(id)===ctl)busy.delete(id);for(const it of items)it.uploading=false;if(owner===account)draw();}
  }
  const selectionKey=id=>queue(id).map(x=>x.nonce).join(',');
  const idOf=f=>typeof f?.id==='string'&&/^[A-Za-z0-9_-]{1,120}$/.test(f.id)?f.id:null;
  const url=(group,id)=>'/api/'+group+'/'+encodeURIComponent(id);
  function download(f){const a=el('a','rf-link','下载');a.href=url('files',idOf(f));a.download=String(f.name||'附件');a.setAttribute('aria-label','下载 '+a.download);return a;}
  function fileActions(container,f){
    container.append(download(f));
    if(!f.canDelete||!ctx.deleteFile)return;
    const remove=button('删除',async()=>{
      if(!window.confirm('删除群文件「'+f.name+'」？所有成员将无法再预览或下载，分支中的附件也会失效。此操作无法撤销。'))return;
      remove.disabled=true;
      try{await ctx.deleteFile(idOf(f));notice('已删除群文件。');}
      catch(err){notice(err.message||'删除失败，请重试。',true);}
      finally{remove.disabled=false;}
    },'删除群文件 '+f.name);
    remove.classList.add('rf-delete');container.append(remove);
  }
  async function thumbnail(id){
    if(thumbs.has(id))return thumbs.get(id).promise;
    const ctrl=new AbortController();
    const promise=(async()=>{
      const res=await fetch(url('media',id),{signal:ctrl.signal,credentials:'same-origin',redirect:'error'});
      if(!res.ok||!mediaAllowed.image.test((res.headers.get('content-type')||'').split(';')[0].trim().toLowerCase())){await res.body?.cancel();return null;}
      const blob=await res.blob();if(!blob.size||blob.size>limit)return null;
      const tmp=URL.createObjectURL(blob),image=new Image();
      try{
        image.src=tmp;await image.decode();if(ctrl.signal.aborted||!image.naturalWidth||!image.naturalHeight)return null;
        const factor=Math.min(1,144/Math.max(image.naturalWidth,image.naturalHeight)),c=document.createElement('canvas');
        c.width=Math.max(1,Math.round(image.naturalWidth*factor));c.height=Math.max(1,Math.round(image.naturalHeight*factor));
        c.getContext('2d').drawImage(image,0,0,c.width,c.height);return c.toDataURL('image/webp',.78);
      }finally{URL.revokeObjectURL(tmp);}
    })().catch(()=>null);
    thumbs.set(id,{ctrl,promise});if(thumbs.size>200){const first=thumbs.keys().next().value;thumbs.get(first).ctrl.abort();thumbs.delete(first);}
    return promise;
  }
  async function paintThumb(icon,id){
    const scope=account,data=await thumbnail(id);
    if(!data||scope!==account||!icon.isConnected||!thumbs.has(id))return;
    const image=el('img');image.alt='';image.decoding='async';image.src=data;icon.append(image);icon.classList.add('has-thumb');
  }
  function lazy(icon,id){
    if(!window.IntersectionObserver){setTimeout(()=>{if(icon.isConnected)paintThumb(icon,id);},0);return;}
    if(!observer)observer=new IntersectionObserver(entries=>{
      for(const e of entries)if(e.isIntersecting){
        const node=e.target,i=pendingThumbs.get(node);observer.unobserve(node);pendingThumbs.delete(node);if(i)paintThumb(node,i);
      }
    },{rootMargin:'80px'});
    pendingThumbs.set(icon,id);observer.observe(icon);
  }
  function sync(files){
    if(!Array.isArray(files))return;
    const ids=new Set(files.map(idOf).filter(Boolean));
    if(activeFile&&!ids.has(activeFile)&&dialog?.open){controller?.abort();dialog.close();}
    for(const [id,value] of thumbs)if(!ids.has(id)){value.ctrl.abort();thumbs.delete(id);}
    for(const [node,id] of pendingThumbs)if(!node.isConnected||!ids.has(id)){observer?.unobserve(node);pendingThumbs.delete(node);}
  }
  function card(f,{compact=false}={}){
    const root=el('div','rf-card');if(!idOf(f)){root.append(el('span','','附件不可用'));return root;}
    const name=String(f.name||'附件'),main=button('',()=>preview(f),'预览 '+name);main.className='rf-card-main';
    const info=el('span','rf-info');info.append(el('strong','',name),el('small','',bytes(f.size)+(f.invalidDelivery?' · 历史交付无效':' · 预览')));
    const icon=kindIcon(name);if(!compact&&/\.(?:jpe?g|png|gif|webp|avif|bmp|ico)$/i.test(name))lazy(icon,idOf(f));
    main.append(icon,info);root.append(main);fileActions(root,f);return root;
  }
  const mediaAllowed={image:/^image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)$/,audio:/^audio\/[a-z0-9.+-]+$/,video:/^video\/[a-z0-9.+-]+$/,pdf:/^application\/pdf$/};
  async function preview(f){
    const id=idOf(f);if(!id)return;css();
    if(!dialog){
      dialog=el('dialog','rf-dialog');dialog.setAttribute('aria-labelledby','rf-preview-title');document.body.append(dialog);
      dialog.addEventListener('close',()=>{if(dialog.open)return;activeFile=null;controller?.abort();controller=null;dialog.replaceChildren();if(returnFocus?.isConnected)returnFocus.focus({preventScroll:true});});
    }
    controller?.abort();const ctl=new AbortController();controller=ctl;activeFile=id;
    if(!dialog.open)returnFocus=document.activeElement;
    const name=String(f.name||'附件'),head=el('div','rf-head'),title=el('h2','',name);title.id='rf-preview-title';
    head.append(title,button('关闭',()=>dialog.close(),'关闭附件预览'));
    const sub=el('p','rf-sub',bytes(f.size)),view=el('div','rf-view'),status=el('p','','正在读取预览…');status.setAttribute('role','status');view.append(status);
    const foot=el('div','rf-foot');fileActions(foot,f);dialog.replaceChildren(head,sub,view,foot);if(!dialog.open)dialog.showModal();
    if(f.invalidDelivery){status.textContent='此文件来自无效的历史交付，可能包含工具请求。可下载查看原件。';return;}
    try{
      const res=await fetch(url('preview',id),{credentials:'same-origin',redirect:'error',signal:ctl.signal});if(!res.ok)throw Error();
      const p=await res.json();if(ctl.signal.aborted||controller!==ctl)return;
      const kind=p.kind,mime=String(p.mime||'').split(';')[0].toLowerCase(),media=url('media',id);
      sub.textContent=bytes(p.size??f.size)+(mime?' · '+mime:'');view.replaceChildren();
      if(kind==='text'||kind==='office'&&typeof p.text==='string'){
        view.append(el('pre','',String(p.text??'').slice(0,160000)));
        if(p.truncated||String(p.text||'').length>160000)view.append(el('p','','仅预览部分内容，下载可查看完整文件。'));
      }else if(Object.hasOwn(mediaAllowed,kind)&&mediaAllowed[kind].test(mime)&&p.url===media){
        const tag={image:'img',audio:'audio',video:'video',pdf:'iframe'}[kind];
        const player=el(tag);
        if(kind==='image')player.alt=name;
        if(kind==='audio'||kind==='video'){player.controls=true;player.preload='metadata';}
        if(kind==='pdf'){player.title=name+' · PDF 预览';player.referrerPolicy='no-referrer';}
        player.addEventListener('error',()=>{if(view.contains(player))view.replaceChildren(el('p','','此浏览器无法预览该文件，请下载后打开。'));});
        player.src=media;view.append(player);
        if(kind==='pdf'){const a=el('a','rf-link','在新标签页打开 PDF');a.href=media;a.target='_blank';a.rel='noopener noreferrer';foot.prepend(a);view.append(el('p','','如果此浏览器未启用 PDF 阅读器或预览为空，请在新标签页打开，或下载后查看。'));}
      }else{view.append(el('p','',kind==='office'?'此办公文件暂不支持在线预览，请下载后打开。':'此格式暂不支持在线预览，请下载后打开。'));}
    }catch{if(!ctl.signal.aborted)view.replaceChildren(el('p','','无法读取预览。请重试，或下载文件后打开。'));}
  }
  window.roomFiles={init,select,sync,has:id=>queue(String(id||'')).length>0,hasPending:()=>[...queues.values()].some(q=>q.length>0),send,sendBundle,selectionKey,card,preview};
})();
