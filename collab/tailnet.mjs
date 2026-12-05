import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// Bind a concrete local WireGuard interface address, never a wildcard.
const ip=process.argv[2];
const assigned=Object.entries(os.networkInterfaces()).some(([name,addresses])=>
  /tailscale/i.test(name)&&(addresses||[]).some(a=>a.address===ip&&a.family==='IPv4'));
if(!assigned||!/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(ip))throw Error('未找到对应的 Tailscale IPv4 网卡');
const root=path.dirname(fileURLToPath(import.meta.url));
http.createServer((req,res)=>{
  // Service-to-service inference is local. Expose only the collaboration UI and worker API.
  if(req.url.startsWith('/v1/')){res.writeHead(404);res.end();return;}
  const headers={...req.headers};
  for(const key of Object.keys(headers))if(key.startsWith('x-forwarded-')||key==='forwarded')delete headers[key];
  const upstream=http.request({host:'127.0.0.1',port:8787,method:req.method,path:req.url,headers},reply=>{
    res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);
  });
  upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
  res.on('close',()=>upstream.destroy());req.pipe(upstream);
}).listen(8787,ip,()=>{
  fs.writeFileSync(path.join(root,'data','invite-base.txt'),'http://'+ip+':8787');
  console.log('Tailnet room ready on '+ip+':8787');
});
