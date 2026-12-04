import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';

test('human mention, quoted worker input, agent response, recall and release in an isolated room',{timeout:20000},async()=>{
  const data=await mkdtemp(join(tmpdir(),'room-quote-')),probe=createServer().listen(0,'127.0.0.1');
  await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
  assert.notEqual(port,8787);
  const base='http://127.0.0.1:'+port,child=spawn(process.execPath,[fileURLToPath(new URL('./server.mjs',import.meta.url))],{env:{...process.env,PORT:String(port),COLLAB_DATA:data},stdio:'ignore',windowsHide:true});
  const ended=once(child,'exit');
  try{
    let ok=false;for(let i=0;!ok&&i<60;i++){ok=await fetch(base+'/health').then(r=>r.ok,()=>false);if(!ok)await pause(70);}assert.ok(ok);
    const owner=(await readFile(join(data,'owner.key'),'utf8')).trim();
    async function api(token,route,payload){const r=await fetch(base+'/api/'+route,{method:payload?'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:payload?JSON.stringify(payload):undefined});assert.equal(r.status,200,route);return r.json();}
    const member=(await api(owner,'invite',{name:'Éve',role:'member'})).token;
    const worker=(await api(owner,'invite',{name:'synth',role:'worker',member:'Éve'})).token;
    const first=await api(owner,'messages',{text:'@Éve 请核对尺寸',thread:'general',nonce:'first'});assert.equal(first.job,null);
    const ask=await api(member,'messages',{text:'@synth 使用引用中的说明',thread:'general',nonce:'ask',replyTo:first.id});assert.ok(ask.job);
    const task=(await api(worker,'worker/claim',{})).task;assert.equal(task.id,ask.job);assert.match(task.instruction,/请核对尺寸/);
    await api(worker,'worker/finish',{id:task.id,text:'已核对。'});
    const state=await api(member,'state');assert.ok(state.release.changes.length);assert.equal(state.tasks.length,1);
    const reply=state.messages.find(m=>m.author==='synth');assert.equal(reply.replyTo,ask.id);
    assert.equal(state.messages.find(m=>m.id===ask.id).replyTo,first.id);
    await api(member,'withdraw',{id:ask.id});
    const after=await api(owner,'state');assert.ok(after.messages.find(m=>m.id===ask.id).withdrawn);
    assert.equal(after.messages.find(m=>m.id===reply.id).text,'已核对。');assert.equal(after.tasks[0].status,'done');
  }finally{if(child.exitCode===null&&child.signalCode===null)child.kill();await ended;await rm(data,{recursive:true,force:true,maxRetries:3});}
});
