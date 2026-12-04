import {setTimeout as sleep} from 'node:timers/promises';
import {db,one,message} from './store.mjs';
import {queue,cancel} from './jobs.mjs';

const model='project-codex',active=new Set(['approval','queued','running']);
const invalid=(param,message)=>{throw Object.assign(new Error(message),{status:400,param});};
function keys(value,allowed,at=''){
  if(!value||typeof value!=='object'||Array.isArray(value))invalid(at||null,'Expected a JSON object.');
  for(const name of Object.keys(value))if(!allowed.includes(name))invalid(at?at+'.'+name:name,'Unsupported parameter.');
}
const string=(x,at)=>typeof x==='string'?x:invalid(at,'Expected a string.');
function itemText(item,i){
  const at='input['+i+']';
  keys(item,['type','role','content'],at);
  if('type' in item&&item.type!=='message')invalid(at+'.type','Only message items are supported.');
  if(!['user','assistant','system','developer'].includes(item.role))invalid(at+'.role','Unsupported message role.');
  let text=item.content;
  if(Array.isArray(text)){
    if(!text.length||text.length>64)invalid(at+'.content','Expected 1 to 64 input_text parts.');
    text=text.map((p,j)=>{
      const key=at+'.content['+j+']';
      if(p?.type!=='input_text')invalid(key+'.type','Only input_text parts are supported.');
      keys(p,['type','text'],key);return string(p.text,key+'.text');
    }).join('');
  }
  if(!string(text,at+'.content').trim())invalid(at+'.content','Message must contain text.');
  return item.role+' › '+text;
}
function parse(v){
  keys(v,['model','input','instructions','stream','store','reasoning','text','tools','tool_choice','parallel_tool_calls','background','include']);
  if(v.model!==model)invalid('model','Expected project-codex.');
  if('stream' in v&&typeof v.stream!=='boolean')invalid('stream','Expected a boolean.');
  for(const k of ['store','parallel_tool_calls','background'])if(k in v&&v[k]!==false)invalid(k,'Only false is supported.');
  for(const k of ['tools','include'])if(k in v&&(!Array.isArray(v[k])||v[k].length))invalid(k,'Only an empty array is supported.');
  if('tool_choice' in v&&!['auto','none'].includes(v.tool_choice))invalid('tool_choice','Only auto or none with no API tools is supported.');
  if('reasoning' in v){
    keys(v.reasoning,['summary'],'reasoning');
    if('summary' in v.reasoning&&v.reasoning.summary!=='auto')invalid('reasoning.summary','Only auto is supported.');
  }
  if('text' in v){
    keys(v.text,['format'],'text');
    if('format' in v.text){
      keys(v.text.format,['type'],'text.format');
      if(v.text.format.type!=='text')invalid('text.format.type','Only plain text is supported.');
    }
  }
  let input=v.input;
  if(Array.isArray(input)){
    if(!input.length||input.length>20)invalid('input','Expected 1 to 20 messages.');
    input=input.map(itemText).join('\n');
  }
  if(!string(input,'input').trim())invalid('input','Input must contain text.');
  const instructions='instructions' in v?string(v.instructions,'instructions'):null;
  const prompt=(instructions?'instructions › '+instructions+'\n':'')+input;
  if(Buffer.byteLength(prompt)>24000)invalid('input','Input and instructions together must fit 24000 UTF-8 bytes.');
  return {prompt,instructions,stream:v.stream===true,summary:v.reasoning?.summary||null,choice:v.tool_choice||'none'};
}
function enqueue(owner,prompt){
  db.exec('SAVEPOINT bridge_submit');
  try{
    const source=message('general',owner,prompt);
    const job=queue('general','codex',owner,prompt,null,source);
    db.exec('RELEASE bridge_submit');return job;
  }catch(e){
    db.exec('ROLLBACK TO bridge_submit; RELEASE bridge_submit');
    if(e.message==='任务队列已满')throw Object.assign(new Error('The project task queue is full.'),{status:429});
    throw e;
  }
}
function json(res,status,value){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));
}
const seconds=()=>Math.floor(Date.now()/1000);
const part=text=>({type:'output_text',text,annotations:[],logprobs:[]});
function output(job,result,summary){
  const items=[];
  if(summary&&result.summary)items.push({id:'rs_'+job,type:'reasoning',status:'completed',summary:[{type:'summary_text',text:result.summary}]});
  items.push({id:'msg_'+job,type:'message',role:'assistant',status:'completed',content:[part(result.text)]});
  return items;
}
function streamItems(send,items){
  for(const [output_index,item] of items.entries()){
    const ref={item_id:item.id,output_index};
    if(item.type==='reasoning'){
      const part=item.summary[0],loc={...ref,summary_index:0};
      send('output_item.added',{output_index,item:{...item,status:'in_progress',summary:[]}});
      send('reasoning_summary_part.added',{...loc,part:{...part,text:''}});
      send('reasoning_summary_text.delta',{...loc,delta:part.text});
      send('reasoning_summary_text.done',{...loc,text:part.text});
      send('reasoning_summary_part.done',{...loc,part});
    }else{
      const part=item.content[0],loc={...ref,content_index:0};
      send('output_item.added',{output_index,item:{...item,status:'in_progress',content:[]}});
      send('content_part.added',{...loc,part:{...part,text:''}});
      send('output_text.delta',{...loc,delta:part.text,logprobs:[]});
      send('output_text.done',{...loc,text:part.text,logprobs:[]});
      send('content_part.done',{...loc,part});
    }
    send('output_item.done',{output_index,item});
  }
}
export async function bridgeResponse(req,res,me,readJSON){
  let spec,job;
  try{
    spec=parse(await readJSON(req));
    if(res.destroyed||req.aborted)return;
    job=enqueue(me.name,spec.prompt);
  }catch(e){
    if(res.destroyed)return;
    const status=e.status||500;
    return json(res,status,{error:{message:status===500?'Could not submit room task.':e.message,
      type:status===429?'rate_limit_error':status>=500?'server_error':'invalid_request_error',param:e.param??null,code:null}});
  }
  const response={id:'resp_'+job,object:'response',created_at:seconds(),completed_at:null,status:'in_progress',
    model,error:null,incomplete_details:null,instructions:spec.instructions,output:[],reasoning:{summary:spec.summary,effort:null},
    parallel_tool_calls:false,tools:[],tool_choice:spec.choice,previous_response_id:null,max_output_tokens:null,
    text:{format:{type:'text'}},truncation:'disabled',store:false,background:false,metadata:{},temperature:null,top_p:null,usage:null};
  let sequence=0;
  const send=(name,value)=>{
    const type='response.'+name;
    res.write('event: '+type+'\ndata: '+JSON.stringify({type,sequence_number:sequence++,...value})+'\n\n');
  };
  const terminate=(status,detail)=>{
    response.status=status;
    if(status==='completed')response.completed_at=seconds();
    else response.error={code:'server_error',message:detail};
    if(spec.stream){send(status,{response});res.end();}
    else json(res,200,response);
  };
  const ctl=new AbortController();
  const disconnect=()=>{ctl.abort();if(!res.writableEnded)cancel(job);};
  res.once('close',disconnect);
  try{
    if(spec.stream){
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache','X-Accel-Buffering':'no'});
      send('created',{response});send('in_progress',{response});
    }
    const deadline=Date.now()+420000;let heartbeat=Date.now()+15000;
    while(!res.destroyed){
      const state=one('SELECT status FROM tasks WHERE id=?',job)?.status;
      if(!active.has(state)){
        if(state==='done'){
          // Nonces are only unique per author. Match the expected result, not arbitrary room messages.
          const result=one(`SELECT m.text,s.summary FROM messages m LEFT JOIN room_result_summary s ON s.message=m.id
            WHERE m.author='codex' AND m.thread='general' AND m.kind='result' AND m.nonce=?`,'job:'+job);
          if(result?.text){
            response.output=output(job,result,spec.summary);
            if(spec.stream)streamItems(send,response.output);
            return terminate('completed');
          }
        }
        const errors={cancelled:'Room task was cancelled.',interrupted:'Room task was interrupted.'};
        return terminate('failed',errors[state]||'Room task did not produce a final answer.');
      }
      if(Date.now()>=deadline){cancel(job);return terminate('failed','Room task timed out waiting for approval or completion.');}
      if(spec.stream&&Date.now()>=heartbeat){res.write(': keep-alive\n\n');heartbeat=Date.now()+15000;}
      await sleep(500,undefined,{signal:ctl.signal});
    }
  }catch(e){
    if(ctl.signal.aborted||res.destroyed)return;
    cancel(job);terminate('failed','Room task could not be read.');
  }finally{res.off('close',disconnect);}
}
