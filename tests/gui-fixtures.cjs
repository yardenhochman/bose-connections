const {chromium}=require('playwright-core');
const path=require('path'),fs=require('fs');
const artifacts=path.resolve(process.env.BOSE_ARTIFACTS||path.join(__dirname,'../artifacts'));fs.mkdirSync(artifacts,{recursive:true});
const web=path.resolve(__dirname,'../web'),fonts=path.join(web,'fonts');
const contract=JSON.parse(fs.readFileSync(path.join(__dirname,'switch-contract.json'),'utf8')),M=contract.messages;
const shot=(page,name,full=true)=>page.screenshot({path:path.join(artifacts,name),fullPage:full});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// Wait for something that must happen (a request sent): bounded, so a slow machine is not a failure; never for absence.
const until=async(ok,ms=5000)=>{const end=Date.now()+ms;while(!ok()&&Date.now()<end)await sleep(25);};
function check(ok,text){if(!ok)throw Error(text);}

// Synthetic devices only (public repo).
const DEV={pc:{address:'AA:AA:AA:AA:AA:AA',name:'Desktop PC'},mac:{address:'BB:BB:BB:BB:BB:BB',name:'MacBook Pro'},phone:{address:'CC:CC:CC:CC:CC:CC',name:'Android phone'},tv:{address:'DD:DD:DD:DD:DD:DD',name:'Living room TV'}};
const roles={pc:DEV.pc.address,mac:DEV.mac.address,phone:DEV.phone.address};
function overview(connected,noise={level:7,enabled:true},extra={}){
 return {here:'pc',reachable:true,cached:false,observed:Math.floor(Date.now()/1000),battery:81,noise,roles,
  devices:[DEV.pc,DEV.phone,DEV.mac,DEV.tv].map(d=>({...d,connected:connected.includes(d.address),current:d===DEV.pc})),
  controllers:[{controller:'pc',reachable:true},{controller:'phone',reachable:true},{controller:'mac',reachable:false,checking:true}],...extra};
}

(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox']});
 // Optional: SCREENSHOT_SCALE=2 renders every page at 2x for README images.
 const scale=Number(process.env.SCREENSHOT_SCALE)||1;
 if(scale!==1){const np=browser.newPage.bind(browser);browser.newPage=(o={})=>np({deviceScaleFactor:scale,...o});}
 const page=await browser.newPage({viewport:{width:1280,height:950}});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 let cur=null,overviewCalls=0,overrideHandler=null,switchHandler=null,switchReplied=0;const posts=[],switchPosts=[],rolePosts=[];
 // Scripted replies of the settings, cached-read and cancel endpoints: {status?,json} (cancel may also be 'abort').
 let rolesHandler=async()=>({json:{ok:true}}),cachedHandler=async()=>({json:{devices:[]}}),cancelHandler=async()=>({json:{ok:true}});
 // GET /api/state: null = an older controller (404), so the page keeps its overview polling; else a scripted long-poll.
 let states=null;const stateGets=[],cancels=[];
 // One mutation at a time toward the controller: the most /api/override + /api/switch requests ever open at once.
 let open=0,maxOpen=0;const enter=()=>{open++;maxOpen=Math.max(maxOpen,open);},leave=()=>{open--;};
 // Every page gets the same fixture API; nothing reaches a live controller.
 const wire=async page=>{
  // Without BOSE_URL the page itself comes from this checkout's web/, so no running helper is needed.
  if(!process.env.BOSE_URL)await page.route(u=>!new URL(u).pathname.startsWith('/api/'),r=>{const p=new URL(r.request().url()).pathname,f=path.join(web,p==='/'?'index.html':p);const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'};return f.startsWith(web)&&fs.existsSync(f)&&fs.statSync(f).isFile()?r.fulfill({body:fs.readFileSync(f),contentType:types[path.extname(f)]||'application/octet-stream'}):r.fulfill({status:404,body:''});});
  await page.route('**/fonts/*.woff2',r=>{const f=path.join(fonts,path.basename(new URL(r.request().url()).pathname));return fs.existsSync(f)?r.fulfill({body:fs.readFileSync(f),contentType:'font/woff2'}):r.fulfill({status:404,body:''});});
  await page.route('**/api/cached',async r=>{const x=await cachedHandler();return r.fulfill({status:x.status||200,json:x.json}).catch(()=>{});});
  await page.route('**/api/roles',async r=>{rolePosts.push(r.request().postDataJSON());const x=await rolesHandler();return r.fulfill({status:x.status||200,json:x.json});});
  await page.route('**/api/overview',r=>{overviewCalls++;return r.fulfill({json:cur});});
  await page.route('**/api/override',async r=>{const body=r.request().postDataJSON();posts.push({body,at:Date.now()});enter();try{const res=await overrideHandler(body);return r.fulfill({json:res});}finally{leave();}});
  await page.route(u=>new URL(u).pathname==='/api/state',async r=>{
   if(!states)return r.fulfill({status:404,body:'not found'});
   const q=new URL(r.request().url()).searchParams;const after=q.has('after')?Number(q.get('after')):null;stateGets.push({after,wait:q.get('wait')});
   // As the controller: a poll that names another boot id (a restarted controller counts seq from 0 again) is answered at once.
   const boot=q.get('boot');stateGets[stateGets.length-1].boot=boot;
   if(after!=null&&states.snap.seq<=after&&(boot==null||boot===states.snap.boot))await states.next(Math.min(Number(q.get('wait'))||0,25)*1000);
   if(!states)return r.fulfill({status:404,body:'not found'}).catch(()=>{}); // the state section ended while this poll waited
   if(states.dropped){states.dropped=false;return r.abort('connectionreset').catch(()=>{});} // the controller went away mid-poll
   try{await r.fulfill({json:{...states.snap,now:Date.now()/1000}});}catch(e){}
  });
  await page.route('**/api/switch/cancel',async r=>{cancels.push(r.request().postDataJSON());if(states?.onCancel)states.onCancel();const x=await cancelHandler();return x==='abort'?r.abort('connectionreset'):r.fulfill({status:x.status||200,json:x.json});});
  await page.route(/\/api\/switch(\?wait=1)?$/,async r=>{const body=r.request().postDataJSON();switchPosts.push({body,at:Date.now()});enter();try{const res=await switchHandler(body);switchReplied=Date.now();return r.fulfill({json:res});}finally{leave();}});
 };
 await wire(page);
 const ready=(p=page)=>p.evaluate(()=>document.fonts.ready.then(()=>new Promise(r=>setTimeout(r,400))));
 // No ridge pixel may sit in the caption row of the band.
 const ridgesClear=(p=page)=>p.evaluate(()=>{const c=document.querySelector('#ridges'),cap=document.querySelector('.plot .cap');const rows=Math.ceil((cap.offsetTop+cap.offsetHeight)*c.height/c.clientHeight);const d=c.getContext('2d').getImageData(0,0,c.width,rows).data;for(let i=3;i<d.length;i+=4)if(d[i]>8)return false;return true;});
 // The status line under the title stays on one line, at least 12px above the band caption.
 const headerFits=async(label,p=page)=>{const m=await p.evaluate(()=>{const sub=document.querySelector('.sub'),cap=document.querySelector('.plot .cap span');const lh=parseFloat(getComputedStyle(sub).lineHeight);return {lines:sub.offsetHeight/lh,gap:cap.getBoundingClientRect().top-sub.getBoundingClientRect().bottom,text:sub.textContent};});check(m.lines<1.5&&m.gap>=12,`Header status (${label}) must be one line ≥12px above the caption: ${JSON.stringify(m)}`);};
 const scheme=async(colorScheme)=>{await page.emulateMedia({colorScheme});await ready();};

 // A connect into two empty cups draws the device in one cup (the reply's state settles the cups once)
 cur=overview([]);await page.goto(process.env.BOSE_URL||'http://127.0.0.1:8847');
 overrideHandler=async b=>{cur=overview([b.address]);return {ok:true,verified:true,message:'Connection updated',state:cur};};
 await page.getByRole('button',{name:'Connect MacBook Pro'}).click();
 await page.locator('.cup',{hasText:'MacBook Pro'}).first().waitFor();await sleep(300);
 check(await page.locator('.cup',{hasText:'MacBook Pro'}).count()===1,'A device connected into empty cups is drawn once, not in both cups');
 // Offline headset
 cur={here:'pc',reachable:false,battery:null,roles:{},devices:[],controllers:[]};
 await page.goto(process.env.BOSE_URL||'http://127.0.0.1:8847');
 await page.getByText('Headset unavailable',{exact:true}).waitFor({timeout:20000});
 await ready();await shot(page,'desktop-offline.png');
 check(!await page.locator('#slot-count').isVisible(),'Slot count must hide when the headset is unknown');
 await page.setViewportSize({width:390,height:844});await ready();await shot(page,'phone-offline.png');
 check(!await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),'Mobile horizontal overflow (offline)');

 // Live check found no controller that reaches the headset: last-known slots, reasons per controller
 cur={...overview([DEV.phone.address]),reachable:false,cached:true,checked:Date.now()/1000,observed:Math.floor(Date.now()/1000)-Math.min(3*3600,Math.max(60,Math.floor((Date.now()-new Date().setHours(0,0,0,0))/1000)-60)),
  controllers:[{controller:'pc',reachable:false,link:false,error:'Headset is not connected to this PC'},{controller:'phone',reachable:false,error:'Controller unavailable: ConnectionRefusedError'},{controller:'mac',reachable:false,error:'Controller unavailable: TimeoutError'}]};
 await page.setViewportSize({width:390,height:844});await page.reload();
 await page.getByText('Not reachable · last known',{exact:false}).waitFor();await ready();
 check(!await page.locator('#slot-count').isVisible(),'Slot count must hide when no controller reaches the headset');
 check((await page.locator('#controllers').textContent())==='Controllers: PC not connected · Phone app not running · Mac no answer','Controller reasons: '+await page.locator('#controllers').textContent());
 check(await page.getByText('No controller can reach the headset right now',{exact:false}).isVisible(),'Unreachable explanation missing');
 check(await page.locator('.cup.unknown',{hasText:'Not known'}).count()===1,'Open slot must read unknown after a failed live check');
 check(await page.locator('#devices button:not([disabled])').count()===0,'Last-known state must not offer actions');
 await shot(page,'phone-unreachable.png');
 await page.setViewportSize({width:1280,height:950});

 // Two slots full, light + dark, phone + desktop
 const both=[DEV.pc.address,DEV.phone.address];
 cur=overview(both);await page.reload();
 await page.locator('.cup',{hasText:'Desktop PC'}).waitFor();await page.getByText('Live · just now').waitFor();
 check(await page.locator('.cup').count()===2,'Two slot cups expected');
 check(!await page.locator('#noise-controls').isHidden(),'Noise controls missing');
 check(await page.locator('#noise-level').inputValue()==='7','Noise level mismatch');
 check(await page.locator('#noise-enabled').isChecked(),'ANC switch should be on');
 check(!await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),'Mobile horizontal overflow (connected)');
 check((await page.locator('#slot-count').textContent())==='2 of 2 connected','Header should count occupied slots');
 await headerFits('live 390');await page.setViewportSize({width:360,height:800});await headerFits('live 360');await page.setViewportSize({width:390,height:844});
 await ready();await shot(page,'phone-light.png');
 await page.emulateMedia({colorScheme:'dark'});await ready();await shot(page,'phone-dark.png');
 await page.setViewportSize({width:1280,height:900});await ready();await shot(page,'desktop-dark.png');
 await page.emulateMedia({colorScheme:'light'});await ready();await shot(page,'desktop-light.png');
 check(await page.evaluate(()=>{const a=document.querySelector('.col-main').getBoundingClientRect(),b=document.querySelector('.col-side').getBoundingClientRect();return b.left>=a.right&&a.width>300;}),'Desktop should use two columns');
 check(await page.evaluate(()=>{const p=document.querySelector('#plot').getBoundingClientRect(),a=document.querySelector('.col-main').getBoundingClientRect(),b=document.querySelector('.col-side').getBoundingClientRect();return p.left<=a.left+1&&p.right>=b.right-1&&p.height>=180&&Math.abs(a.top-b.top)<2&&p.bottom<=a.top;}),'Desktop ridge band should span both columns above them, tops aligned');
 check(await page.evaluate(()=>{const s=document.querySelector('.shell'),last=Math.max(document.querySelector('.col-main').getBoundingClientRect().bottom,document.querySelector('.col-side').getBoundingClientRect().bottom);const top=document.querySelector('.top').getBoundingClientRect().top;return innerHeight-last<top+120&&s.scrollHeight<=innerHeight+1;}),'Desktop content should be vertically balanced');
 await page.setViewportSize({width:390,height:844});

 // Slider: rapid input events, one request on release, rendered from the response state
 overrideHandler=async b=>{await sleep(400);cur=overview(both,{level:b.level,enabled:b.enabled});return {ok:true,verified:true,message:'Noise cancellation updated',state:cur};};
 let calls=overviewCalls;posts.length=0;
 await page.locator('#noise-level').evaluate(el=>{for(const v of [6,5,4,3]){el.value=String(v);el.dispatchEvent(new Event('input',{bubbles:true}));}el.dispatchEvent(new Event('change',{bubbles:true}));});
 await page.getByText('Setting level 3…').waitFor({timeout:300});
 await page.getByText('Noise cancellation updated',{exact:true}).waitFor();
 check(posts.length===1&&JSON.stringify(posts[0].body)===JSON.stringify({action:'noise',level:3,enabled:true}),'Slider release must send exactly one request: '+JSON.stringify(posts.map(p=>p.body)));
 check(overviewCalls===calls,'Must render from the override state, not call /api/overview again');
 check((await page.locator('#noise-current').textContent())==='On · level 3 of 10','Noise line did not settle');

 // Coalescing: releases during a write queue only the latest value, ≥250 ms apart
 posts.length=0;
 await page.locator('#noise-level').evaluate(async el=>{const rel=v=>{el.value=String(v);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));};rel(5);await new Promise(r=>setTimeout(r,60));rel(6);await new Promise(r=>setTimeout(r,60));rel(8);});
 await page.waitForFunction(()=>document.querySelector('#noise-current').textContent==='On · level 8 of 10',null,{timeout:5000});
 check(JSON.stringify(posts.map(p=>p.body.level))==='[5,8]','Stale level must be dropped: '+JSON.stringify(posts.map(p=>p.body.level)));
 check(posts[1].at-posts[0].at>=250,'ANC writes must start ≥250 ms apart');

 // Noise response with an empty device list: merge noise/battery only, keep the cups
 overrideHandler=async b=>{await sleep(100);cur=overview(both,{level:b.level,enabled:b.enabled});return {ok:true,verified:true,message:'Noise cancellation updated',state:{...cur,battery:77,devices:[],controllers:[]}};};
 await page.locator('#noise-level').evaluate(el=>{el.value='9';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
 await page.waitForFunction(()=>document.querySelector('#noise-current').textContent==='On · level 9 of 10');
 check((await page.locator('#battery').textContent())==='77%','Battery from a noise response should merge');
 check(await page.locator('.cup',{hasText:'Desktop PC'}).count()===1&&await page.locator('.device',{hasText:'MacBook Pro'}).count()===1,'Empty devices in a noise response must not wipe devices');
 overrideHandler=async b=>{await sleep(400);cur=overview(both,{level:b.level,enabled:b.enabled});return {ok:true,verified:true,message:'Noise cancellation updated',state:cur};};
 await page.locator('#noise-level').evaluate(el=>{el.value='8';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
 await page.waitForFunction(()=>document.querySelector('#noise-current').textContent==='On · level 8 of 10');
 await sleep(300);

 // ANC switch off
 posts.length=0;calls=overviewCalls;
 await page.locator('#noise-enabled').click();
 await page.getByText('Noise cancellation updated',{exact:true}).waitFor();
 await page.waitForFunction(()=>document.querySelector('#noise-current').textContent.startsWith('Off'));
 check(JSON.stringify(posts[0].body)===JSON.stringify({action:'noise',level:8,enabled:false}),'Incorrect ANC off payload '+JSON.stringify(posts[0]?.body));
 check(await page.locator('#noise-level').isDisabled(),'Slider must be disabled while ANC is off');
 check(overviewCalls===calls,'ANC switch should render from state');
 await ready();check(await ridgesClear(),'ANC-off ridges climb into the caption (phone light)');await shot(page,'phone-anc-off-light.png');
 await scheme('dark');check(await ridgesClear(),'ANC-off ridges climb into the caption (phone dark)');await shot(page,'phone-anc-off-dark.png');
 await page.setViewportSize({width:1280,height:900});await ready();check(await ridgesClear(),'ANC-off ridges climb into the caption (desktop dark)');
 await scheme('light');check(await ridgesClear(),'ANC-off ridges climb into the caption (desktop light)');
 await page.setViewportSize({width:390,height:844});await ready();
 await page.locator('#noise-enabled').click();await page.waitForFunction(()=>document.querySelector('#noise-current').textContent==='On · level 8 of 10');

 // A drag that ends without a change must not freeze the readout: pointerup, a cancelled pointer, lost capture, lost focus
 for(const ev of ['pointerup','pointercancel','lostpointercapture','blur']){
  await page.locator('#noise-level').evaluate(el=>{el.value='2';el.dispatchEvent(new Event('input',{bubbles:true}));});
  check((await page.locator('#noise-current').textContent())==='On · level 2 of 10',`${ev}: the drag previews its level`);
  await page.locator('#noise-level').evaluate((el,e)=>el.dispatchEvent(new Event(e)),ev);
  await page.locator('#refresh').click();
  await page.waitForFunction(()=>document.querySelector('#noise-current').textContent==='On · level 8 of 10'&&document.querySelector('#noise-level').value==='8',null,{timeout:3000}).catch(()=>{throw Error(`After ${ev} the noise readout stays frozen on the dragged value`);});
 }

 // Disconnect: pending immediately, then render from state
 overrideHandler=async b=>{await sleep(600);cur=overview([DEV.pc.address],cur.noise);return {ok:true,verified:true,message:'Android phone disconnected',state:cur};};
 calls=overviewCalls;
 await page.getByRole('button',{name:'Disconnect Android phone'}).click();
 await page.locator('.cup.pending .pill.pending',{hasText:'Disconnecting…'}).waitFor({timeout:200});
 await page.getByText('Android phone disconnected').waitFor();
 check(await page.locator('.cup.open',{hasText:'Open slot'}).count()===1,'Freed slot should show Open slot');
 check(overviewCalls===calls,'Disconnect should render from state');

 // Connect into the open slot: pending cup shown at once
 overrideHandler=async b=>{await sleep(900);cur=overview([DEV.pc.address,DEV.mac.address],cur.noise);return {ok:true,verified:true,message:'MacBook Pro connected',state:cur};};
 await page.getByRole('button',{name:'Connect MacBook Pro'}).click();
 await page.locator('.cup.pending .pill.pending',{hasText:'Connecting…'}).waitFor({timeout:200});
 check(await page.locator('.device',{hasText:'MacBook Pro'}).count()===0,'A device pending in a cup must leave the saved list');
 // Was: every other control disabled while one change runs. Now they stay enabled and queue (state-machines.md 6).
 check(await page.getByRole('button',{name:'Disconnect Desktop PC'}).isEnabled()&&await page.locator('#noise-level').isEnabled(),'Other controls stay enabled while a change runs');
 check(await page.locator('.cup.pending .spin').count()===1&&await page.locator('.cup.queued').count()===0,'In flight: one spinning pending cup, nothing queued');
 await shot(page,'phone-pending.png');
 await page.getByText('MacBook Pro connected').waitFor();
 check((await page.locator('.cup').nth(1).textContent()).includes('MacBook Pro'),'MacBook Pro should take slot 2');

 // A refresh sent before a change and answered after it must not undo the change (overview mode; state-machines.md 2)
 {const before=cur;let release;const gate=new Promise(r=>release=r);
  await page.unroute('**/api/overview');await page.route('**/api/overview',async r=>{overviewCalls++;const snap=cur;await gate;return r.fulfill({json:snap});});
  await page.locator('#refresh').click();
  overrideHandler=async()=>{cur=overview([DEV.pc.address],cur.noise);return {ok:true,verified:true,message:'MacBook Pro disconnected',state:cur};};
  await page.getByRole('button',{name:'Disconnect MacBook Pro'}).click();await page.getByText('MacBook Pro disconnected').waitFor();
  release();await page.waitForFunction(()=>!document.querySelector('#refresh').disabled);await sleep(100);
  check(await page.locator('.cup',{hasText:'MacBook Pro'}).count()===0,'A refresh answered after a change must not bring back the old slots');
  await page.unroute('**/api/overview');await page.route('**/api/overview',r=>{overviewCalls++;return r.fulfill({json:cur});});
  cur=before;await page.locator('#refresh').click();await page.getByRole('button',{name:'Disconnect MacBook Pro'}).waitFor();}

 // Failure reverts to the last confirmed state; a response without state falls back to one overview read
 overrideHandler=async()=>{await sleep(200);return {ok:false,verified:false,message:'The headset didn’t confirm the disconnect.'};};
 await page.getByRole('button',{name:'Disconnect MacBook Pro'}).click();
 await page.getByText('The headset didn’t confirm the disconnect.').waitFor();
 check(await page.getByRole('button',{name:'Disconnect MacBook Pro'}).isEnabled(),'Failed disconnect must revert');

 // Both full: Connect turns the cups into Replace targets
 posts.length=0;
 await page.getByRole('button',{name:'Connect Android phone'}).click();
 await page.getByRole('button',{name:'Replace MacBook Pro'}).waitFor();
 check(await page.getByRole('button',{name:/^Replace /}).count()===2,'Both cups should be replace targets');
 check(await page.evaluate(()=>document.querySelector('#choose').getBoundingClientRect().bottom<=document.querySelector('#cups').getBoundingClientRect().top),'Replace prompt should sit above the cups');
 await shot(page,'phone-replace.png');
 await page.getByRole('button',{name:'Cancel',exact:true}).click();
 check(await page.getByRole('button',{name:/^Replace /}).count()===0,'Cancel should restore the cups');
 overrideHandler=async b=>{await sleep(300);cur=overview([DEV.pc.address,DEV.phone.address],cur.noise);return {ok:true,verified:true,message:'Android phone connected'};};
 calls=overviewCalls;
 await page.getByRole('button',{name:'Connect Android phone'}).click();
 await page.getByRole('button',{name:'Replace MacBook Pro'}).click();
 await page.locator('.cup.pending',{hasText:'Replacing MacBook Pro'}).waitFor({timeout:200});
 await page.getByText('Android phone connected').waitFor();
 check(JSON.stringify(posts[0].body)===JSON.stringify({action:'connect',address:DEV.phone.address,replace:DEV.mac.address}),'Incorrect replace payload '+JSON.stringify(posts[0]?.body));
 check(overviewCalls===calls+1,'Response without state should fall back to exactly one overview call');
 check((await page.locator('.cup').nth(1).textContent()).includes('Android phone'),'Replacement should land in the replaced slot');

 // ---- Instant input: taps during a change queue one intent, noise is held, one request at a time (state-machines.md 5-6) ----
 {fs.mkdirSync(path.join(artifacts,'pending'),{recursive:true});
  const pc=DEV.pc.address,ph=DEV.phone.address,mac=DEV.mac.address;
  const apply=b=>{const on=cur.devices.filter(d=>d.connected).map(d=>d.address);
   if(b.action==='noise')cur=overview(on,{level:b.level,enabled:b.enabled});
   else if(b.action==='disconnect')cur=overview(on.filter(a=>a!==b.address),cur.noise);
   else cur=overview([...on.filter(a=>a!==b.replace),b.address],cur.noise);
   return {ok:true,verified:true,message:b.action==='noise'?'Noise cancellation updated':`${Object.values(DEV).find(d=>d.address===b.address).name} ${b.action}ed`,state:cur};};
  const queuedCups=()=>page.locator('.cup.queued').allInnerTexts();
  cur=overview([pc,ph],{level:8,enabled:true});await page.locator('#refresh').click();await page.getByRole('button',{name:'Disconnect Android phone'}).waitFor();
  posts.length=0;maxOpen=0;let fail=null;
  overrideHandler=async b=>{await sleep(b.action==='noise'?300:2500);if(fail&&fail(b))return {ok:false,verified:false,message:'The headset didn’t confirm the disconnect.'};return apply(b);};
  // Latest wins: Disconnect phone runs; Disconnect PC queues; the slider is held; Connect Mac then replaces the queued intent.
  await page.getByRole('button',{name:'Disconnect Android phone'}).click();
  await page.locator('.cup.pending',{hasText:'Disconnecting…'}).waitFor({timeout:200});
  await page.getByRole('button',{name:'Disconnect Desktop PC'}).click();
  await page.locator('.cup.queued',{hasText:'Disconnects next'}).waitFor({timeout:200});
  await page.locator('#noise-level').evaluate(el=>{el.value='4';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
  await page.waitForFunction(()=>document.querySelector('#noise-current').textContent==='Level 4 · applies when the change ends',null,{timeout:200});
  check(await page.locator('#noise-current .led.queued').count()===1,'A held noise value shows the hollow queued light');
  check(posts.length===1,'Queued input sends nothing while the change runs: '+JSON.stringify(posts.map(p=>p.body)));
  // Pending never looks verified: no surface fill (verified cups have one), and queued differs from in flight by its outline.
  {const look=await page.evaluate(()=>{const g=e=>e&&{bg:getComputedStyle(e).backgroundColor,border:getComputedStyle(e).borderTopStyle,spin:!!e.querySelector('.spin')};return {p:g(document.querySelector('.cup.pending')),q:g(document.querySelector('.cup.queued')),v:g(document.querySelector('#settings-dialog'))};});
   check(look.p&&look.q&&look.p.bg==='rgba(0, 0, 0, 0)'&&look.q.bg==='rgba(0, 0, 0, 0)'&&look.p.border==='solid'&&look.q.border==='dotted'&&look.p.spin&&!look.q.spin,'Pending and queued looks: '+JSON.stringify(look));}
  await ready();await shot(page,'pending/phone-light-queued.png');await scheme('dark');await shot(page,'pending/phone-dark-queued.png');await scheme('light');
  await page.getByRole('button',{name:'Connect MacBook Pro'}).click();
  await page.locator('.cup.queued',{hasText:'MacBook Pro'}).waitFor({timeout:200});
  check(JSON.stringify(await queuedCups()).includes('Connects next')&&(await queuedCups()).length===1,'Latest wins: only the Connect is queued: '+JSON.stringify(await queuedCups()));
  check(await page.getByRole('button',{name:'Disconnect Desktop PC'}).isVisible(),'The replaced intent reverts: Desktop PC is plain connected again: '+JSON.stringify(await page.locator('.cup').allInnerTexts()));
  check(await page.locator('.device',{hasText:'MacBook Pro'}).count()===0,'A queued connect shows in its cup, not in the saved list');
  await shot(page,'pending/phone-light-queued-connect.png');
  await page.waitForFunction(()=>document.querySelector('#noise-current').textContent==='On · level 4 of 10',null,{timeout:12000});
  check(JSON.stringify(posts.map(p=>p.body))===JSON.stringify([{action:'disconnect',address:ph},{action:'connect',address:mac},{action:'noise',level:4,enabled:true}]),'Queued work runs in order, intent before the held noise: '+JSON.stringify(posts.map(p=>p.body)));
  check(maxOpen===1,'One mutation at a time toward the controller, max open '+maxOpen);
  check((await page.locator('.cup').allInnerTexts()).join('|').includes('MacBook Pro')&&await page.locator('.cup.queued,.cup.pending').count()===0,'Settled: Desktop PC and MacBook Pro, nothing pending');
  // Cancel: the same control again drops the queued intent; nothing is sent for it.
  posts.length=0;
  await page.getByRole('button',{name:'Disconnect MacBook Pro'}).click();await page.locator('.cup.pending',{hasText:'Disconnecting…'}).waitFor({timeout:200});
  await page.getByRole('button',{name:'Disconnect Desktop PC'}).click();
  await page.getByRole('button',{name:'Cancel the queued disconnect of Desktop PC'}).click();
  check(await page.locator('.cup.queued').count()===0&&await page.getByRole('button',{name:'Disconnect Desktop PC'}).isVisible(),'Cancel drops the queued intent at once');
  await page.getByText('MacBook Pro disconnected').waitFor({timeout:8000});await sleep(300);
  check(posts.length===1,'A cancelled intent is never sent: '+JSON.stringify(posts.map(p=>p.body)));
  // A queued intent that fails reverts to the verified state and says so.
  posts.length=0;fail=b=>b.action==='disconnect';
  await page.getByRole('button',{name:'Connect Android phone'}).click();await page.locator('.cup.pending',{hasText:'Connecting…'}).waitFor({timeout:200});
  await page.getByRole('button',{name:'Disconnect Desktop PC'}).click();await page.locator('.cup.queued',{hasText:'Disconnects next'}).waitFor({timeout:200});
  await page.getByText('The headset didn’t confirm the disconnect.').waitFor({timeout:12000});
  check(await page.getByRole('button',{name:'Disconnect Desktop PC'}).isEnabled()&&await page.locator('.cup.queued,.cup.pending').count()===0,'Failed queued disconnect reverts to Connected');
  check(JSON.stringify(posts.map(p=>p.body.action))==='["connect","disconnect"]','Failure case posts: '+JSON.stringify(posts.map(p=>p.body)));
  // A noise value held behind a change whose end leaves the headset unreachable reverts and says so.
  fail=null;overrideHandler=async b=>{await sleep(600);cur={...overview([pc,ph],cur.noise),reachable:false,cached:true};return {ok:false,verified:false,message:'The headset didn’t confirm the disconnect.',state:cur};};
  posts.length=0;await page.getByRole('button',{name:'Disconnect Android phone'}).click();
  await page.locator('#noise-enabled').click();await page.waitForFunction(()=>document.querySelector('#noise-current').textContent.startsWith('Off · applies when'),null,{timeout:300});
  await page.getByText('Noise change not sent: the headphones aren’t reachable now').waitFor({timeout:4000});
  check(posts.length===1&&await page.locator('#noise-enabled').isChecked(),'Dropped noise: never sent, the switch shows the verified On again');
  cur=overview([pc,ph],{level:4,enabled:true});await page.locator('#refresh').click();await page.getByRole('button',{name:'Disconnect Android phone'}).waitFor();await page.getByText('Live · just now').waitFor();
  // Refresh during a change (formerly disabled): shown at once as queued, read once the change ends, never undoing it.
  overrideHandler=async b=>{await sleep(1500);return apply(b);};posts.length=0;
  await page.getByRole('button',{name:'Disconnect Android phone'}).click();await page.locator('.cup.pending',{hasText:'Disconnecting…'}).waitFor({timeout:200});
  const reads=overviewCalls;
  check(await page.locator('#refresh').isEnabled(),'Refresh stays enabled while a change runs');
  await page.locator('#refresh').click();await page.locator('#refresh').click();
  check(await page.locator('#refresh.queued').count()===1&&overviewCalls===reads,'Refresh during a change: drawn queued, nothing read yet ('+(overviewCalls-reads)+' reads)');
  await shot(page,'pending/phone-light-refresh-queued.png');
  await page.getByText('Android phone disconnected').waitFor({timeout:6000});await sleep(400);
  check(overviewCalls===reads+1&&await page.locator('#refresh.queued').count()===0,'Refresh during a change: exactly one read once it ends, got '+(overviewCalls-reads));
  check(await page.locator('.cup',{hasText:'Android phone'}).count()===0,'The deferred read keeps the verified result');
  // Connect with both slots full while a change runs (formerly dropped with no notice): queued, and it asks for the
  // slot once it is released, since the slots may change meanwhile. It never guesses.
  cur=overview([pc,ph],cur.noise);await page.locator('#refresh').click();await page.getByRole('button',{name:'Disconnect Android phone'}).waitFor();
  posts.length=0;
  await page.getByRole('button',{name:'Connect MacBook Pro'}).click();await page.getByRole('button',{name:'Replace Android phone'}).click();
  await page.locator('.cup.pending').waitFor({timeout:300});
  await page.getByRole('button',{name:'Connect Living room TV'}).click();
  await page.locator('.btn.connect.queued').waitFor({timeout:300}).catch(()=>{});
  check(await page.locator('.device',{hasText:'Living room TV'}).locator('.queued').count()===1&&posts.length===1,'Connect into full slots during a change is queued: '+JSON.stringify(posts.map(p=>p.body)));
  await shot(page,'pending/phone-light-row-queued.png');await scheme('dark');await shot(page,'pending/phone-dark-row-queued.png');await scheme('light');
  await page.getByRole('button',{name:'Replace MacBook Pro'}).waitFor({timeout:6000});
  check(posts.length===1&&await page.getByRole('button',{name:/^Replace /}).count()===2,'Released into full slots it asks which to replace, sending nothing');
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  cur=overview([pc,ph],cur.noise);await page.locator('#refresh').click();await page.getByRole('button',{name:'Disconnect Android phone'}).waitFor();
 }

 // Settings dialog
 await page.getByRole('button',{name:'Settings',exact:true}).click();
 await page.getByText('Controller settings',{exact:true}).waitFor();
 check(await page.locator('#role-fields select').count()===3,'Role selectors missing');
 await shot(page,'phone-settings.png',false);
 await page.getByRole('button',{name:'Close',exact:true}).click();

 // Save devices (docs/state-machines.md 7): pending at once, sent once, failure inside the dialog, waits for running work
 {
  const openSettings=async()=>{await page.getByRole('button',{name:'Settings',exact:true}).click();await page.getByText('Controller settings',{exact:true}).waitFor();};
  const save=page.locator('#save-roles'),isOpen=()=>page.evaluate(()=>document.querySelector('#settings-dialog').open);
  rolePosts.length=0;rolesHandler=async()=>{await sleep(500);return {json:{ok:true}};};
  await openSettings();await save.click();await save.click();
  check((await save.textContent())==='Saving…','Save shows "Saving…" at once: '+await save.textContent());
  await page.waitForFunction(()=>!document.querySelector('#settings-dialog').open,null,{timeout:3000});
  check(rolePosts.length===1&&Object.keys(roles).every(k=>rolePosts[0].roles?.[k]===roles[k]),'A double click sends the save once: '+JSON.stringify(rolePosts));
  await page.getByText('Controller settings saved',{exact:true}).waitFor({timeout:3000});
  // a refused save stays in the dialog with the values kept
  rolePosts.length=0;rolesHandler=async()=>({status:400,json:{error:'That device cannot be the Mac'}});
  await openSettings();await page.selectOption('#role-mac',DEV.tv.address);await save.click();
  await page.locator('#roles-error',{hasText:'That device cannot be the Mac'}).waitFor({timeout:3000});
  check(await isOpen()&&await page.locator('#roles-error').isVisible(),'A failed save is shown inside the open dialog');
  check(await page.locator('#role-mac').inputValue()===DEV.tv.address&&(await save.textContent())==='Save devices','A failed save keeps the form values and the button returns');
  await shot(page,'phone-settings-error.png',false);
  await page.getByRole('button',{name:'Close',exact:true}).click();
  // while a change runs the save waits (drawn as queued) and goes once it ends; closing the dialog drops a waiting save
  rolePosts.length=0;rolesHandler=async()=>({json:{ok:true}});
  overrideHandler=async b=>{await sleep(1200);cur=overview([DEV.pc.address],cur.noise);return {ok:true,verified:true,message:'Android phone disconnected',state:cur};};
  await page.getByRole('button',{name:'Disconnect Android phone'}).click();await page.locator('.cup.pending',{hasText:'Disconnecting…'}).waitFor({timeout:1000});
  await openSettings();await save.click();
  check((await save.textContent())==='Saves after the change'&&await save.evaluate(el=>el.classList.contains('queued')),'Save during a change reads "Saves after the change": '+await save.textContent());
  await sleep(300);check(rolePosts.length===0,'A save waits for the running change');
  await page.waitForFunction(()=>!document.querySelector('#settings-dialog').open,null,{timeout:5000});
  check(rolePosts.length===1,'The waiting save is sent once the change ended: '+rolePosts.length);
  await page.getByText('Controller settings saved',{exact:true}).waitFor({timeout:3000});
  rolePosts.length=0;
  overrideHandler=async b=>{await sleep(1200);cur=overview([DEV.pc.address,DEV.phone.address],cur.noise);return {ok:true,verified:true,message:'Android phone connected',state:cur};};
  await page.getByRole('button',{name:'Connect Android phone'}).click();await page.locator('.cup.pending',{hasText:'Connecting…'}).waitFor({timeout:1000});
  await openSettings();await save.click();await page.getByRole('button',{name:'Close',exact:true}).click();
  await page.getByText('Android phone connected').waitFor({timeout:5000});await sleep(400);
  check(rolePosts.length===0,'Closing the dialog drops a save that was not sent yet');
  await save.evaluate(el=>el.textContent).then(t=>check(t==='Save devices','The button is back to "Save devices" after a dropped save: '+t));
 }

 // Cached state is read-only
 cur={...overview(both),reachable:false,cached:true,observed:Math.floor(Date.now()/1000)-3600,controllers:[]};
 await page.reload();await page.getByText(/^last known /).waitFor();
 await page.waitForFunction(()=>!document.querySelector('#refresh').disabled);
 check(await page.locator('.cup').count()===2,'Cups must show in cached state');
 check(await page.locator('[data-live="true"]:enabled').count()===0,'Cached connections must not enable mutations');
 check(await page.locator('#noise-slider.off').count()===1,'Cached ANC slider should be dimmed');
 check((await page.locator('#headset-status').textContent()).startsWith('last known ')&&(await page.locator('#slot-count').textContent())==='2 of 2','Cached header should read "2 of 2 · last known <time>"');
 await headerFits('cached 390');await page.setViewportSize({width:360,height:800});await headerFits('cached 360');await page.setViewportSize({width:390,height:844});
 await ready();await shot(page,'phone-cached.png');

 // The controller serving the page reads the headset live, so it is "here" even if its own list lags
 const base=process.env.BOSE_URL||'http://127.0.0.1:8847';
 for(const [label,controllers] of [['missing',[{controller:'pc',reachable:true}]],['checking',[{controller:'pc',reachable:true},{controller:'phone',checking:true}]],['checking unreachable',[{controller:'pc',reachable:true},{controller:'phone',reachable:false,checking:true}]]]){
  cur=overview(both,undefined,{here:'phone',controllers});await page.reload();await page.getByText('Live · just now').waitFor();
  const foot=await page.locator('#controllers').textContent();
  check(foot.includes('Phone here')&&!foot.includes('Phone checking'),`Here controller (${label}) should read "Phone here": ${foot}`);
 }
 // A checking controller whose device holds a slot reads "connected"
 cur=overview(both,undefined,{controllers:[{controller:'pc',reachable:true},{controller:'phone',checking:true},{controller:'mac',reachable:false,checking:true}]});await page.reload();await page.getByText('Live · just now').waitFor();
 {const foot=await page.locator('#controllers').textContent();check(foot.includes('Phone connected')&&!foot.includes('Phone checking')&&foot.includes('Mac checking'),`Connected controller should read "Phone connected": ${foot}`);}
 check(!await page.evaluate(()=>document.documentElement.classList.contains('popover')),'Normal page must not be in popover mode');

 // Mac menu-bar popover: 380 px web view, phone layout, height reported to the native side
 for(const colorScheme of ['light','dark']){
  const pop=await browser.newPage({viewport:{width:380,height:800},colorScheme});pop.on('pageerror',e=>errors.push(e.message));
  await pop.addInitScript(()=>{window.__sizes=[];window.__opened=0;window.webkit={messageHandlers:{boseSize:{postMessage:m=>window.__sizes.push(m.height)},boseOpenWindow:{postMessage:()=>window.__opened++}}};});
  await wire(pop);cur=overview(both);
  await pop.goto(base+'/?view=popover');await pop.locator('.cup',{hasText:'Desktop PC'}).waitFor();await pop.getByText('Live · just now').waitFor();await ready(pop);
  check(await pop.evaluate(()=>document.documentElement.classList.contains('popover')),'Popover class missing');
  check(!await pop.evaluate(()=>document.documentElement.scrollWidth>innerWidth),`Popover horizontal overflow (${colorScheme})`);
  check(await pop.evaluate(()=>document.querySelector('.col-side').getBoundingClientRect().top>=document.querySelector('.col-main').getBoundingClientRect().bottom-1),'Popover must be single-column');
  await headerFits('popover',pop);
  check(await ridgesClear(pop),`Popover ridges climb into the caption (${colorScheme})`);
  const sizes=await pop.evaluate(()=>window.__sizes),last=sizes[sizes.length-1];
  const shellH=await pop.evaluate(()=>Math.ceil(document.querySelector('.shell').getBoundingClientRect().height));
  check(last>300&&last<900&&last===shellH,`Popover height report out of range: ${JSON.stringify(sizes)} (shell ${shellH})`);
  check(sizes.every((h,i)=>!i||h!==sizes[i-1]),'Height reports must skip unchanged values');
  console.log(`popover ${colorScheme}: reported heights ${JSON.stringify(sizes)}`);
  await shot(pop,`popover-${colorScheme}.png`);
  if(colorScheme==='light'){
   await pop.getByRole('button',{name:'Settings',exact:true}).click();
   await pop.getByRole('button',{name:'Open full window'}).click();
   check(await pop.evaluate(()=>window.__opened)===1,'Open full window must post to boseOpenWindow');
   overrideHandler=async()=>{await sleep(900);cur=overview([DEV.pc.address],cur.noise);return {ok:true,verified:true,message:'Android phone disconnected',state:cur};};
   await pop.getByRole('button',{name:'Disconnect Android phone'}).click();
   await pop.locator('.cup.pending .pill.pending',{hasText:'Disconnecting…'}).waitFor({timeout:200});
   await shot(pop,'popover-pending.png');await pop.getByText('Android phone disconnected').waitFor();
  }
  await pop.close();
 }

 // ---- Use here: every scenario of tests/switch-contract.json against scripted /api/switch replies ----
 const other={other1:'phone',other2:'mac',here:'pc'},lab=r=>contract.labels[other[r]],addr=r=>DEV[other[r]].address;
 const fill=(t,label)=>t.replace('{label}',label);
 const textOf=k=>k.split('.').slice(1).reduce((o,p)=>o[p],M);
 const reply=(sc,body)=>{const e=sc.expect;
  if(e.outcome==='busy'||(sc.replace&&!body.replace))return {ok:false,busy:true,error_key:'busy',error:M.busy,slots:sc.start.map(r=>({address:addr(r),label:lab(r)}))};
  if(e.outcome==='ok'){cur=overview((e.connected||[]).map(addr),cur.noise);return {ok:true,verified:true,message:M.ok,state:cur};}
  return {ok:false,error_key:e.error_key,error:M.errors[e.error_key],detail:'scripted'};};
 const settle=async()=>{await sw.mouse.move(1,1);await sleep(250);};
 const sw=await browser.newPage({viewport:{width:390,height:844}});sw.on('pageerror',e=>errors.push(e.message));await wire(sw);
 const status=()=>sw.locator('#message').textContent();
 for(const sc of contract.scenarios){
  cur=overview(sc.start.map(addr));await sw.goto(base);await sw.getByText('Live · just now').waitFor();await ready(sw);
  switchPosts.length=0;switchReplied=0;switchHandler=async b=>{await sleep(700);return reply(sc,b);};
  if(sc.name==='success')await shot(sw,'switch-idle.png');
  const tapped=Date.now();await sw.getByRole('button',{name:/^Use here/}).click();
  await sw.locator('#message.pend',{hasText:M.pending}).waitFor({timeout:400});
  check(!switchReplied,`${sc.name}: "${M.pending}" must show before the reply`);
  check(await sw.locator('#use-here').textContent()===M.pending&&await sw.locator('#use-here').isDisabled(),`${sc.name}: Use here must turn pending at once`);
  if(sc.name==='success')await shot(sw,'switch-pending.png');
  await sw.waitForFunction(()=>!document.querySelector('#message.pend'),null,{timeout:5000});
  const first=switchPosts[0].body;
  check(switchPosts.length===1&&first.source==='web'&&/^[a-z0-9]{1,32}$/.test(first.request_id)&&!('replace' in first)&&Object.keys(first).length===2,`${sc.name}: bad switch payload ${JSON.stringify(first)}`);
  if(sc.expect.outcome==='busy'||sc.replace){
   await sw.getByText(M.busy,{exact:true}).waitFor();
   const offered=await sw.locator('#choose-options button').allTextContents();
   const want=(sc.expect.offered||sc.start.map(r=>'Replace {'+r+'}')).map(o=>o.replace(/\{(other\d)\}/,(_,r)=>lab(r)));
   check(JSON.stringify(offered)===JSON.stringify(want),`${sc.name}: offered ${JSON.stringify(offered)}, want ${JSON.stringify(want)}`);
   check(JSON.stringify(want)===JSON.stringify(sc.start.map(r=>fill(M.replace,lab(r)))),`${sc.name}: offers must be messages.replace per slot`);
   if(sc.name==='both_busy'){await settle();await shot(sw,'switch-busy.png');};
   if(!sc.replace){check(switchPosts.length===1,`${sc.name}: busy must not resend`);await sw.getByRole('button',{name:'Cancel',exact:true}).click();check(await sw.locator('#choose').isHidden(),'Cancel hides the busy prompt');continue;}
   switchReplied=0;await sw.getByRole('button',{name:fill(M.replace,lab(sc.replace)),exact:true}).click();
   await sw.locator('#message.pend',{hasText:fill(M.replacing,lab(sc.replace))}).waitFor({timeout:400});check(!switchReplied,`${sc.name}: "${fill(M.replacing,lab(sc.replace))}" must show before the reply`);
   await sw.waitForFunction(()=>!document.querySelector('#message.pend'),null,{timeout:5000});
   const second=switchPosts[1]?.body;
   check(switchPosts.length===2&&second.replace===addr(sc.replace)&&second.source==='web'&&second.request_id!==first.request_id,`${sc.name}: bad replace payload ${JSON.stringify(second)}`);
  }
  const want=sc.expect.outcome==='ok'?textOf(sc.expect.text):textOf(sc.expect.text)+M.retry_hint;
  check(await status()===want,`${sc.name}: status "${await status()}", want "${want}"`);
  check((await sw.locator('#message.error').count()===1)===(sc.expect.outcome==='error'),`${sc.name}: error styling`);
  if(sc.expect.outcome==='ok')for(const r of sc.expect.connected)check(await sw.locator('.cup',{hasText:DEV[other[r]].name}).count()===1,`${sc.name}: ${r} should hold a cup`);
  check(await sw.locator('#use-here').isEnabled(),`${sc.name}: Use here must be tappable again`);
  if(sc.name==='success'){await settle();await shot(sw,'switch-ok.png');};
  if(sc.name==='unreachable'){await settle();await shot(sw,'switch-error.png');};
 }
 // The Mac popover sends its own source
 cur=overview([DEV.phone.address],undefined,{here:'mac'});switchPosts.length=0;switchHandler=async()=>({ok:true,verified:true,message:M.ok,state:overview([DEV.phone.address,DEV.mac.address],undefined,{here:'mac'})});
 await sw.goto(base+'/?view=popover');await sw.getByText('Live · just now').waitFor();await sw.getByRole('button',{name:/^Use here/}).click();await sw.getByText(M.ok,{exact:true}).waitFor();
 check(switchPosts[0].body.source==='mac-popover','Mac popover source: '+JSON.stringify(switchPosts[0].body));
 // Per-row Connect shows the controller's contract text on failure
 cur=overview([DEV.pc.address,DEV.phone.address]);await sw.goto(base);await sw.getByText('Live · just now').waitFor();
 overrideHandler=async()=>({ok:false,error_key:'keep_one',error:M.errors.keep_one,detail:'scripted'});
 await sw.getByRole('button',{name:'Connect MacBook Pro'}).click();await sw.getByRole('button',{name:'Replace Android phone'}).click();
 await sw.getByText(M.errors.keep_one,{exact:true}).waitFor();
 // Use here during a noise write: queued (not disabled), the same tap again cancels, then it goes when the write ends
 cur=overview([DEV.phone.address]);await sw.goto(base);await sw.getByText('Live · just now').waitFor();await ready(sw);
 posts.length=0;switchPosts.length=0;let releaseWrite,wroteAt=0;const writeHeld=new Promise(r=>{releaseWrite=r;}); // the fake noise write stays open until the test lets it answer
 overrideHandler=async b=>{await writeHeld;cur=overview([DEV.phone.address],{level:b.level,enabled:b.enabled});wroteAt=Date.now();return {ok:true,verified:true,message:'Noise cancellation updated',state:cur};};
 switchHandler=async()=>{await sleep(300);cur=overview([DEV.phone.address,DEV.pc.address],cur.noise);return {ok:true,verified:true,message:M.ok,state:cur};};
 await sw.locator('#noise-level').evaluate(el=>{el.value='2';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
 await sw.getByText('Setting level 2…').waitFor({timeout:200});
 await sw.locator('#use-here').click();
 check((await sw.locator('#use-here').textContent())==='Use here queued · tap to cancel'&&await sw.locator('#use-here.queued').isEnabled(),'Use here during a noise write is queued, not disabled');
 check(await sw.locator('.cup.queued',{hasText:'Moves here next'}).count()===1,'The queued Use here is drawn in the free slot');
 await settle();await shot(sw,'pending/phone-light-queued-here.png');
 await sw.locator('#use-here').click();check((await sw.locator('#use-here').textContent())==='Use here'&&await sw.locator('.cup.queued').count()===0,'The same tap again cancels it');
 await sw.locator('#use-here').click();
 check(switchPosts.length===0,'Nothing is sent to the switch while the noise write is open');releaseWrite();
 await sw.getByText(M.ok,{exact:true}).waitFor({timeout:5000});
 check(switchPosts.length===1&&wroteAt>0&&switchPosts[0].at>=wroteAt,'The queued Use here is sent once, after the noise write answered');
 check(await sw.locator('.cup',{hasText:'Desktop PC'}).count()===1,'Use here landed');
 // Android WebView: the real bridge (ConnectionsActivity.Bridge) has only request(); Core.dispatch matches exact paths
 await sw.addInitScript(()=>{window.__switched=[];window.__paths=[];const known=['/api/cached','/api/status','/api/overview','/api/switch','/api/override','/api/roles'];
  const reply=(id,o)=>window.finishRequest(id,JSON.stringify(o));
  window.Android={request:(id,p,d)=>{window.__paths.push(p);if(!known.includes(p))return setTimeout(()=>reply(id,{error:'Unknown request'}),0);
   if(p==='/api/switch'){window.__switched.push(JSON.parse(d));return setTimeout(()=>reply(id,{ok:false,error_key:'timeout',error:'Took too long to switch'}),300);}
   fetch(p,d?{method:'POST',headers:{'Content-Type':'application/json'},body:d}:{}).then(r=>r.text()).then(t=>window.finishRequest(id,t));},settings:()=>{}};});
 cur=overview([DEV.phone.address]);switchPosts.length=0;await sw.goto(base);await sw.getByText('Live · just now').waitFor();
 await sw.getByRole('button',{name:/^Use here/}).click();await sw.locator('#message.pend',{hasText:M.pending}).waitFor({timeout:250});
 await sw.getByText(M.errors.timeout+M.retry_hint,{exact:true}).waitFor();
 const bridged=await sw.evaluate(()=>window.__switched);
 check(bridged.length===1&&bridged[0].source==='android-app'&&!switchPosts.length,'Android bridge switch: '+JSON.stringify(bridged));
 check((await sw.evaluate(()=>window.__paths)).every(p=>!p.includes('?')),'The Android bridge gets bare paths (Core.dispatch matches exactly)');
 await sw.close();

 // ---- Shared state machine: GET /api/state long-poll (docs/state-machine.md §3), rendered as-is ----
 {
  const shots=path.join(artifacts,'state');fs.mkdirSync(shots,{recursive:true});
  const steps=contract.steps||{};const lbl=(k,label)=>(steps[k]||k).replace('{label}',label);
  const now=()=>Date.now()/1000;
  const slot=(d,role,state,extra={})=>({address:d.address,role,label:contract.labels[role]||d.name,name:d.name,state,...extra});
  const free={state:'free'};
  const ctl=[{id:'pc',state:'here'},{id:'phone',state:'available'},{id:'mac',state:'offline',reason:'Headset is not connected to this Mac'}];
  const snapshot=(o={})=>({seq:0,headset:{reachable:true,via:'pc',read_age:1.4,battery:62,noise:{level:7,enabled:true},product:'Bose 700',controllers:ctl,...o.headset},
   slots:o.slots,devices:o.devices||[],audio:{sink:'bluez_output.AA_AA_AA_AA_AA_AA.1',default:true},operation:o.operation??null});
  const waiters=[];
  states={snap:null,onCancel:null,
   next:ms=>new Promise(res=>{const t=setTimeout(res,ms);waiters.push(()=>{clearTimeout(t);res();});}),
   set(snap){snap.seq=(this.snap?.seq||0)+1;snap.boot=snap.boot||this.snap?.boot||'0a1b2c3d';this.snap=snap;waiters.splice(0).forEach(f=>f());},
   // A controller restart: the open long-poll dies, and the new process counts seq from 1 under a new boot id.
   restart(snap){this.dropped=true;snap.seq=1;snap.boot='9f8e7d6c';const woke=waiters.splice(0);this.snap=snap;woke.forEach(f=>f());}};
  const step=(name,label,state,extra={})=>({name,label,state,...extra});
  const op=(target,phase,list,extra={})=>({id:'k3f9a2',source:'web',target,action:'switch',phase,started_at:now()-3,deadline:150,steps:list,result:null,...extra});
  const tv={address:DEV.tv.address,role:null,label:DEV.tv.name,name:DEV.tv.name,state:'disconnected'};
  // Scenes: Mac → PC with the phone kept (spec §2 release rule), then a phone tap that has to ask.
  const scenes={
   idle:()=>snapshot({slots:[slot(DEV.phone,'phone','connected'),slot(DEV.pc,'pc','connected')],devices:[slot(DEV.mac,'mac','disconnected'),tv]}),
   macphone:()=>snapshot({slots:[slot(DEV.phone,'phone','connected'),slot(DEV.mac,'mac','connected')],devices:[slot(DEV.pc,'pc','disconnected'),tv]}),
   releasing:()=>snapshot({slots:[slot(DEV.phone,'phone','connected'),slot(DEV.mac,'mac','releasing')],devices:[slot(DEV.pc,'pc','disconnected'),tv],
    operation:op('pc','releasing',[step('reading',lbl('reading'),'done',{seconds:0.4}),step('releasing',lbl('releasing','Mac'),'active',{since:now()-1.1}),step('connecting',lbl('connecting_here','PC'),'pending'),step('audio',lbl('audio'),'pending')])}),
   connecting:()=>snapshot({slots:[slot(DEV.phone,'phone','connected'),slot(DEV.pc,'pc','connecting')],devices:[slot(DEV.mac,'mac','disconnected'),tv],
    operation:op('pc','connecting',[step('reading',lbl('reading'),'done',{seconds:0.4}),step('releasing',lbl('releasing','Mac'),'done',{seconds:1.4}),step('connecting',lbl('connecting_here','PC'),'active',{since:now()-0.8}),step('audio',lbl('audio'),'pending')])}),
   done:()=>snapshot({slots:[slot(DEV.phone,'phone','connected'),slot(DEV.pc,'pc','connected')],devices:[slot(DEV.mac,'mac','disconnected'),tv],
    operation:op('pc','done',[step('reading',lbl('reading'),'done',{seconds:0.4}),step('releasing',lbl('releasing','Mac'),'done',{seconds:1.4}),step('connecting',lbl('connecting_here','PC'),'done',{seconds:1.9}),step('audio',lbl('audio'),'done',{seconds:0.4})],
     {started_at:now()-4.3,result:{ok:true,text:M.ok,seconds:4.1}})}),
   failed:()=>snapshot({slots:[slot(DEV.phone,'phone','connected'),slot(DEV.mac,'mac','connected')],devices:[slot(DEV.pc,'pc','disconnected'),tv],
    operation:op('pc','failed',[step('reading',lbl('reading'),'done',{seconds:0.4}),step('releasing',lbl('releasing','Mac'),'failed',{seconds:12.0})],
     {started_at:now()-12.6,result:{ok:false,error_key:'unverified',text:lbl('release_failed','Mac'),step:'releasing',detail:'scripted',seconds:12.4}})}),
   choose:()=>snapshot({slots:[slot(DEV.mac,'mac','connected'),slot(DEV.pc,'pc','connected')],devices:[slot(DEV.phone,'phone','disconnected'),tv],
    operation:op('phone','choose',[step('reading',lbl('reading'),'done',{seconds:0.5}),step('choose',lbl('choose'),'active',{since:now()-0.6})],
     {choices:[{address:DEV.mac.address,label:'Mac'},{address:DEV.pc.address,label:'PC'}]})}),
   unreachable:()=>snapshot({headset:{reachable:false,via:null,read_age:140,battery:null,noise:null,
     controllers:[{id:'pc',state:'offline',reason:'Headset is not connected to this PC'},{id:'phone',state:'offline',reason:'Controller unavailable: ConnectionRefusedError'},{id:'mac',state:'offline',reason:'Controller unavailable: TimeoutError'}]},
    slots:[slot(DEV.phone,'phone','unknown',{age:140}),slot(DEV.pc,'pc','unknown',{age:140})],devices:[slot(DEV.mac,'mac','unknown',{age:140}),tv]}),
  };
  const st=await browser.newPage({viewport:{width:390,height:844}});st.on('pageerror',e=>errors.push(e.message));await wire(st);
  const chips=()=>st.locator('.cup .chip').allTextContents();
  const opText=()=>st.locator('#op').innerText();
  cur=overview([DEV.pc.address,DEV.phone.address]);overviewCalls=0;
  states.set(scenes.idle());await st.goto(base);await st.locator('.cup .chip',{hasText:'Connected'}).first().waitFor();await ready(st);
  check(JSON.stringify(await chips())===JSON.stringify(['Connected','Connected']),'Idle chips: '+JSON.stringify(await chips()));
  check(overviewCalls===0,'State mode must not poll /api/overview');
  check(/^(Live )?via this PC · read /.test(await st.locator('#headset-status').textContent())&&await headerFits('state 390',st)===undefined,'Header via + read age: '+await st.locator('#headset-status').textContent());
  check(await st.locator('#op').isHidden()&&await st.locator('#use-here').isVisible(),'Idle: Use here, no operation card');
  await st.waitForFunction(()=>true);await sleep(300);
  check(stateGets.some(g=>g.after===states.snap.seq&&g.wait==='25'),'Long-poll must send after=<seq>&wait=25: '+JSON.stringify(stateGets.slice(-3)));
  check(await st.locator('.device',{hasText:'MacBook Pro'}).getByRole('button',{name:'Move the headphones to the Mac'}).isVisible(),'Mac row offers Move to Mac');
  check(!(await st.locator('#devices').textContent()).includes('Android phone'),'A device holding a slot never shows as saved');

  // Tap Move to Mac: one non-blocking POST with target, the first step shown before the reply
  switchPosts.length=0;switchReplied=0;switchHandler=async b=>{await sleep(500);return {accepted:true,seq:states.snap.seq,operation:op('mac','reading',[step('reading',lbl('reading'),'active',{since:now()})],{started_at:now()})};};
  await st.getByRole('button',{name:'Move the headphones to the Mac'}).click();
  await st.locator('#op .step.active',{hasText:lbl('reading')}).waitFor({timeout:300});check(!switchReplied,'The first step must show before the controller answers');
  await sleep(700);
  const mb=switchPosts[0]?.body;check(switchPosts.length===1&&mb.target==='mac'&&mb.source==='web'&&/^[a-z0-9]{1,32}$/.test(mb.request_id)&&!('replace' in mb),'Move to Mac payload '+JSON.stringify(mb));
  check((await opText()).includes('Moving to the Mac'),'Operation title for the Mac: '+await opText());
  // Was: every other action disabled while a switch runs. Now they stay enabled: a tap queues behind the switch, a noise
  // value is held until it ends, and nothing reaches the controller meanwhile (state-machines.md 5-6).
  posts.length=0;overrideHandler=async b=>{await sleep(50);return {ok:true,verified:true,message:'Noise cancellation updated',state:{noise:{level:b.level,enabled:b.enabled}}};};
  check(await st.getByRole('button',{name:'Disconnect Android phone'}).isEnabled()&&await st.locator('#noise-level').isEnabled(),'Controls stay enabled during a switch');
  await st.getByRole('button',{name:'Disconnect Android phone'}).click();
  await st.locator('.cup .chip.queued',{hasText:'Disconnects next'}).waitFor({timeout:200});
  await st.locator('#noise-level').evaluate(el=>{el.value='3';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
  await st.waitForFunction(()=>document.querySelector('#noise-current').textContent==='Level 3 · applies when the switch ends',null,{timeout:200});
  check(await st.locator('#op .step.active').count()===1,'The running switch card stays as it was');
  await st.mouse.move(1,1);await ready(st);await shot(st,'pending/state-phone-light-queued.png');
  await st.emulateMedia({colorScheme:'dark'});await ready(st);await shot(st,'pending/state-phone-dark-queued.png');await st.emulateMedia({colorScheme:'light'});
  await st.getByRole('button',{name:'Cancel the queued disconnect of Android phone'}).click();
  check(await st.locator('.cup .chip.queued').count()===0,'Cancel drops the queued disconnect');
  await st.getByRole('button',{name:'Move the headphones to the Mac'}).click();await sleep(100);
  check(switchPosts.length===1&&await st.locator('.btn.queued').count()===0,'Tapping the running move again is ignored');
  check(posts.length===0,'Nothing reaches the controller while the switch runs: '+JSON.stringify(posts.map(p=>p.body)));

  // Mac → PC: releasing, connecting, done; each pushed by the long-poll, never inferred by the page
  const ended=Date.now();states.set(scenes.macphone());await st.locator('#op').waitFor({state:'hidden'});
  await st.waitForFunction(()=>document.querySelector('#noise-current').textContent==='On · level 3 of 10',null,{timeout:2000});
  check(posts.length===1&&JSON.stringify(posts[0].body)===JSON.stringify({action:'noise',level:3,enabled:true})&&posts[0].at>=ended,'The held noise value is sent once the switch ends: '+JSON.stringify(posts.map(p=>p.body)));
  // A switch tap during a noise write queues behind it and goes when the write ends.
  overrideHandler=async b=>{await sleep(700);return {ok:true,verified:true,message:'Noise cancellation updated',state:{noise:{level:b.level,enabled:b.enabled}}};};
  switchPosts.length=0;switchHandler=async()=>({accepted:true,seq:states.snap.seq,operation:op('mac','reading',[step('reading',lbl('reading'),'active',{since:now()})],{started_at:now()})});
  await sleep(300); // past the 250 ms throttle gap, so the write starts at once
  await st.locator('#noise-level').evaluate(el=>{el.value='5';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
  await st.getByText('Setting level 5…').waitFor({timeout:200});check(posts.length===2,'The write is on the wire');
  await st.getByRole('button',{name:'Move the headphones to this PC',exact:true}).click();
  await st.locator('.device .btn.queued',{hasText:'Queued · cancel'}).waitFor({timeout:200});
  check((await st.locator('#use-here').textContent())==='Use here queued · tap to cancel','Use here shows the queued intent too');
  await shot(st,'pending/state-phone-light-queued-switch.png');
  check(switchPosts.length===0,'The switch waits for the noise write');
  await st.locator('#op .step.active').waitFor({timeout:3000});
  check(switchPosts.length===1&&switchPosts[0].body.target==='pc','The queued switch is sent after the write: '+JSON.stringify(switchPosts.map(p=>p.body)));
  check(switchPosts[0].at>=posts[posts.length-1].at+600,'One request at a time: the switch starts after the noise write answered');
  states.set(scenes.macphone());await st.locator('#op').waitFor({state:'hidden'});
  switchPosts.length=0;switchHandler=async()=>({accepted:true,seq:states.snap.seq,operation:scenes.releasing().operation});
  await st.getByRole('button',{name:/^Use here/}).click();await until(()=>switchPosts.length>0);await sleep(200);
  check(switchPosts[0]?.body.target==='pc','Use here sends target pc: '+JSON.stringify(switchPosts[0]?.body));
  states.set(scenes.releasing());await st.locator('#op .step.active',{hasText:lbl('releasing','Mac')}).waitFor();
  check(JSON.stringify(await chips())===JSON.stringify(['Connected','Releasing…']),'Releasing chips: '+JSON.stringify(await chips()));
  check((await st.locator('#op .step.done').first().textContent()).includes('0.4 s'),'Done step shows its seconds');
  check(await st.locator('#op .step.pending').count()===2,'Pending steps listed');
  states.set(scenes.connecting());await st.locator('#op .step.active',{hasText:lbl('connecting_here','PC')}).waitFor();
  check(JSON.stringify(await chips())===JSON.stringify(['Connected','Connecting…']),'Connecting chips: '+JSON.stringify(await chips()));
  check(await st.locator('.device',{hasText:'Desktop PC'}).count()===0,'A connecting device leaves the saved list');
  states.set(scenes.done());await st.locator('#op .op-r',{hasText:`${M.ok} · 4.1 s`}).waitFor();
  check(await st.locator('#op .step.done').count()===4,'All four steps done');
  check(await st.locator('#use-here').isHidden(),'Result shows in place of Use here');
  // Auto-clear: the controller drops the finished operation
  states.set(scenes.idle());await st.locator('#op').waitFor({state:'hidden'});check(await st.locator('#use-here').isVisible(),'Use here returns after the result clears');

  // Failure: the failed step says why; Try again sends the same target
  states.set(scenes.failed());await st.locator('#op .step.failed .why',{hasText:lbl('release_failed','Mac')}).waitFor();
  check((await st.locator('#op .step.failed .ss').textContent())==='12.0 s','Failed step shows its seconds');
  switchPosts.length=0;switchHandler=async()=>({accepted:true,seq:states.snap.seq,operation:scenes.releasing().operation});
  await st.getByRole('button',{name:'Try again'}).click();await until(()=>switchPosts.length>0);await sleep(200);
  check(switchPosts.length===1&&switchPosts[0].body.target==='pc','Try again resends the tap once: '+JSON.stringify(switchPosts.map(p=>p.body)));

  // Choose: Replace Mac / Replace PC / Cancel; a choice is a new tap with replace, Cancel ends the phase
  states.set(scenes.choose());await st.getByRole('button',{name:'Replace Mac',exact:true}).waitFor();
  check(JSON.stringify(await st.locator('#op .op-choose button').allTextContents())==='["Replace Mac","Replace PC","Cancel"]','Choose buttons');
  switchPosts.length=0;switchHandler=async()=>({accepted:true,seq:states.snap.seq,operation:scenes.choose().operation});
  await st.getByRole('button',{name:'Replace Mac',exact:true}).click();await until(()=>switchPosts.length>0);await sleep(200);
  check(switchPosts.length===1&&switchPosts[0].body.target==='phone'&&switchPosts[0].body.replace===DEV.mac.address,'Replace payload '+JSON.stringify(switchPosts[0]?.body));
  states.set(scenes.choose());await st.getByRole('button',{name:'Cancel',exact:true}).waitFor();
  cancels.length=0;await st.getByRole('button',{name:'Cancel',exact:true}).click();await until(()=>cancels.length>0);await sleep(200);
  check(cancels.length===1,'Cancel posts /api/switch/cancel');
  // A cancel the controller refuses, or never answers, is said in the status line
  cancelHandler=async()=>({status:409,json:{error:'Nothing to cancel'}});await st.getByRole('button',{name:'Cancel',exact:true}).click();
  await st.locator('#message.error',{hasText:'Nothing to cancel'}).waitFor({timeout:3000}).catch(()=>{throw Error('A refused cancel must show in the status line');});
  cancelHandler=async()=>'abort';await st.getByRole('button',{name:'Cancel',exact:true}).click();
  await st.locator('#message.error',{hasText:M.errors.unreachable}).waitFor({timeout:3000}).catch(()=>{throw Error('A cancel with no answer must show in the status line');});
  cancelHandler=async()=>({json:{ok:true}});

  // Unreachable: unknown slots with their age, each controller's reason
  states.set(scenes.unreachable());await st.locator('.cup .chip',{hasText:'Unknown'}).first().waitFor();
  check(JSON.stringify(await chips())===JSON.stringify(['Unknown · 2 min ago','Unknown · 2 min ago']),'Unknown chips: '+JSON.stringify(await chips()));
  const reasons=await st.locator('#controllers li').allTextContents();
  check(JSON.stringify(reasons)===JSON.stringify(['PCHeadset is not connected to this PC','Phoneapp not running','Macno answer']),'Controller reasons: '+JSON.stringify(reasons));
  check((await st.locator('#headset-status').textContent()).startsWith('Not reachable · last read 2 min ago'),'Unreachable header: '+await st.locator('#headset-status').textContent());
  check(await st.locator('#use-here').isEnabled(),'Use here stays available: the controller reads the headset itself');
  check(!await st.evaluate(()=>document.documentElement.scrollWidth>innerWidth),'State mode horizontal overflow');

  // Controller restart (docs/state-machines.md 4): the new process starts at seq 1 under a new boot id. The page's next
  // poll names its old boot, so it is answered at once instead of waiting out 25 s with an `after` from the old run.
  {for(let i=0;i<40;i++)states.set(scenes.idle()); // seq well above what the restarted controller will count
   await st.locator('.cup .chip',{hasText:'Connected'}).first().waitFor();await sleep(300);
   check(stateGets.at(-1).boot===states.snap.boot,'The long-poll names the boot id of its after: '+JSON.stringify(stateGets.at(-1)));
   const t0=Date.now();states.restart(scenes.macphone());
   await st.locator('.cup',{hasText:'MacBook Pro'}).waitFor({timeout:8000}).catch(()=>{});
   const took=Date.now()-t0;check(took<6000,`After a controller restart the page must catch up at once, took ${took} ms`);
   states.set(scenes.idle());await st.locator('.cup',{hasText:'Desktop PC'}).waitFor({timeout:4000});
   check(stateGets.at(-1).after===states.snap.seq&&stateGets.at(-1).boot==='9f8e7d6c','after and boot follow the new run: '+JSON.stringify(stateGets.at(-1)));}

  // Opening on an old read (docs/state-machines.md 4): the page asks for one headset read at once, and none when the last is
  // recent. A hidden page with nothing pending stops polling, and catches up as soon as it shows again.
  {const aged=(age,extra={})=>{const s=scenes.idle();return {...s,headset:{...s.headset,read_age:age},...extra};};
   const hide=(p,v)=>p.evaluate(v=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>v});document.dispatchEvent(new Event('visibilitychange'));},v);
   const pg=async(init)=>{const p=await browser.newPage({viewport:{width:390,height:844}});p.on('pageerror',e=>errors.push(e.message));await wire(p);if(init)await p.addInitScript(init);await p.goto(base);await p.locator('.cup').first().waitFor();return p;};
   states.set(aged(90));let before=overviewCalls,o=await pg();await until(()=>overviewCalls>before,1500);
   check(overviewCalls===before+1,'Opening on a 90 s old read asks for one read, got '+(overviewCalls-before));await o.close();
   states.set(aged(null));before=overviewCalls;o=await pg();await until(()=>overviewCalls>before,1500);
   check(overviewCalls===before+1,'Opening with no read yet (a Mac controller) asks for one read, got '+(overviewCalls-before));await o.close();
   states.set(aged(5));before=overviewCalls;o=await pg();await sleep(500);
   check(overviewCalls===before,'Opening on a recent read asks for none, got '+(overviewCalls-before));
   // st keeps its own poll open on the same fixture: count only what this page sends.
   let gets=0;o.on('request',r=>{if(new URL(r.url()).pathname==='/api/state')gets++;});
   await hide(o,true);states.set(aged(5));await sleep(400);gets=0;
   for(let i=0;i<3;i++){states.set(aged(6+i));await sleep(150);}
   check(gets===0,'A hidden idle page must not poll, polled '+gets);
   states.set({...scenes.macphone()});before=overviewCalls;await hide(o,false);
   await o.locator('.cup',{hasText:'MacBook Pro'}).waitFor({timeout:1500});
   await o.close();
   // Work in progress keeps a hidden page polling, so what waits for it still runs.
   states.set(scenes.connecting());o=await pg();gets=0;o.on('request',r=>{if(new URL(r.url()).pathname==='/api/state')gets++;});
   await hide(o,true);states.set(scenes.connecting());await sleep(300);states.set(scenes.connecting());await sleep(300);
   check(gets>=2,'A hidden page keeps following a running operation, polled '+gets);await o.close();
   // Loaded while hidden (the Mac popover at launch): no headset read until it is shown.
   states.set(aged(90));before=overviewCalls;o=await pg(()=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});});await sleep(400);
   check(overviewCalls===before,'A page loaded hidden asks for no read, got '+(overviewCalls-before));
   await hide(o,false);await until(()=>overviewCalls>before,1500);
   check(overviewCalls===before+1,'Showing it asks for one read, got '+(overviewCalls-before));await o.close();states.set(scenes.idle());}

  // A late cached read never overwrites live data, and the live snapshot's own controller beats the cached one
  {cachedHandler=async()=>{await sleep(1500);return {json:overview([DEV.pc.address],undefined,{here:'mac',battery:99})};};
   states.set({...scenes.idle(),here:'pc'});
   const sh=await browser.newPage({viewport:{width:390,height:844}});sh.on('pageerror',e=>errors.push(e.message));await wire(sh);
   await sh.goto(base);await sh.locator('.cup .chip',{hasText:'Connected'}).first().waitFor();await sleep(2200);
   check((await sh.locator('#battery').textContent())==='62%','A late cached reply must not replace live data: '+await sh.locator('#battery').textContent());
   check((await sh.locator('#use-here').getAttribute('aria-label')).endsWith('this PC'),'A late cached reply must not change the live controller: '+await sh.locator('#use-here').getAttribute('aria-label'));
   await sh.close();cachedHandler=async()=>({json:{devices:[]}});states.set(scenes.idle());}

  // Screenshots: every scene, light + dark, phone + desktop. Times are frozen-ish: the shots are taken right after set().
  for(const [w,h,kind] of [[390,844,'phone'],[1280,900,'desktop']]){
   await st.setViewportSize({width:w,height:h});
   for(const colorScheme of ['light','dark']){
    await st.emulateMedia({colorScheme});
    for(const name of Object.keys(scenes)){
     if(name==='macphone')continue;
     states.set(scenes[name]());await st.mouse.move(1,1);await sleep(150);await ready(st);
     check(await st.evaluate(()=>[...document.querySelectorAll('.cup .chip')].every(c=>[c,...c.children].every(e=>getComputedStyle(e).display==='none'||e.scrollWidth<=e.clientWidth+1)&&c.getBoundingClientRect().right<=c.closest('.cup').getBoundingClientRect().right-8)),`${name} ${kind}: a state chip is cut off`);
     check(await st.evaluate(()=>{const t=[...document.querySelectorAll('.cup .chip')].map(c=>c.getBoundingClientRect().top+c.offsetHeight/2);for(const a of document.querySelectorAll('.cup .slot-age,.cup .slot'))if(getComputedStyle(a).display!=='none')t.push(a.getBoundingClientRect().top+a.offsetHeight/2);return t.every(v=>Math.abs(v-t[0])<=1.5);}),`${name} ${kind}: chips misaligned`);
     if(kind==='phone')check(!await st.evaluate(()=>document.documentElement.scrollWidth>innerWidth),`${name} phone overflow`);
     await shot(st,`state/${kind}-${colorScheme}-${name}.png`);
    }
   }
  }
  await st.close();
  // The Mac popover in state mode: single column with the operation card, heights still reported
  const pop=await browser.newPage({viewport:{width:380,height:800}});pop.on('pageerror',e=>errors.push(e.message));
  await pop.addInitScript(()=>{window.__sizes=[];window.webkit={messageHandlers:{boseSize:{postMessage:m=>window.__sizes.push(m.height)}}};});
  await wire(pop);states.set(scenes.connecting());await pop.goto(base+'/?view=popover');await pop.locator('#op .step.active').waitFor();await ready(pop);
  check(!await pop.evaluate(()=>document.documentElement.scrollWidth>innerWidth),'Popover state overflow');
  check(await pop.evaluate(()=>window.__sizes.length>0),'Popover height reported in state mode');
  await shot(pop,'state/popover-light-connecting.png');await pop.close();
  states=null;
 }

 check(maxOpen<=1,'One mutation at a time toward the controller, max open '+maxOpen);
 check(!errors.length,errors.join('\n'));
 console.log(`GUI checked: offline/live/cached, light+dark, phone+desktop; pending connect/disconnect; render-from-state; overview fallback; failure revert; ANC slider release + coalescing; ANC switch off; replace via cups; settings dialog; no JS errors or mobile overflow; here-controller footer; Mac popover mode (single column, height report, open window); Use here through ${contract.scenarios.length} contract scenarios + popover source, row contract text, Android bridge; /api/state long-poll: chips, steps, timings, result, auto-clear, retry, choose/cancel, Move-to targets, unreachable reasons, 404 fallback, popover; instant input: queued Connect/Disconnect/Use here/Move-to (latest wins, cancel, failure revert), noise held behind a change or switch (sent after, dropped when unreachable), one mutation at a time.`);
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1);});
