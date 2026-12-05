// Stage only a reviewed source allowlist, in an independent clean clone of the intended main.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
const src=path.dirname(fileURLToPath(import.meta.url)),repo=fs.realpathSync(process.argv[2]||'.');
const fail=s=>{throw Error(s);};
const git=(...args)=>execFileSync('git',['-c','core.hooksPath='+path.join(repo,'.git','release-no-hooks'),'-c','core.autocrlf=false','-C',repo,...args],{encoding:'utf8',windowsHide:true}).trimEnd();
const target='https://github.com/wolf359-ncc-1701/evtol';
const rel=(base,p)=>path.relative(base,p);
if(!fs.lstatSync(path.join(repo,'.git')).isDirectory()||path.resolve(git('rev-parse','--show-toplevel'))!==repo||!rel(src,repo).startsWith('..')||!rel(repo,src).startsWith('..'))fail('Use a separate repository clone.');
if(git('remote','get-url','origin').toLowerCase().replace(/\.git\/?$/,'')!==target||git('branch','--show-current')!=='main')fail('Unexpected release destination.');
if(git('status','--porcelain=v1','--untracked-files=normal'))fail('Release checkout must be clean.');
const version=JSON.parse(fs.readFileSync(path.join(src,'release.json'),'utf8')).version;
if(!/^\d{4}\.\d{2}\.\d{2}\.\d+$/.test(version))fail('Invalid release version.');
const names=JSON.parse(fs.readFileSync(path.join(src,'release-files.json'),'utf8'));
if(!Array.isArray(names)||new Set(names).size!==names.length||!names.includes('release-files.json')||!names.includes('release.json'))fail('Invalid source list.');
const safe=p=>typeof p==='string'&&!/[\\:\x00-\x1f]/.test(p)&&!p.split('/').some(x=>!x||['.','..','data','node_modules','__pycache__'].includes(x.toLowerCase())||x.startsWith('.')&&x!=='.gitignore')&&!/\.(?:log|sqlite.*|db|key|pem|zip|png|env|exe|bin)$/i.test(p)&&(/\.(?:mjs|js|json|ps1|cmd|py|md|html|css)$/i.test(p)||p==='.gitignore');
const files=new Map();
for(const p of names){
  if(!safe(p))fail('Forbidden source entry: '+p);
  const file=path.resolve(src,p),s=fs.lstatSync(file);
  if(fs.realpathSync(file)!==file||!s.isFile()||s.nlink!==1||s.size>2*1024*1024)fail('Unexpected file: '+p);
  const bytes=fs.readFileSync(file);
  if(bytes.includes(0)||/(?:sk-[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{30,}|-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----|https?:\/\/[^\s/@]+:[^\s/@]+@)/.test(bytes.toString('utf8')))fail('Potential credential in: '+p);
  files.set(p,bytes);
}
const dest=path.join(repo,'collab');
if(fs.existsSync(dest)&&fs.realpathSync(dest)!==dest)fail('Release directory is linked.');
for(const p of files.keys()){
  const file=path.join(dest,p);let current=repo;
  for(const part of ['collab',...p.split('/')]){current=path.join(current,part);if(fs.existsSync(current)&&fs.realpathSync(current)!==current)fail('Linked destination: '+p);}
  if(fs.existsSync(file)&&(!fs.lstatSync(file).isFile()||fs.lstatSync(file).nlink!==1))fail('Unexpected destination: '+p);
}
// Only remove previously manifest-owned files that were deliberately dropped by this release.
const prior=path.join(dest,'release-files.json');
if(fs.existsSync(prior))for(const p of JSON.parse(fs.readFileSync(prior,'utf8'))){
  if(files.has(p))continue;if(!safe(p))fail('Invalid prior manifest.');
  const f=path.join(dest,p);if(fs.existsSync(f)){if(fs.realpathSync(f)!==f||!fs.lstatSync(f).isFile())fail('Unexpected stale path.');git('rm','--','collab/'+p);}
}
for(const [p,bytes] of files){const f=path.join(dest,p);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,bytes);}
git('add','--sparse','--',...names.map(p=>'collab/'+p));
for(const p of git('diff','--cached','--name-only','-z').split('\0').filter(Boolean))if(!p.startsWith('collab/'))fail('Unexpected staged file.');
const tag='collab-v'+version;
console.log('Staged '+files.size+' reviewed paths for '+tag+'. Review the staged change before committing.');
