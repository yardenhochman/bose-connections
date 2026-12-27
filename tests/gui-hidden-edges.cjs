// Edge cases of the hidden / shown-again dashboard (web/app.js follow). Headless; every request is served here.
const {chromium}=require('playwright-core');const path=require('path'),fs=require('fs');
const web=path.resolve(__dirname,'../web');const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let failed=0;const check=(ok,t)=>{console.log((ok?'ok   ':'FAIL ')+t);if(!ok)failed++;};
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox']});
 async function open(){
  const s={age:5,seq:1,held:[],gets:0,open:0,max:0,overview:0,drop:0};
  const snap=()=>({seq:s.seq,boot:'b1',now:Date.now()/1000,headset:{reachable:true,read_age:s.age,controllers:[]},slots:[{state:'free'},{state:'free'}],devices:[],audio:null,operation:null});
  const page=await browser.newPage();
  await page.route('**/*',async r=>{const u=new URL(r.request().url());const p=u.pathname;
   if(p==='/api/overview'){s.overview++;return r.fulfill({json:{devices:[]}});}
   if(p==='/api/cached')return r.fulfill({json:{devices:[]}});
   if(p==='/api/state'){s.gets++;s.max=Math.max(s.max,++s.open);
    if(u.searchParams.has('after'))await new Promise(done=>s.held.push(done));
    s.open--;if(s.drop){s.drop--;return r.abort('connectionreset');}return r.fulfill({json:snap()});}
   const f=path.join(web,p==='/'?'index.html':p);if(!fs.existsSync(f))return r.fulfill({status:404,body:''});
   return r.fulfill({body:fs.readFileSync(f),contentType:{'.html':'text/html','.js':'text/javascript','.css':'text/css'}[path.extname(f)]||'application/octet-stream'});});
  await page.addInitScript(()=>{window.__vis=0;const a=document.addEventListener.bind(document),d=document.removeEventListener.bind(document);
   document.addEventListener=(t,...x)=>{if(t==='visibilitychange')window.__vis++;return a(t,...x);};document.removeEventListener=(t,...x)=>{if(t==='visibilitychange')window.__vis--;return d(t,...x);};});
  await page.goto('http://bose.test/');await sleep(500);
  const hide=v=>page.evaluate(v=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>v});document.dispatchEvent(new Event('visibilitychange'));},v);
  const release=async()=>{s.held.splice(0).forEach(f=>f());await sleep(150);};
  return {s,page,hide,release};
 }
 {const {s,page,hide,release}=await open();s.age=90;s.seq=2;await release();const n=s.overview;
  await hide(true);await sleep(100);await hide(false);await sleep(500);
  check(s.overview===n+1,'reappear on a 90 s old read during the in-flight long-poll asks for one read, got '+(s.overview-n));await page.close();}
 {const {s,page,hide,release}=await open();await hide(true);await release();s.age=90;s.seq=2;const n=s.overview;s.drop=1;
  await hide(false);await sleep(2000);
  check(s.overview===n+1,'reappear while the first fetch fails still asks for the read once back, got '+(s.overview-n));await page.close();}
 {const {s,page,hide,release}=await open();for(let i=0;i<10;i++){await hide(true);await release();await hide(false);await sleep(80);}
  await hide(true);await release();const g=s.gets;await sleep(300);
  check(s.gets===g&&s.max===1,'10 hide/show rounds: one follow loop, no polling hidden (max open '+s.max+')');
  check(await page.evaluate(()=>window.__vis)===2,'the page listener and one for the pause: '+await page.evaluate(()=>window.__vis));
  for(let i=0;i<10;i++){await hide(false);await hide(true);}await sleep(300);await release();
  check(s.max===1,'synchronous toggles keep one loop (max open '+s.max+')');await page.close();}
 await browser.close();process.exit(failed?1:0);
})();
