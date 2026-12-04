import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {profileFor,dispatchTool,runSession,toolAccess} from './agent-runtime.mjs';
import {requestedFormats,createArtifact,publishArtifact} from './artifact-factory.mjs';
import {nativeItemEvents} from './codex-runner.mjs';
import {verifyTextThread} from './codex-text.mjs';

for(const [name,options] of [['neon',{}],['hydrogen',{}],['carbon',{}],['codex',{}],['friend',{remote:true,model:'local-provider'}],['friend-codex',{remote:true,native:true}]]){
  test(name+' runs the shared session policy and checks exactly the returned excerpt',async()=>{
    const profile=profileFor(name,options),events=[],text='one\ntwo';
    assert.ok(profile.persona);assert.equal(toolAccess(profile,'native.execute','host'),false);
    let n=0;const answer=await runSession({profile,prompt:'check',scope:{overview:'test',read:async key=>{assert.equal(key,'repo/example.txt');return text;}},emit:e=>events.push(e),generate:async prompt=>{
      if(!n++)return '{"tool":"workspace.check","arguments":{"key":"repo/example.txt"},"commentary":"核对行数"}';
      assert.ok(prompt.includes(createHash('sha256').update(text).digest('hex')));return 'two lines';}});
    assert.equal(answer,'two lines');
    const tool=events.filter(e=>e.callId);assert.deepEqual(tool.map(e=>e.type),['tool.start','command','file.read','tool.end']);
    assert.equal(new Set(tool.map(e=>e.callId)).size,1);assert.equal(tool.at(-1).outcome,'ok');assert.ok(tool.every(e=>e.path==='repo/example.txt'));
  });
}
test('denied or failed tools have a terminal error and never fabricate a successful read',async()=>{
  const events=[],profile=profileFor('neon');let count=0;
  await runSession({profile,prompt:'read',scope:{overview:'empty',read:async()=>{throw Error('never log model/private content');}},emit:e=>events.push(e),
    generate:async()=>++count===1?'{"room_read":"../neighbor.txt"}':'unavailable'});
  assert.deepEqual(events.filter(e=>e.callId).map(e=>[e.type,e.outcome]),[['tool.start','running'],['tool.end','error']]);
  assert.doesNotMatch(JSON.stringify(events),/neighbor|private/);
  for(const tool of ['native.execute','artifact.create','__proto__','shell']){
    assert.throws(()=>dispatchTool({profile,tool,invoke:()=>assert.fail('must not execute')}),/权限/);
  }
});
test('only host commits artifacts, after complete answers, in execute mode',()=>{
  const execute=profileFor('codex'),plan=profileFor('friend',{remote:true,mode:'plan'}),events=[];
  assert.deepEqual(requestedFormats('请生成 Markdown 文件'),['md']);assert.deepEqual(requestedFormats('不要输出 Markdown 文件'),[]);
  assert.deepEqual(requestedFormats('create a Word document'),['docx']);
  const make=()=>createArtifact('md','# title\nbody','');
  assert.equal(make().bytes.toString(),'# title\nbody\n');
  assert.throws(()=>publishArtifact({profile:plan,make,emit:()=>{},publish:()=>assert.fail()}),/权限/);
  publishArtifact({profile:execute,make,emit:e=>events.push(e),publish:()=>({id:'verified-file-id'})});
  assert.deepEqual(events.map(e=>e.type),['tool.start','file.write','artifact','tool.end']);
  assert.equal(events[2].fileId,'verified-file-id');assert.equal(new Set(events.map(e=>e.callId)).size,1);
});
test('native CLI lifecycle exposes correlators and real terminal status while omitting raw arguments and output',()=>{
  const item={id:'a',type:'command_execution',command:'PRIVATE_RAW_ARGUMENT',aggregated_output:'PRIVATE_RESULT',exit_code:2,status:'completed'};
  const runId='fixture',start=nativeItemEvents({type:'item.started',item},{runId}),end=nativeItemEvents({type:'item.completed',item},{runId});
  assert.deepEqual([...start,...end].map(e=>[e.type,e.outcome]),[['tool.start','running'],['command','error'],['tool.end','error']]);
  assert.equal(start[0].callId,end[0].callId);assert.doesNotMatch(JSON.stringify(end),/PRIVATE/);
});
test('Codex will not start a turn with missing environment state, approvals or active integrations',async()=>{
  const profile=profileFor('codex'),opts={};
  assert.equal(profile.permissions.includes('native.execute'),false);
  const thread=(environments,approvalPolicy='never')=>({thread:{id:'id',environments},approvalPolicy});
  const disabled={runtimeStatus:'disabled',tools:{},resources:[],resourceTemplates:[]};
  async function open(response,servers){
    const methods=[];const id=await verifyTextThread(async(method,params)=>{
      methods.push(method);
      if(method==='thread/start'){assert.deepEqual(params.environments,[]);assert.deepEqual(params.dynamicTools,[]);return response;}
      assert.equal(method,'mcpServerStatus/list');return servers;
    },opts);assert.equal(id,'id');assert.equal(methods.includes('turn/start'),false);
  }
  await open(thread([]),{data:[disabled]});
  for(const [t,s] of [[thread(null),{data:[]}],[thread(['host']),{data:[]}],[thread([],'on-request'),{data:[]}],[thread([]),{data:[{...disabled,runtimeStatus:'unknown'}]}],[thread([]),{data:[{...disabled,tools:{run:{}}}]}],[thread([]),{data:[],nextCursor:'more'}]])await assert.rejects(()=>open(t,s),/无法核实/);
});
const badToolReply='{"room_list":"repo"}'+'extraneous model-channel text';
test('a mixed tool response is corrected before use and never becomes a delivery',async()=>{
  let n=0,reads=0;const events=[];
  const final=await runSession({profile:profileFor('hydrogen'),prompt:'build report',formats:['docx'],
    scope:{overview:'synthetic workspace',list:key=>{assert.equal(key,'repo');reads++;return 'repo/expected-file.md';}},
    emit:e=>events.push(e),generate:async p=>{n++;
      assert.ok(!p.includes('extraneous model-channel text'));
      if(n===1)return badToolReply;
      if(n===2){assert.match(p,/重新|重试/);return '{"room_list":"repo"}';}
      assert.match(p,/repo\/expected-file.md/);return 'The expected file was found.';}});
  assert.equal(final,'The expected file was found.');assert.equal(n,3);assert.equal(reads,1);
  assert.ok(events.some(e=>e.type==='status'&&/格式/.test(e.label)));
  assert.ok(!JSON.stringify(events).includes('extraneous model-channel text'));
});
test('unrecoverable or incomplete tool frames fail closed after one corrective request',async()=>{
  for(const raw of [badToolReply,'{"tool":"workspace.read","arguments":','```json\n{"room_read":"inputs/sample.txt"}\n```\nextra','【回复已截断】模型已达到输出上限，以下是已生成的部分。\n\n'+badToolReply]){
    let n=0;await assert.rejects(()=>runSession({profile:profileFor('friend',{remote:true}),prompt:'task',scope:{overview:'fixture'},generate:async()=>{n++;return raw;}}),/工具|格式/);
    assert.ok(n>=1&&n<=2);
  }
});
test('a normal answer may document a tool in Markdown and may contain ordinary JSON',async()=>{
  for(const msg of ['# Protocol\n\nExample: {"room_list":"repo"}.','{"tool":"lathe","speed":500}','{"version":2,"steps":["read","write"]}','```json\n{"version":2}\n```']){
    assert.equal(await runSession({profile:profileFor('hydrogen'),prompt:'write',generate:async()=>msg}),msg);
  }
});
