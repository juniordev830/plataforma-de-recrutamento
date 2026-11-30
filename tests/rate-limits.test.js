const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync,readFileSync}=require('node:fs');
const {tmpdir}=require('node:os');
const path=require('node:path');
const express=require('express');
const {once}=require('node:events');
const {createRateStore,createLimiter,normalizeIP}=require('../rate-limits');

async function setup(t) {
 const dir=mkdtempSync(path.join(tmpdir(),'quotas-'));const filename=path.join(dir,'limits.db');
 const stores=[createRateStore(filename,'test-only-shared-secret'),createRateStore(filename,'test-only-shared-secret')];
 await Promise.all(stores.map(s=>s.ready));
 t.after(async()=>{await Promise.all(stores.map(s=>s.close()));rmSync(dir,{recursive:true,force:true});});
 return {stores,filename};
}
test('cota atômica compartilhada entre conexões sob 200 requisições concorrentes',async t=>{
 const {stores,filename}=await setup(t);
 const results=await Promise.all(Array.from({length:200},(_,i)=>stores[i%2].consume('load','192.0.2.1',50,60000)));
 assert.equal(results.filter(x=>x.allowed).length,50);
 assert.ok(!readFileSync(filename).includes(Buffer.from('192.0.2.1')));
});
test('contas, IPs e escopos têm cotas separadas',async t=>{
 const {stores:[store]}=await setup(t);
 assert.equal((await store.consume('login','alice',1,60000)).allowed,true);
 assert.equal((await store.consume('login','alice',1,60000)).allowed,false);
 assert.equal((await store.consume('login','bob',1,60000)).allowed,true);
 assert.equal((await store.consume('register','alice',1,60000)).allowed,true);
});
test('expiração libera a cota sem reiniciar o processo',async t=>{
 const dir=mkdtempSync(path.join(tmpdir(),'quota-clock-'));let now=1000;
 const store=createRateStore(path.join(dir,'clock.db'),'test-secret',{now:()=>now});
 t.after(async()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 assert.equal((await store.consume('login','ip',1,10000)).allowed,true);
 assert.equal((await store.consume('login','ip',1,10000)).allowed,false);
 now=10000;assert.equal((await store.consume('login','ip',1,10000)).allowed,true);
});
test('HTTP 429 informa cota e cabeçalhos forjados não trocam IP',async t=>{
 const {stores:[store]}=await setup(t);const app=express();
 app.get('/limited',createLimiter(store,'http',2,60000),(_,res)=>res.json({ok:true}));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));
 const url='http://127.0.0.1:'+server.address().port+'/limited';
 for(let i=0;i<3;i++){
  const res=await fetch(url,{headers:{'X-Forwarded-For':'192.0.2.'+i}});
  assert.equal(res.status,i<2?200:429);assert.equal(res.headers.get('RateLimit-Limit'),'2');
  if(i===2){assert.equal(res.headers.get('RateLimit-Remaining'),'0');assert.ok(Number(res.headers.get('Retry-After'))>0);}
 }
});
test('armazenamento indisponível falha fechado em HTTP 503',async()=>{
 const store={consume:async()=>{throw new Error('private database path');}};
 const app=express();app.get('/',createLimiter(store,'fail',1,1000),(_,res)=>res.sendStatus(200));
 const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 try{const res=await fetch('http://127.0.0.1:'+server.address().port);assert.equal(res.status,503);assert.ok(!(await res.text()).includes('private'));}
 finally{await new Promise(r=>server.close(r));}
});
test('IPv6 agrupa prefixo 64 e IPv4 mapeado conserva identidade',()=>{
 assert.equal(normalizeIP('2001:db8:0:1::1'),normalizeIP('2001:db8:0:1::2'));
 assert.equal(normalizeIP('::ffff:192.0.2.1'),'192.0.2.1');
 assert.notEqual(normalizeIP('2001:db8:0:1::1'),normalizeIP('2001:db8:0:2::1'));
});
