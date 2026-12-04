import {wantsWord,makeWordDelivery} from './word-delivery.mjs';
import {publicAnswer} from './public-answer.mjs';
import {dispatchTool} from './agent-runtime.mjs';
const formats={
  docx:{wanted:wantsWord,make:makeWordDelivery},
  md:{wanted:s=>String(s).normalize('NFKC').split(/[\n。！？!?；;，,]/).some(c=>
    !/(?:不要|无需|不用|不必|如何|怎样|怎么|do not|don't|without|how (?:to|can|do))/i.test(c)&&
    /(?:生成|导出|交付|保存|存为|制作|创建|写成|提供|输出)(?:为|一份|一个|可下载的|可编辑的|的|成|\s){0,12}(?:markdown\s*(?:文档|文件|附件)|[\w.-]*\.md\b)|\b(?:create|generate|deliver|save|export|provide|write)\s+(?:(?:as|to|a|an|the|downloadable|editable)\s+)*(?:markdown\s+(?:file|document|attachment)|[\w.-]*\.md\b)/i.test(c)),
    make:text=>{const clean=publicAnswer(text).trim();if(!clean||clean.startsWith('【回复已截断】'))throw Error('没有可导出的完整正文。');return {name:'交付文档.md',bytes:Buffer.from(clean+'\n')};}}
};
export const requestedFormats=instruction=>Object.keys(formats).filter(k=>formats[k].wanted(instruction));
export function publishArtifact({profile,emit,publish,make}){
  return dispatchTool({profile,origin:'host',tool:'artifact.create',emit,invoke:meta=>{
    const doc=make(),file=publish(doc);
    emit({...meta,type:'file.write',label:'已写入 '+doc.name,outcome:'ok',path:doc.name});
    emit({...meta,type:'artifact',label:'已交付 '+doc.name,outcome:'ok',path:doc.name,fileId:file.id});
    return file;
  }});
}
export const createArtifact=(format,text,instruction)=>formats[format].make(text,instruction);
