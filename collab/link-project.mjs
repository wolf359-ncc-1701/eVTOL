import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

// Local owner operation. In particular, chat messages cannot select an arbitrary host path.
const [thread,source]=process.argv.slice(2);
if(!thread||!source||!path.isAbsolute(source))throw Error('用法：node link-project.mjs 讨论ID 本机Git仓库绝对路径');
const data=path.resolve(process.env.COLLAB_DATA||path.join(path.dirname(fileURLToPath(import.meta.url)),'data'));
const db=new DatabaseSync(path.join(data,'room.sqlite'),{readOnly:true});
try{
  if(!db.prepare('SELECT id FROM threads WHERE id=?').get(thread))throw Error('讨论不存在');
  const busy=db.prepare("SELECT id FROM tasks WHERE thread=? AND status IN ('running','queued','approval')").get(thread);
  if(busy)throw Error('请在当前讨论任务完成后接入仓库');
}finally{db.close();}
const repo=realpathSync(source);
const git=(args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',windowsHide:true}).trim();
const revision=git(['rev-parse','--verify','HEAD^{commit}']);
const parent=path.join(data,'projects',thread),target=path.join(parent,'repo');
if(existsSync(target))throw Error('该讨论已经有 repo 目录');
mkdirSync(parent,{recursive:true});
const branch='codex/room-'+thread;
git(['-c','core.hooksPath=NUL','worktree','add','-b',branch,target,revision]);
console.log(JSON.stringify({thread,branch,revision,worktree:target},null,2));
