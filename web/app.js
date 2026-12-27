'use strict';
// ---- machines:begin ---- Pure state machines (docs/state-machines.md, machines 2-5). No DOM here:
// tests/web_machines.cjs runs this block in node. Each machine is one state value and one transition function, its only
// writer; an event a state does not take returns the same state.
const IDLE=Object.freeze({kind:'idle'});
// 2. Interaction: idle | choosing{address} (Connect with both slots full: pick the slot) | offer{slots} (Use here was
// busy: Replace per slot) | mutating{action,address,replace,label,here} (an /api/override or /api/switch?wait in flight).
function interact(s,e){
 switch(e.type){
  case 'pick':if(s.kind==='mutating')return s;return s.kind==='choosing'&&s.address===e.address?IDLE:{kind:'choosing',address:e.address};
  case 'cancel':return s.kind==='choosing'||s.kind==='offer'?IDLE:s;
  case 'drop-choice':return s.kind==='choosing'?IDLE:s; // a refresh or a switch tap ends a slot choice, not a Use here offer
  case 'start':if(s.kind==='mutating')return s;return {kind:'mutating',action:e.action,address:e.address,replace:e.replace||null,label:e.label||null,here:!!e.here};
  case 'busy':return s.kind==='mutating'&&s.here?{kind:'offer',slots:Array.isArray(e.slots)?e.slots:[]}:s;
  case 'settled':return s.kind==='mutating'?IDLE:s;
 }
 return s;
}
// 3. Use-here tap on the shared state: idle | posting{tap} (shown at once until POST /api/switch answers) |
// refused{fail} (the controller never took it). A snapshot that carries an operation replaces a refusal.
function tapper(s,e){
 switch(e.type){
  case 'tap':return s.kind==='posting'?s:{kind:'posting',tap:e.tap};
  case 'answered':return s.kind==='posting'?IDLE:s;
  case 'refused':return s.kind==='posting'?{kind:'refused',fail:e.fail}:s;
  case 'operation':return s.kind==='refused'?IDLE:s;
 }
 return s;
}
// The operation a POST /api/switch reply carries, folded into the last snapshot, unless that snapshot is newer (higher
// seq) and already holds an operation started no earlier. A restarted controller counts seq from 0 again: start times
// still order its operations.
function foldAccepted(snap,snapSeq,reply){
 const o=reply?.operation,cur=snap?.operation;if(!o)return snap;
 if(cur&&reply.seq!=null&&snapSeq!=null&&reply.seq<snapSeq&&(cur.started_at||0)>=(o.started_at||0))return snap;
 return {...snap,operation:o};
}
// 4. Link to the controller's GET /api/state: boot | live | lost (long-poll failing, retried with backoff) | legacy
// (no /api/state: overview polling). Legacy is final; at boot any failure means legacy.
function linker(s,e){
 if(s==='legacy')return s;
 switch(e){
  case 'snapshot':return 'live';
  case 'error':return s==='boot'?'legacy':'lost';
  case 'gone':return 'legacy';
 }
 return s;
}
// 5. Noise writer: idle | waiting{queued} (throttle gap) | held{queued} (a connection change or switch runs: sent when it
// ends) | sending{sent,queued}. The newest input is always the one sent next; a failure, or a held value whose change
// ended with the headset out of reach (drop), falls back to the verified headset value.
function noiser(s,e){
 switch(e.type){
  case 'input':return s.kind==='sending'?{...s,queued:e.value}:s.kind==='held'?{kind:'held',queued:e.value}:{kind:'waiting',queued:e.value};
  case 'hold':return s.kind==='waiting'?{kind:'held',queued:s.queued}:s;
  case 'resume':return s.kind==='held'?{kind:'waiting',queued:s.queued}:s;
  case 'drop':return s.kind==='held'?IDLE:s;
  case 'send':return s.kind==='waiting'?{kind:'sending',sent:s.queued,queued:null}:s;
  case 'ok':return s.kind!=='sending'?s:s.queued?{kind:'waiting',queued:s.queued}:IDLE;
  case 'fail':return IDLE;
 }
 return s;
}
function noiseShown(s){return s.kind==='idle'?null:s.queued||s.sent;}
// 6. Intent queue: idle | queued{intent}. One connection intent ({action:'connect'|'disconnect'|'here'|'switch', address,
// replace, target}) held while other work runs. The latest wins; the same intent again cancels it; release hands it on.
function intentKey(i){return i?[i.action,i.address||'',i.replace||'',i.target||''].join('|'):'';}
function intents(s,e){
 switch(e.type){
  case 'hold':return s.kind==='queued'&&intentKey(s.intent)===intentKey(e.intent)?IDLE:{kind:'queued',intent:e.intent};
  case 'cancel':case 'release':return IDLE;
 }
 return s;
}
// What runs next. One request toward the controller at a time: a connection change or switch (change), else a noise
// write (sending). When both wait, the queued intent goes first; a noise value waiting behind it is held.
// w: {change, noise: noiser state, intent: intents state, live}. Returns wait | hold-noise | intent | resume-noise |
// drop-noise | noise | idle.
function schedule(w){
 if(w.change)return w.noise.kind==='waiting'?'hold-noise':'wait';
 if(w.noise.kind==='sending')return 'wait';
 if(w.intent.kind==='queued')return 'intent';
 if(w.noise.kind==='held')return w.live?'resume-noise':'drop-noise';
 if(w.noise.kind==='waiting')return 'noise';
 return 'idle';
}
// The intended result drawn over the verified slots: the change in flight (pend 'flight') and the queued intent (pend
// 'queued'). slots: [{address|null, st}] with st connected | free | a controller state. Pure: verified data is never
// changed here, so a late reply can only update the layer underneath.
function overlaySlots(slots,flight,queued){
 const out=slots.map(s=>({...s,address:s.address||null,was:s.address||null,pend:null,replacing:null,here:false}));
 for(const [a,how] of [[flight,'flight'],[queued,'queued']]){
  if(!a||!a.address)continue;
  if(a.action==='disconnect'){const s=out.find(s=>s.address===a.address&&s.st==='connected'&&!s.pend);if(s){s.st='disconnecting';s.pend=how;}continue;}
  if(a.action!=='connect'&&a.action!=='here')continue;
  if(out.some(s=>s.address===a.address&&(s.st==='connected'||s.st==='connecting')))continue; // already holds a slot
  let i=a.replace?out.findIndex(s=>s.address===a.replace&&s.st!=='free'):out.findIndex(s=>s.st==='free'&&!s.pend);
  if(i<0&&!a.replace)i=out.findIndex(s=>s.st==='disconnecting'); // the slot a pending disconnect frees
  if(i<0)continue;
  const old=out[i];out[i]={...old,address:a.address,st:'connecting',pend:how,here:!!a.here,replacing:a.replace||(old.st==='disconnecting'?old.address:null)};
 }
 return out;
}
// 7. Roles save (Save devices in the settings dialog): idle | wanted{roles} (pressed while other work runs: sent when it
// ends) | sending{roles} (POST /api/roles in flight). A second press changes nothing; closing the dialog drops a wanted save.
function rolesSaver(s,e){
 switch(e.type){
  case 'save':return s.kind==='idle'?{kind:'wanted',roles:e.roles}:s;
  case 'send':return s.kind==='wanted'?{kind:'sending',roles:s.roles}:s;
  case 'done':case 'fail':return s.kind==='sending'?IDLE:s;
  case 'drop':return s.kind==='wanted'?IDLE:s;
 }
 return s;
}
// The release check (docs/state-machines.md 6b): a released intent against the verified devices [{address,connected}].
// Returns {decision: run | already-connected | already-disconnected | busy | unreachable, body}; body is the request to send
// (only for run). A switch or Use here always runs: the controller reads the headset itself first.
function releaseCheck(i,devices,live){
 if(i.action==='switch')return {decision:'run',body:{action:'switch',target:i.target,...(i.replace?{replace:i.replace}:{})}};
 if(i.action==='here')return {decision:'run',body:{action:'here',...(i.replace?{replace:i.replace}:{})}};
 const d=devices.find(x=>x.address===i.address);
 if(!d||!live)return {decision:'unreachable',body:null};
 if(i.action==='disconnect')return d.connected?{decision:'run',body:{action:'disconnect',address:i.address}}:{decision:'already-disconnected',body:null};
 if(d.connected)return {decision:'already-connected',body:null};
 const replace=i.replace&&devices.find(x=>x.address===i.replace)?.connected?i.replace:null;
 if(devices.filter(x=>x.connected).length>=2&&!replace)return {decision:'busy',body:null};
 return {decision:'run',body:{action:'connect',address:i.address,...(replace?{replace}:{})}};
}
// Status line for a release decision (tests/machine-tables.json release_check.texts); no trailing period.
function releaseText(decision,name,action){
 return decision==='already-connected'?`${name} is already connected`:decision==='already-disconnected'?`${name} is already disconnected`
  :`${action==='connect'?'Connect':'Disconnect'} not sent: the headphones aren’t reachable now`;
}
// Each connected device keeps the cup (slot index) it already occupied: a pure function of the order and the devices.
function settleSlots(order,devices){
 const connected=(devices||[]).filter(d=>d.connected).map(d=>d.address);
 const next=order.map(a=>connected.includes(a)?a:null);
 for(const a of connected)if(!next.includes(a)){const i=next.indexOf(null);if(i>=0)next[i]=a;}
 return next;
}
// ---- View models (docs/state-machines.md 17c). One plain object per screen, built by a pure function from either source
// and drawn by one renderer per region: viewFromOverview reads GET /api/overview (the legacy link: Android page, Mac
// popover and window, older controllers), viewFromSnapshot the GET /api/state snapshot (the PC hub). What only one source
// has is a field: an undefined region (op in overview mode, choice in snapshot mode) is left as drawn.
// {header:{dot,countHidden?,forms:[[count,status]]}, here:{hidden,pressed,queued,busy,text,aria}, choice, op, chips,
//  cups:[{n,empty,cls,head:{chip?,led,word,age?},slotAge,address,icon,name,tag:{text,here},act,pend,for}],
//  devices:{empty:{title,text}}|{rows:[{address,icon,name,sub:{text,cls,led,age,prefix},btn}]},
//  controllers:null|{list,title,items:[[label,word]]}}
const labels={pc:'PC',phone:'Phone',mac:'Mac'};
const roleIds=['pc','phone','mac'];
const MSG={pending:'Connecting…',replacing:'Replacing {label}…',ok:'Playing on Bose 700',busy:'Both slots busy · choose one to replace',replace:'Replace {label}',retry_hint:' · tap to retry',
 errors:{unreachable:'Couldn’t reach the headphones',timeout:'Took too long to switch',unverified:'The headphones didn’t confirm the switch',keep_one:'Can’t replace that one: keep a phone, PC or Mac connected',no_audio:'Connected, but no sound from the headphones',audio_not_moved:'Headphones connected, but PC audio didn’t switch',forgotten:'The headphones forgot this PC · hold their Bluetooth button until “Ready to connect”',adapter_stuck:'This PC’s Bluetooth is stuck · turn it off and on'}};
const QUEUED_HERE='Use here queued · tap to cancel';
const SOURCE_WORDS={desk:'the desk bar',couch:'the couch',web:'the dashboard','mac-popover':'the Mac','mac-menu':'the Mac','android-app':'the phone','android-tile':'the phone',omarchy:'the PC popup',repair:'a re-pair'};
const CHIP={connected:['Connected','ok'],connecting:['Connecting…','pending'],releasing:['Releasing…','pending'],disconnecting:['Disconnecting…','pending'],free:['Free','idle'],unknown:['Unknown','idle'],disconnected:['Not connected','idle']};
function roleWord(role){return role==='phone'?'phone':labels[role];}
function theRole(role,here){return role===here?'this '+roleWord(role):'the '+(roleWord(role)||'device');}
function roleIn(roles,address){return roleIds.find(k=>(roles||{})[k]===address);}
// Device kind: tests/machine-tables.json device_kinds (role first, then name rules; no match: 'device').
const KIND_ROLES={pc:'desktop',mac:'laptop',phone:'phone'};
const KIND_NAMES=[[/\btv\b|television/,'tv'],[/\bphone|iphone|pixel|galaxy|android/,'phone'],[/mac|book|laptop/,'laptop'],[/\bpc\b|desktop|tower/,'desktop']];
function iconOf(name,role){if(KIND_ROLES[role])return KIND_ROLES[role];const n=(name||'').toLowerCase();for(const [re,k] of KIND_NAMES)if(re.test(n))return k;return 'device';}
function clock(epoch){return new Date(epoch*1000).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});}
// Older than today: say the day too, so a days-old slot view never reads as current.
function stamp(epoch){const d=new Date(epoch*1000);return d.toDateString()===new Date().toDateString()?clock(epoch):d.toLocaleDateString([],{weekday:'short',day:'numeric',month:'short'})+' '+clock(epoch);}
function agoText(sec){if(sec==null)return '';if(sec<3)return 'just now';if(sec<60)return `${Math.round(sec)} s ago`;if(sec<3600)return `${Math.round(sec/60)} min ago`;return 'at '+clock(Date.now()/1000-sec);}
function secs(v){return (Math.round(v*10)/10).toFixed(1)+' s';}
// Words for a slot drawn as an intended result: in flight (sent, waiting for the headset) or queued (not sent yet).
function pendWords(s){
 if(s.pend==='queued')return s.st==='disconnecting'?'Disconnects next':s.here?'Moves here next':'Connects next';
 return s.st==='disconnecting'?'Disconnecting…':s.st==='releasing'?'Releasing…':s.here?'Moving here…':'Connecting…';
}
// Why a controller cannot read the headset, in a word or two (state-machine.md §1 "unreachable": each controller's reason).
function reasonWord(reason){
 const e=String(reason||'');
 if(/ConnectionRefused/.test(e))return 'app not running';
 if(/Timeout|timed out/i.test(e))return 'no answer';
 if(!e||/^Controller unavailable/.test(e))return 'offline';
 return e;
}
// The legacy overview shape of a snapshot, so ANC, settings and per-row Connect keep their existing code.
function overviewFrom(s,here){
 const h=s.headset||{},slots=(s.slots||[]).filter(x=>x.address),seen=new Set(slots.map(x=>x.address));
 const all=[...slots,...(s.devices||[]).filter(d=>d.address&&!seen.has(d.address))];
 const roles={};for(const d of all)if(roleIds.includes(d.role))roles[d.role]=d.address;
 return {here,reachable:!!h.reachable,cached:!h.reachable,battery:h.battery??null,noise:h.noise||null,roles,observed:null,
  devices:all.map(d=>({address:d.address,name:d.name||d.label||'Device',connected:d.state==='connected'||d.state==='releasing'})),controllers:[]};
}
const NO_DEVICES={title:'No saved devices found',text:'Pair your devices in the headset’s Bluetooth settings.'},UNAVAILABLE={title:'Headset unavailable',text:'Turn on the headset and keep it near one of your controllers.'};
function devName(devs,a){return devs.find(d=>d.address===a)?.name||'device';}
// The device part of a cup: x an overlaid slot (pend set), d {address,name,role,icon}. pend: what the pending part draws.
function cupDevice(x,i,d,here,devs){
 const tag=x.replacing?{text:`Replacing ${devName(devs,x.replacing)}`}:d.role&&d.role===here?{text:'This '+roleWord(d.role),here:true}:{text:labels[d.role]||''};
 return {n:i+1,empty:false,address:d.address,icon:d.icon,name:d.name,tag,
  pend:x.pend?{queued:x.pend==='queued',leaving:x.st!=='connecting',words:pendWords(x),aria:`Cancel the queued ${x.st==='disconnecting'?'disconnect of':'connection of'} ${d.name}`}:null};
}
const connectBtn=(address,name)=>({cls:'btn connect',text:'Connect',live:true,aria:`Connect ${name}`,on:'connect',arg:address});
const pressedBtn=name=>({cls:'btn connect pressed',text:'Connect',pressed:true,aria:`Connect ${name}`,on:'unchoose'});
// s: the overview; c: {order: cup order (settleSlots), flight, queued, choosing, offer, now and receivedAt (ms)}.
function viewFromOverview(s,c){
 const devs=s.devices||[],roles=s.roles||{},reachable=!!s.reachable,live=reachable&&!s.cached,unreach=!!(s.cached&&s.checked);
 const find=a=>devs.find(d=>d.address===a),f=c.flight,q=c.queued;
 // One line under the title: forms from longest to shortest (the renderer drops words, never the time, until it fits).
 const t=s.observed?s.observed*1000:c.receivedAt,sec=Math.max(0,(c.now-t)/1000),m=Math.round(sec/60);
 const ago=sec<60?'just now':m<60?`${m} min ago`:`at ${clock(t/1000)}`,slots=`${devs.filter(d=>d.connected).length} of 2`,known='last known '+(s.observed?stamp(s.observed):'earlier');
 const header={dot:live?'led':'led idle',countHidden:!(s.cached||reachable)||!devs.length||unreach,
  forms:unreach?[['','Not reachable · '+known],['',known]]:s.cached?[[slots,known]]:reachable?[[slots+' connected','Live · '+ago],[slots,'Live · '+ago],[slots,'Live']]:[[slots,'Headset not reachable']]};
 const hereAddr=roles[s.here],mine=!!f?.here,waitHere=q?.action==='here';
 const here=!hereAddr?{hidden:true}:{hidden:false,pressed:mine,queued:waitHere&&!mine,busy:String(mine),text:mine?(f.replace?MSG.replacing.replace('{label}',f.label):MSG.pending):waitHere?QUEUED_HERE:'Use here'};
 if(hereAddr)here.aria=mine?here.text:waitHere?'Cancel the queued Use here':'Use here: move the headphones to this '+(roleWord(s.here)||'device');
 const target=c.choosing&&find(c.choosing);
 const choice=c.offer?{slots:c.offer,text:MSG.busy}:target?{text:`Both slots are in use. Choose which connection ${target.name} replaces.`}:null;
 const over=overlaySlots(c.order.map(a=>({address:a,st:a?'connected':'free'})),f,q);
 const cups=over.map((x,i)=>{
  const dd=x.address?find(x.address):null;
  if(!dd){const last=s.cached&&!unreach;return {n:i+1,empty:true,cls:live?'open':'unknown',head:{led:'led idle',word:live?'Open':last?'Last known':'Unknown'},name:live||last?'Open slot':'Not known',tag:{text:live?'Connect a saved device':last?'Refresh to check':'Headset not reachable'}};}
  const role=roleIn(roles,dd.address),aim=!!c.choosing&&x.st==='connected'&&!x.pend,word=s.cached?'Last known':'Connected';
  const cup=cupDevice(x,i,{address:dd.address,name:dd.name,role,icon:iconOf(dd.name,role)},s.here,devs);
  cup.head=x.pend?{led:x.pend==='queued'?'led queued':'led pending',word:pendWords(x)}:{led:s.cached&&!aim?'led idle':'led',word};
  cup.act=x.pend?'pend':aim?'target':'disconnect';if(aim)cup.for=c.choosing;return cup;
 });
 let devices;
 if(!devs.length)devices={empty:reachable?NO_DEVICES:UNAVAILABLE};
 else{
  // a device being connected already shows in its cup as pending, so it leaves the list until the change settles or reverts
  const inCup=new Set(over.filter(x=>x.pend&&x.st==='connecting').map(x=>x.address));
  const saved=devs.filter(d=>!d.connected&&!(f?.action==='connect'&&f.address===d.address)&&!inCup.has(d.address));
  devices=!saved.length?{empty:{title:'Every saved device holds a slot',text:'Disconnect one above to free a slot.'}}:{rows:saved.map(d=>{
   const role=roleIn(roles,d.address),row={address:d.address,icon:iconOf(d.name,role),name:d.name};
   // queued with no cup to draw it in: it asks on release
   if(q?.action==='connect'&&q.address===d.address)return {...row,sub:{text:'Connects next · asks which slot to replace',cls:'pend'},btn:{cls:'btn connect queued',ring:true,aria:`Cancel the queued connect of ${d.name}`,on:'cancel'}};
   if(c.choosing===d.address)return {...row,sub:{text:'Choose a slot above to replace',cls:'pend'},btn:pressedBtn(d.name)};
   return {...row,sub:{text:`Saved · not connected${role?' · '+labels[role]:''}`},btn:connectBtn(d.address,d.name)};
  })};
 }
 // The controller serving this page is here whenever it just read the headset live, whatever its own list says.
 const list=s.controllers||[],hereLive=!!(s.here&&live);
 const word=(id,k)=>!k?'not set up':k.reachable?'available':k.checking?(find(roles[id])?.connected?'connected':'checking…') // its device in a slot: plainly connected
  :k.link===false?'not connected':(e=>e&&!/Controller unavailable/.test(e)?'can’t reach headset':reasonWord(e))(String(k.error||''));
 const controllers=!list.length&&!hereLive?null:{list:false,items:roleIds.map(id=>{const k=list.find(x=>x.controller===id);return [labels[id],id===s.here&&(hereLive||k?.reachable!==false)?'here':word(id,k)];})};
 return {header,here,choice,chips:false,cups,devices,controllers};
}
// snap: the GET /api/state snapshot; c: {here (the controller serving this page), link, running (an operation runs), op
// (the operation shown), source, now (server s), elapsed (s since the snapshot arrived), flight, queued, choosing}.
function viewFromSnapshot(snap,c){
 const h=snap.headset||{},o=overviewFrom(snap,c.here),f=c.flight,q=c.queued,all=snap.slots||[];
 const n=all.filter(x=>x.state==='connected').length,age=h.read_age==null?null:h.read_age+c.elapsed,read=agoText(age);
 const via=h.via?(h.via===c.here?'this '+roleWord(h.via):labels[h.via]||h.via):'a controller';
 const header={dot:c.link==='lost'?'led checking':c.running?'led pending':h.reachable?'led':'led idle',
  forms:c.link==='lost'?[['','Reconnecting to the controller…']]:!h.reachable?[['','Not reachable'+(age!=null?' · last read '+read:'')],['','Not reachable']]
   :[[`${n} of 2 connected`,`Live via ${via} · read ${read}`],[`${n} of 2`,`Live via ${via} · read ${read}`],[`${n} of 2`,`via ${via} · read ${read}`],[`${n} of 2`,`via ${via}`],[`${n} of 2`,'Live']]};
 const waitHere=q?.action==='switch'&&q.target===c.here;
 const here={hidden:!o.roles[c.here]||!!c.op,pressed:false,queued:waitHere,busy:null,text:waitHere?QUEUED_HERE:'Use here',aria:waitHere?'Cancel the queued Use here':'Use here: move the headphones to '+theRole(c.here,c.here)};
 const raw=all.slice(0,2);while(raw.length<2)raw.push({state:'free'});
 // This page's Connect / Disconnect in flight (POST /api/override) and its queued intent, drawn over the controller's slots.
 const over=overlaySlots(raw.map(x=>({...x,st:x.state})),f,q);
 const cups=over.map((x0,i)=>{
  const st=x0.st,addr=x0.address;
  // the controller's own connecting / releasing marks are in flight too
  const pend=x0.pend||(st==='connecting'||st==='releasing'?'flight':null),x={...x0,pend};
  const [word,tone]=CHIP[st]||CHIP.unknown,stale=st==='unknown'&&x.age!=null?{raw:x.age,text:agoText(x.age+c.elapsed)}:null;
  const head=pend?{chip:'chip '+(pend==='queued'?'queued':'pending'),led:'led '+(pend==='queued'?'queued':'pending'),word:pendWords(x)}
   :{chip:'chip '+tone,led:'led'+(tone==='ok'?'':tone==='pending'?' pending':' idle'),word,age:stale};
  if(!addr){const unk=st==='unknown';return {n:i+1,empty:true,cls:unk?'unknown':'open',head,slotAge:stale,name:unk?'Not known':'Open slot',tag:{text:unk?'Headset not reachable':'Connect a saved device'}};}
  const was=addr===x.was,nm=was?x.name||x.label:devName(o.devices,addr);
  const cup=cupDevice(x,i,{address:addr,name:nm||'Device',role:was?x.role:roleIn(o.roles,addr),icon:iconOf(nm,roleIn(o.roles,addr))},c.here,o.devices);
  const aim=!!c.choosing&&st==='connected'&&!pend;
  cup.head=head;cup.slotAge=stale;cup.act=pend?'pend':aim?'target':st==='connected'?'disconnect':'stale';if(aim)cup.for=c.choosing;return cup;
 });
 const inSlot=new Set(all.filter(x=>x.address).map(x=>x.address)),inCup=new Set(over.filter(x=>x.pend&&x.st==='connecting').map(x=>x.address));
 const rows=(snap.devices||[]).filter(d=>d.address&&!inSlot.has(d.address)&&!(f?.action==='connect'&&f.address===d.address)&&!inCup.has(d.address));
 const devices=!rows.length?{empty:inSlot.size?{title:'Every saved device holds a slot',text:'Disconnect one to free a slot.'}:h.reachable?NO_DEVICES:UNAVAILABLE}:{rows:rows.map(d=>{
  const role=roleIds.includes(d.role)?d.role:null,name=d.name||d.label||'Device',choosingHere=c.choosing===d.address;
  const waiting=!!role&&(q?.action==='switch'&&q.target===role||q?.action==='here'&&role===c.here);
  const sub=choosingHere?{text:'Choose a slot above to replace',cls:'pend'}:waiting?{text:'Queued · goes next',led:'queued',cls:'pend queued'}:d.state==='connecting'?{text:'Connecting…',cls:'pend'}
   :d.state==='unknown'?{text:'Unknown · '+agoText((d.age??0)+c.elapsed),...(d.age!=null?{age:d.age,prefix:'Unknown · '}:{})}:{text:`Saved · not connected${role?' · '+labels[role]:''}`};
  // A role device is a switch target: the controller releases a slot if needed (keeping the phone) and connects it.
  const btn=role?{cls:waiting?'btn connect queued':'btn connect',sw:true,on:'switch',arg:role,...(waiting?{ring:true,aria:`Cancel the queued move to ${theRole(role,c.here)}`}:{text:role===c.here?'Use here':'Move to '+roleWord(role),aria:`Move the headphones to ${theRole(role,c.here)}`})}
   :choosingHere?pressedBtn(name):connectBtn(d.address,name);
  return {address:d.address,icon:iconOf(d.name,roleIn(o.roles,d.address)),name,sub,btn};
 })};
 // Per controller: whether it reads the headset now, or why not; a long reason (or none reaches it) makes it a list.
 const ctl=(h.controllers||[]).filter(k=>roleIds.includes(k.id)),word=k=>k.state==='here'?'reads the headset':k.state==='available'?'available':reasonWord(k.reason);
 const controllers=!ctl.length?null:{list:!(h.reachable&&!ctl.some(k=>k.state==='offline'&&k.reason&&reasonWord(k.reason).length>16)),title:h.reachable?'Controllers':'No controller reaches the headset',items:ctl.map(k=>[labels[k.id],word(k)])};
 // What the controller's state shows now, so the next move after a failed switch is obvious.
 const held=all.filter(x=>x.state==='connected').map(x=>x.role===c.here?'this '+roleWord(x.role):x.label||x.name);
 return {header,here,op:opView(c.op,c,held),chips:true,cups,devices,controllers};
}
// Operation card: the steps of the one switch running anywhere (this page, the desk, the couch, the phone…).
function opView(o,c,held){
 if(!o)return null;
 const res=o.result,choosing=o.phase==='choose'&&!res,target=theRole(o.target,c.here);
 const steps=(o.steps||[]).filter(x=>x.name!=='choose'),failed=res&&!res.ok?steps.find(x=>x.state==='failed'):null;
 const timer=since=>({since,text:secs(Math.max(0,c.now-since))});
 return {cls:'op '+(res?(res.ok?'ok':'failed'):choosing?'choosing':'run'),title:res?(res.ok?'Moved to '+target:'Didn’t move to '+target):'Moving to '+target,
  time:res?(res.ok?null:{text:secs(res.seconds||0)}):o.started_at?timer(o.started_at):null,
  src:o.source&&o.source!==c.source&&SOURCE_WORDS[o.source]?'Started on '+SOURCE_WORDS[o.source]:null,
  steps:steps.map(x=>({state:x.state,label:x.label+(x.state==='active'?'…':''),why:x===failed&&res.text?res.text:null,aria:`${x.label}: ${x.state}${x.seconds!=null?', '+secs(x.seconds):''}`,
   time:x.state==='done'||x.state==='failed'?(x.seconds!=null?{text:secs(x.seconds)}:null):x.state==='active'&&x.since?timer(x.since):null})),
  choose:choosing?{target:o.target,choices:o.choices||[]}:null,
  // the reason of a failed step is on that step
  result:res?{ok:!!res.ok,target:o.target,text:res.ok?`${res.text||MSG.ok} · ${secs(res.seconds||0)}`:failed?(held.length?'Still on '+held.join(' and '):'Not connected anywhere'):(res.text||MSG.errors[res.error_key]||MSG.errors.unreachable)}:null};
}
// ---- machines:end ----
const $=id=>document.getElementById(id);
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
const darkScheme=matchMedia('(prefers-color-scheme: dark)');
const popover=document.documentElement.classList.contains('popover'); // Mac menu-bar popover, set in index.html

// Confirmed state from the headset (or cache), plus client-side intent layered on top of it.
let state=null;          // last overview-shaped object we received
let ui=IDLE;             // the interaction machine (interact): written only by uiSend
function uiSend(e){ui=interact(ui,e);}
function mut(){return ui.kind==='mutating'?ui:null;}            // connect/disconnect or Use here in flight
function choosingAddr(){return ui.kind==='choosing'?ui.address:null;} // address waiting for a slot to replace
function offerSlots(){return ui.kind==='offer'?ui.slots:null;}     // Use here was busy: {address,label} per slot
let mutations=0;         // counts started changes: an overview reply requested before the latest one is stale
let refreshing=false;
let refreshWanted=false; // Refresh pressed while work runs: read once it ends (pump), so it cannot read a half-made change
let slotOrder=[null,null];
let receivedAt=0;
const anc={m:IDLE,lastStart:-1e9,timer:0,dragging:false}; // m: the noise writer machine (noiser)
let iq=IDLE;             // the intent queue (intents): written only by queueSend
function queueSend(e){iq=intents(iq,e);}
function queued(){return iq.kind==='queued'?iq.intent:null;}
let rs=IDLE;             // the roles save (rolesSaver): written only by rolesSend
function rolesSend(e){rs=rolesSaver(rs,e);renderSave();}


// ---- Transport: Android bridge or fetch ----
// One request function. Every request has a deadline, so a hung one can never hold the queue (docs/state-machines.md 6b
// "Deadlines"). A rejection says why: e.timedOut (no answer in time), e.reply (the controller answered with an error body).
const TIMED_OUT='Controller timed out. Refresh before trying again.';
const NOISE_GAP=250; // ms between noise writes (tests/machine-tables.json timing)
const DEADLINE={change:160000,noise:20000,read:30000,accept:15000,pollGrace:10000}; // a change may wait out a 150 s switch
function deadlineFor(path,body){return path==='/api/override'?(body?.action==='noise'?DEADLINE.noise:DEADLINE.change):DEADLINE.read;}
let seq=0;const bridgeCalls=new Map();
window.finishRequest=(id,json)=>{const p=bridgeCalls.get(id);if(p){bridgeCalls.delete(id);p.resolve(JSON.parse(json));}};
function failure(message,extra){return Object.assign(new Error(message),extra);}
function request(path,{body,timeout=deadlineFor(path,body)}={}){
 if(window.Android){return new Promise((resolve,reject)=>{const id=String(++seq);const timer=setTimeout(()=>{bridgeCalls.delete(id);reject(failure(TIMED_OUT,{timedOut:true}));},timeout);
  bridgeCalls.set(id,{resolve:r=>{clearTimeout(timer);if(r.error)reject(failure(r.error,{reply:r}));else resolve(r);}});const json=body?JSON.stringify(body):'';
  Android.request(id,path.split('?')[0],json);});} // in-process: Core.dispatch matches bare paths and always waits
 const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),timeout);
 return fetch(path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},cache:body?undefined:'no-store',body:body?JSON.stringify(body):undefined,signal:abort.signal})
  .then(async r=>{const d=await r.json().catch(()=>null);if(!r.ok||!d||d.error)throw failure(d?.error||'Request failed',{status:r.status,reply:d});return d;})
  .catch(e=>{throw e.name==='AbortError'?failure(TIMED_OUT,{timedOut:true}):e;}).finally(()=>clearTimeout(timer));
}

// ---- Small helpers ----
function node(tag,cls,text){const el=document.createElement(tag);if(cls)el.className=cls;if(text!==undefined)el.textContent=text;return el;}
function icon(name){const ns='http://www.w3.org/2000/svg';const svg=document.createElementNS(ns,'svg');svg.setAttribute('class','i');svg.setAttribute('aria-hidden','true');const use=document.createElementNS(ns,'use');use.setAttribute('href','#i-'+name);svg.append(use);return svg;}
function message(text,error=false){const m=$('message');m.replaceChildren();m.className='status'+(error===true?' error':error==='pending'?' pend':'');if(!text)return;if(error==='pending')m.append(node('span','led pending'));else if(error!=='info')m.append(icon(error?'alert':'check'));m.append(node('span','',text));}
function live(){return !!(state&&state.reachable&&!state.cached);}
// A live check just ran and no controller could read the headset: the slots shown are only last known.
function unreachable(){return !!(state&&state.cached&&state.checked);}
function roles(){return (state&&state.roles)||{};}
function deviceByAddress(a){return state?.devices?.find(d=>d.address===a);}
function nameOf(a){return deviceByAddress(a)?.name||'device';}

// ---- Render: one renderer per region, drawing only the view model (viewFromOverview / viewFromSnapshot) ----
// slotOrder is settled when a state is adopted, never in render: each connected device keeps the cup it occupied.
function view(){
 const ui={flight:mut(),queued:queued(),choosing:choosingAddr()};
 return stateMode()?viewFromSnapshot(ST.snap,{...ui,here:ST.here,link:ST.link,running:opRunning(),op:shownOp(),source:switchSource(),now:serverNow(),elapsed:since()})
  :viewFromOverview(state,{...ui,order:slotOrder,offer:offerSlots(),now:Date.now(),receivedAt});
}
function shown(){return stateMode()?!!ST.snap:!!state;}
function render(){
 if(!shown())return;
 const v=view();
 drawHeader(v.header);renderBattery(state.battery);drawHere(v.here);if(v.choice!==undefined)drawChoice(v.choice);if(v.op!==undefined)drawOp(v.op);
 drawCups(v);drawDevices(v.devices);drawControllers(v);renderNoise();syncControls();reportSize();
}
function renderHeader(){if(shown())drawHeader(view().header);}

function renderBattery(battery){
 $('battery-wrap').hidden=battery==null;
 if(battery!=null){$('battery').textContent=battery+'%';$('battery-wrap').setAttribute('aria-label',`Battery ${battery} percent`);$('battery-fill').setAttribute('width',String(Math.max(1,Math.round(11*battery/100))));}
}
// One line under the title: drop words (never the time) until it fits.
function drawHeader(h){
 const count=$('slot-count'),status=$('headset-status'),sub=count.parentElement;
 $('live-dot').className=h.dot;if(h.countHidden!=null)count.hidden=h.countHidden;
 const line=parseFloat(getComputedStyle(sub).lineHeight)||18;
 for(const [c,t] of h.forms){count.textContent=c;if(h.countHidden==null)count.hidden=!c;status.textContent=t;if(sub.offsetHeight<line*1.5)break;}
}
// The one-tap primary action. It works from cached state too: the controller reads the headset itself first.
function drawHere(h){
 $('here').hidden=h.hidden;if(h.text==null)return;
 const b=$('use-here');b.classList.toggle('pressed',h.pressed);b.classList.toggle('queued',h.queued);
 if(h.busy==null)b.removeAttribute('aria-busy');else b.setAttribute('aria-busy',h.busy);b.textContent=h.text;b.setAttribute('aria-label',h.aria);
}
function drawChoice(ch){
 const box=$('choose'),opts=$('choose-options');
 box.hidden=!ch;box.classList.toggle('slots',!!ch?.slots);opts.replaceChildren();if(!ch)return;
 $('choose-text').textContent=ch.text;
 for(const s of ch.slots||[]){const b=node('button','btn connect',MSG.replace.replace('{label}',s.label));b.type='button';b.onclick=()=>useHere(s.address);opts.append(b);}
}
function pendingPill(text){const p=node('div','pill pending');p.append(node('span','spin'),node('span','',text));p.setAttribute('aria-busy','true');return p;}
// A dated text the tick keeps current: data-age is the age it had when the snapshot came, data-prefix what goes before it.
function aged(el,a,prefix){el.dataset.age=String(a);if(prefix!=null)el.dataset.prefix=prefix;return el;}
function drawCups(v){
 const cups=$('cups');cups.replaceChildren();cups.classList.toggle('st',!!v.chips);
 for(const x of v.cups){
  const cup=node(x.act==='target'?'button':'div','cup'),head=node('div','state'),h=x.head;
  if(h.chip){const c=node('span',h.chip);c.append(node('span',h.led),node('span','',h.word));if(h.age)c.append(aged(node('span','age',' · '+h.age.text),h.age.raw));head.append(c);}
  else head.append(node('span',h.led),node('span','',h.word));
  head.append(node('span','slot',`Slot ${x.n}`));if(x.slotAge)head.append(aged(node('span','slot-age',x.slotAge.text),x.slotAge.raw,''));
  cup.append(head);
  const dev=node('div','dev');dev.append(icon(x.empty?'device':x.icon));cup.append(dev,node('div','name',x.name));
  if(x.empty){cup.classList.add(x.cls);cup.append(node('div','tag',x.tag.text),node('div','spacer'));cups.append(cup);continue;}
  if(x.tag.here){const tag=node('div','tag here');tag.append(node('i'),document.createTextNode(x.tag.text));cup.append(tag);}else cup.append(node('div','tag',x.tag.text));
  if(x.act==='pend'){
   // The pending part of a cup: a spinning pill while in flight, a dotted Cancel while queued (the same tap again cancels).
   if(x.pend.queued){cup.classList.add('queued');const b=node('button','pill queued');b.type='button';b.append(node('span','ring'),node('span','','Queued · cancel'));b.setAttribute('aria-label',x.pend.aria);b.onclick=cancelQueued;cup.append(b);}
   else{cup.classList.add('pending');if(x.pend.leaving)cup.classList.add('leaving');cup.append(pendingPill(x.pend.words));}
  }else if(x.act==='target'){
   cup.classList.add('target');cup.setAttribute('aria-label',`Replace ${x.name}`);cup.type='button';cup.dataset.live='true';
   cup.onclick=()=>perform({action:'connect',address:x.for,replace:x.address});cup.append(node('span','pill','Replace'));
  }else if(x.act==='disconnect'){
   const b=node('button','btn ghost','Disconnect');b.type='button';b.dataset.live='true';b.setAttribute('aria-label',`Disconnect ${x.name}`);
   b.onclick=()=>perform({action:'disconnect',address:x.address});cup.append(b);
  }else{cup.classList.add('stale');cup.append(node('div','spacer'));}
  cups.append(cup);
 }
}
const ON={connect:a=>connect(a),cancel:()=>cancelQueued(),unchoose:()=>cancelChoice(true),switch:r=>startSwitch(r)};
function drawDevices(d){
 const list=$('devices');list.replaceChildren();
 if(d.empty){const empty=node('div','empty');empty.append(node('strong','',d.empty.title),node('span','',d.empty.text));list.append(empty);return;}
 for(const x of d.rows){
  const row=node('div','device');row.dataset.address=x.address;row.append(icon(x.icon));
  const info=node('div','device-info'),sub=node('div','s'),s=x.sub;
  if(s.led)sub.append(node('span','led '+s.led),node('span','',s.text));else sub.textContent=s.text;
  if(s.cls)sub.classList.add(...s.cls.split(' '));if(s.age!=null)aged(sub,s.age,s.prefix);
  info.append(node('div','n',x.name),sub);row.append(info);
  const o=x.btn,b=node('button',o.cls);b.type='button';
  if(o.ring)b.append(node('span','ring'),node('span','','Queued · cancel'));else b.textContent=o.text;
  if(o.live)b.dataset.live='true';if(o.sw)b.dataset.switch='true';if(o.pressed)b.setAttribute('aria-pressed','true');
  b.setAttribute('aria-label',o.aria);b.onclick=()=>ON[o.on](o.arg);row.append(b);list.append(row);
 }
}
function drawControllers(v){
 const box=$('controllers'),c=v.controllers;box.replaceChildren();box.classList.toggle('list',!!(v.chips&&c?.list));if(!c)return;
 if(c.list){box.append(node('div','ctl-h',c.title));const ul=node('ul');for(const [b,w] of c.items){const li=node('li');li.append(node('b','',b),node('span','',w));ul.append(li);}box.append(ul);return;}
 box.append(document.createTextNode('Controllers: '));
 c.items.forEach(([b,w],i)=>{if(i)box.append(document.createTextNode(' · '));box.append(node('b','',b),document.createTextNode(' '+w));});
}
function drawOp(o){
 const box=$('op');box.replaceChildren();box.hidden=!o;if(!o)return;
 box.className=o.cls;
 const head=node('div','op-h');head.append(node('span','op-t',o.title));
 const timed=(el,t)=>{if(t){if(t.since!=null)el.dataset.since=String(t.since);el.textContent=t.text;}return el;};
 head.append(timed(node('span','op-time num'),o.time));box.append(head);
 if(o.src)box.append(node('div','op-src',o.src));
 if(o.steps.length){
  const ol=node('ol','steps');
  for(const x of o.steps){
   const li=node('li','step '+x.state),mk=node('span','mk');
   if(x.state==='done')mk.append(icon('check'));else if(x.state==='failed')mk.append(icon('alert'));else mk.append(node('i',x.state==='active'?'led pending':''));
   li.append(mk,node('span','sl',x.label),timed(node('span','ss num'),x.time));
   if(x.why)li.append(node('span','why',x.why));
   li.setAttribute('aria-label',x.aria);ol.append(li);
  }
  box.append(ol);
 }
 if(o.choose){
  const c=node('div','op-choose');c.append(node('p','',MSG.busy));const opts=node('div','opts');
  for(const ch of o.choose.choices){const btn=node('button','btn connect',MSG.replace.replace('{label}',ch.label));btn.type='button';btn.onclick=()=>startSwitch(o.choose.target,ch.address);opts.append(btn);}
  const cancel=node('button','btn ghost','Cancel');cancel.type='button';cancel.onclick=cancelSwitch;opts.append(cancel);
  c.append(opts);box.append(c);
 }else if(o.result){
  const res=o.result,r=node('div','op-r '+(res.ok?'good':'error'));r.append(icon(res.ok?'check':'alert'),node('span','',res.text));
  if(!res.ok){const again=node('button','btn connect','Try again');again.type='button';again.onclick=()=>startSwitch(res.target);r.append(again);}
  box.append(r);
 }
}

// ---- Noise cancellation ----
function shownNoise(){return noiseShown(anc.m)||state?.noise||null;}
function renderNoise(){
 const n=shownNoise();$('noise-controls').hidden=!state?.noise;
 if(anc.dragging&&n){$('noise-enabled').checked=!!n.enabled;return;}
 const busy=anc.m.kind!=='idle';
 const readout=$('noise-readout');readout.replaceChildren();
 if(!n){readout.textContent='—';$('plot').setAttribute('aria-label','Outside sound: unknown');ridges.set(null);return;}
 const lvl=Number(n.level);
 if(n.enabled){const b=node('b','',`Level ${lvl}`);if(busy)b.className='pend';readout.append(b,document.createTextNode(' / 10'));}
 else{const b=node('b','','Off');if(busy)b.className='pend';readout.append(b,document.createTextNode(' · all through'));}
 $('plot').setAttribute('aria-label',n.enabled?`Outside sound let through: noise cancellation level ${lvl} of 10`:'Outside sound let through: noise cancellation off, all of it');
 if(!anc.dragging){$('noise-level').value=String(lvl);}
 $('noise-enabled').checked=!!n.enabled;
 setFill();
 const sub=$('noise-current');sub.replaceChildren();sub.classList.toggle('pend',!!busy);
 if(anc.m.kind==='held')sub.append(node('span','led queued'),document.createTextNode(`${n.enabled?'Level '+lvl:'Off'} · ${heldWords()}`));
 else if(busy){sub.append(node('span','led pending'),document.createTextNode(n.enabled?`Setting level ${lvl}…`:'Turning off…'));}
 else sub.textContent=n.enabled?`On · level ${lvl} of 10`:'Off · all through';
 ridges.set(n);
}
// A held noise value says what it waits for: a switch (Use here, Move to) or a Connect / Disconnect.
function heldWords(){const m=mut();return m&&!m.here?'applies when the change ends':'applies when the switch ends';}
const NOISE_DROPPED='Noise change not sent: the headphones aren’t reachable now';
function setFill(){const el=$('noise-level');el.style.setProperty('--pct',(Number(el.value)*10)+'%');}
function requestNoise(level,enabled){
 if(!state?.noise)return;
 if(!live()&&!changeRunning()){message(NOISE_DROPPED,true);renderNoise();return;}
 anc.m=noiser(anc.m,{type:'input',value:{level,enabled}});message('');pump();renderNoise();syncControls();
}
// A connection change or switch is running: this page's own request, or (shared state) an operation started anywhere.
function changeRunning(){return !!mut()||(stateMode()&&opRunning());}
// The one scheduler: called whenever work ends or input arrives (machines: schedule, intents, noiser).
function pump(){
 if(rs.kind==='sending')return; // the settings write is alone toward the controller; its end pumps again
 for(let n=0;n<4;n++){
  const d=schedule({change:changeRunning(),noise:anc.m,intent:iq,live:live()});
  if(d==='hold-noise'){anc.m=noiser(anc.m,{type:'hold'});clearTimeout(anc.timer);renderNoise();return;}
  if(d==='resume-noise'){anc.m=noiser(anc.m,{type:'resume'});continue;}
  if(d==='drop-noise'){anc.m=noiser(anc.m,{type:'drop'});message(NOISE_DROPPED,true);render();return;}
  if(d==='intent'){const i=queued();queueSend({type:'release'});runIntent(i);if(changeRunning()||anc.m.kind==='sending')return;continue;}
  if(d==='noise')pumpNoise();
  else if(d==='idle'){if(rs.kind==='wanted')saveRolesNow();else if(refreshWanted){refreshWanted=false;refresh(true);}}
  return;
 }
}
function pumpNoise(){
 if(anc.m.kind!=='waiting'||changeRunning())return;
 const wait=anc.lastStart+NOISE_GAP-performance.now();
 if(wait>0){clearTimeout(anc.timer);anc.timer=setTimeout(pump,wait);return;}
 const v=anc.m.queued;anc.m=noiser(anc.m,{type:'send'});anc.lastStart=performance.now();renderNoise();syncControls();
 let ok=false;
 request('/api/override',{body:{action:'noise',level:v.level,enabled:v.enabled}}).then(async r=>{
  if(r.state)adoptNoise(r.state);
  if(!r.ok||!r.verified)throw new Error(r.message||r.error||'The headset didn’t confirm the noise setting. Refresh before trying again.');
  if(!r.state)adopt(await request('/api/overview'));
  ok=true;if(!anc.m.queued)message(r.message||'Noise cancellation updated');
 }).catch(e=>{clearTimeout(anc.timer);message(e.message,true);})
 .finally(()=>{anc.m=noiser(anc.m,{type:ok?'ok':'fail'});render();pump();});
}

// ---- Connections ----
function adopt(next){if(stateMode()){const m={};if(next&&'noise' in next)m.noise=next.noise;if(next?.battery!=null)m.battery=next.battery;state={...state,...m};return;}state=next;slotOrder=settleSlots(slotOrder,next?.devices);receivedAt=Date.now();}
// A noise response may carry an empty device list (Android without an earlier overview): merge only what it verified.
function adoptNoise(next){
 if(Array.isArray(next.devices)&&next.devices.length||stateMode())return adopt(next);
 const merged={...state};if('noise' in next)merged.noise=next.noise;if(next.battery!=null)merged.battery=next.battery;state=merged;
}
// Every connection input goes through act: it runs at once when nothing else does, else it becomes the one queued intent
// (latest wins; the same intent again cancels it), drawn as queued until the running work ends.
function workRunning(){return changeRunning()||anc.m.kind==='sending'||rs.kind==='sending';}
function act(intent){
 if(workRunning()){uiSend({type:'drop-choice'});queueSend({type:'hold',intent});render();return;}
 if(queued())queueSend({type:'cancel'});
 runIntent(intent,false);
}
function cancelQueued(){queueSend({type:'cancel'});render();}
// fromQueue: released when the running work ended, so it is checked against the verified state first and keeps the
// result line of the work before it.
function runIntent(i,fromQueue=true){
 if(i.action==='switch')return startSwitchNow(i.target,i.replace,fromQueue);
 if(i.action==='here')return stateMode()?startSwitchNow(ST.here,i.replace,fromQueue):useHereNow(i.replace,i.label,fromQueue);
 const {decision,body}=releaseCheck(i,state?.devices||[],live());
 if(decision==='run')return performNow(body,fromQueue);
 if(decision==='busy'){uiSend({type:'pick',address:i.address});message('');return render();} // the slots filled meanwhile: ask, never guess
 if(decision==='unreachable'&&!fromQueue)return render();
 message(releaseText(decision,nameOf(i.address),i.action),decision==='unreachable'?true:'info');return render();
}
function perform(data){if(live()||changeRunning())act(data);}
async function performNow(data,fromQueue){
 const body={action:data.action,address:data.address,...(data.replace?{replace:data.replace}:{})};
 const opener=choosingAddr();mutations++;uiSend({type:'start',...body});if(!fromQueue)message('');render();
 data=body;
 try{
  const r=await request('/api/override',{body:data});
  if(r.state)adopt(r.state);
  if(!r.ok||!r.verified)throw new Error(r.message||r.error||'The headset didn’t confirm the change. Refresh before trying again.');
  if(!r.state)adopt(await request('/api/overview'));
  message(r.message||(data.action==='connect'?`${nameOf(data.address)} connected`:`${nameOf(data.address)} disconnected`));
 }catch(e){message(e.message,true);}
 finally{mutations++;uiSend({type:'settled'});render();pump();if(opener)focusRow(opener);}
}
function connect(address){
 const target=deviceByAddress(address);if(!target||!live()&&!changeRunning())return;
 if(target.connected)return message(`${target.name} is already connected`);
 // A slot that a Disconnect in flight frees counts as open: the connect queues behind it. (A queued Disconnect does not:
 // this connect replaces it, one queued intent at a time.)
 const leaving=[mut()].filter(a=>a?.action==='disconnect').map(a=>a.address);
 const connected=state.devices.filter(d=>d.connected&&!leaving.includes(d.address));
 // Both full while a change runs: queue it; it asks for the slot on release, since the slots may change meanwhile.
 if(connected.length<2||changeRunning())return perform({action:'connect',address});
 uiSend({type:'pick',address});message('');render();
 const first=document.querySelector('.cup.target');if(first)first.focus();
}
function cancelChoice(restoreFocus){const a=choosingAddr();uiSend({type:'cancel'});message('');render();if(restoreFocus&&a)focusRow(a);}
function focusRow(address){const b=document.querySelector(`.device[data-address="${CSS.escape(address)}"] button`);if(b&&!b.disabled)b.focus();}
$('cancel-replace').onclick=()=>cancelChoice(true);
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&(ui.kind==='choosing'||ui.kind==='offer')&&!document.querySelector('dialog[open]'))cancelChoice(true);});

// ---- Use here: one tap moves the headset to this device (texts and flow: tests/switch-contract.json) ----
function hereAddress(){return state?roles()[state.here]:null;}
function switchSource(){return window.Android?'android-app':state?.here==='mac'?'mac-popover':'web';}
// Resolves with the controller's reply whatever its outcome; busy and error replies are answers, not exceptions.
function switchCall(body){
 return request('/api/switch?wait=1',{body,timeout:DEADLINE.change}).catch(e=>e.reply||{ok:false,error_key:e.timedOut?'timeout':'unreachable'});
}
function useHere(replace){
 if(stateMode())return startSwitch(ST.here,replace);
 const here=hereAddress();if(!here||mut()?.here)return; // its own request in flight cannot be taken back
 if(!replace&&queued()?.action==='here')return cancelQueued(); // the same tap again cancels the queued Use here
 const label=replace?(offerSlots()?.find(s=>s.address===replace)?.label||'device'):null;
 act({action:'here',address:here,replace:replace||null,label,here:true});
}
async function useHereNow(replace,label,fromQueue){
 const here=hereAddress();if(!here)return;
 mutations++;uiSend({type:'start',action:'connect',address:here,replace,label,here:true});
 message(replace?MSG.replacing.replace('{label}',label):MSG.pending,'pending');render();
 const body={source:switchSource(),request_id:rid()};if(replace)body.replace=replace;
 const r=await switchCall(body);
 mutations++;uiSend(r&&r.busy?{type:'busy',slots:r.slots}:{type:'settled'});
 if(r&&r.ok&&r.verified){
  if(r.state)adopt(r.state);else try{adopt(await request('/api/overview'));}catch(e){}
  message(MSG.ok);
 }else if(r&&r.busy)message('');
 else message((MSG.errors[r?.error_key]||r?.error||MSG.errors.unreachable)+MSG.retry_hint,true);
 render();pump();
 if(offerSlots())document.querySelector('#choose-options .btn')?.focus();
}
$('use-here').onclick=()=>useHere();

// Input is never disabled for work in progress: a tap during other work queues (act), a noise value is held (pump).
// Only what cannot be done is disabled: no live headset, its own request in flight, a refresh while work runs.
function syncControls(){
 const ok=live(),noiseOk=!!state?.noise&&(ok||changeRunning());
 document.querySelectorAll('[data-live="true"]').forEach(el=>{
  if(el.id==='noise-enabled')el.disabled=!noiseOk;
  else if(el.id==='noise-level'){el.disabled=!noiseOk||!shownNoise()?.enabled;$('noise-slider').classList.toggle('off',el.disabled);}
  else el.disabled=!ok&&!changeRunning();
 });
 // Switch targets work from any state (the controller reads the headset itself first).
 document.querySelectorAll('[data-switch="true"]').forEach(el=>{el.disabled=false;});
 $('use-here').disabled=!!mut()?.here;
 const rb=$('refresh');rb.disabled=refreshing;rb.classList.toggle('spinning',refreshing);rb.classList.toggle('queued',refreshWanted&&!refreshing);
 rb.setAttribute('aria-label',refreshing?'Checking':refreshWanted?'Refresh after the change':'Refresh');
}

// deferred===true: the read a press during work asked for; it keeps that work's result line.
async function refresh(deferred){
 if(stateMode())return refreshState();
 if(refreshing)return;
 if(workRunning()||queued()){refreshWanted=true;syncControls();return;}
 refreshing=true;uiSend({type:'drop-choice'});syncControls();const gen=mutations;
 try{const next=await request('/api/overview');if(gen===mutations)adopt(next);if(deferred!==true||unreachable())message(unreachable()?'No controller can reach the headset right now. Connect it to a phone, PC or Mac in Bluetooth settings, then refresh.':'',unreachable()?'info':false);}catch(e){message(e.message,true);}
 finally{refreshing=false;render();if(!state)syncControls();}
}

// ---- Shared state: GET /api/state long-poll (docs/state-machine.md §3). The page only renders it. ----
// ST.snap is the controller's last snapshot; ST.taps holds a tap whose POST has not answered yet (shown at once) or one
// the controller never took (network). Nothing here infers a connection state of its own.
// ST.link: the link machine (linker); ST.taps: the tap machine (tapper). Each is written only through its function.
const ST={link:'boot',snap:null,at:0,offset:0,seq:null,boot:null,taps:IDLE,here:null,hereRank:0}; // boot: the controller run that seq counts in
// Which controller serves this page: a live snapshot's own answer (3) beats the cached read (2), which beats a guess (1).
function setHere(h,rank){if(h&&rank>=ST.hereRank){ST.here=h;ST.hereRank=rank;}}
function linkSend(e){ST.link=linker(ST.link,e);}
function tapSend(e){ST.taps=tapper(ST.taps,e);}
const STEP={reading:'Checking the headphones'}; // first step shown before the controller answers (contract steps.reading)
const DONE_LINGER=8;
function stateMode(){return ST.link==='live'||ST.link==='lost';}
function serverNow(){return Date.now()/1000+ST.offset;}
function since(){return Date.now()/1000-ST.at;}
function sleepMs(ms){return new Promise(r=>setTimeout(r,ms));}
function rid(){return Math.random().toString(36).slice(2,10);}
// `boot` names the controller run that `after` counts in: a restarted controller (seq from 0 again) answers at once.
async function fetchState(after,wait,boot){
 const q=after==null?'':`?after=${after}&wait=${wait}`+(boot?`&boot=${encodeURIComponent(boot)}`:'');
 // The long-poll waits up to `wait` s on the controller; the grace after it means the link is gone (retried with backoff).
 try{return await request('/api/state'+q,{timeout:(wait||0)*1000+DEADLINE.pollGrace});}
 catch(e){if(e.status===404)return null;throw e.status?new Error('state '+e.status):e;}
}
function enterState(s){linkSend('snapshot');applySnap(s);readIfOld();follow();setInterval(tick,1000);}
const READ_OLD=20; // s: the controller's own read cadence while a page is open (statemachine.py READ_ACTIVE)
// The page was just opened or shown again: an old (or no) read is replaced by one read now, not at the controller's next
// tick; a Mac controller has no read cadence of its own. The result arrives through the long-poll.
let lastAsk=-Infinity; // when this page last asked, so showing and hiding it quickly does not repeat the read
function readIfOld(){
 if(document.hidden||!stateMode()||opRunning()||performance.now()-lastAsk<READ_OLD*1000)return;
 const age=ST.snap?.headset?.read_age;if(age!=null&&age+since()<=READ_OLD)return;
 lastAsk=performance.now();request('/api/overview').catch(()=>{lastAsk=-Infinity;});
}
document.addEventListener('visibilitychange',readIfOld);
// Nobody sees the page and nothing of its own waits for the controller: polling would only keep the headset reads fast.
function restful(){return document.hidden&&!workRunning()&&!queued()&&anc.m.kind==='idle'&&rs.kind==='idle'&&!refreshing&&!refreshWanted;}
function shownAgain(){return new Promise(r=>document.addEventListener('visibilitychange',function f(){if(!document.hidden){document.removeEventListener('visibilitychange',f);r();}}));}
async function follow(){
 for(let backoff=1000,back=false;;){
  if(restful()){await shownAgain();ST.seq=null;back=true;} // no `after`: answered at once
  try{
   const s=await fetchState(ST.seq,25,ST.boot);
   if(s===null){linkSend('gone');refresh();return;} // the controller was replaced by an older one
   linkSend('snapshot');backoff=1000;applySnap(s);
   if(back){back=false;readIfOld();} // the controller may have restarted, or lost its read, meanwhile
  }catch(e){linkSend('error');renderHeader();await sleepMs(backoff);backoff=Math.min(backoff*2,8000);}
 }
}
function applySnap(s){
 ST.snap=s;ST.seq=s.seq;ST.boot=s.boot||null;ST.at=Date.now()/1000;ST.offset=(s.now||ST.at)-ST.at;
 setHere(s.here,3);setHere(s.headset?.controllers?.[0]?.id||'pc',1);
 if(s.operation)tapSend({type:'operation'});
 const prev=state;state=overviewFrom(s,ST.here);
 if(prev&&noiseShown(anc.m))state.noise=prev.noise; // an ANC write in flight keeps its own pending value
 render();pump(); // an operation that just ended releases the queued intent or held noise value
}
function serverOp(){
 const o=ST.snap?.operation;if(!o)return null;
 // Done/failed linger 8 s on the controller; hide them here too even if no new state arrives.
 if(o.result&&serverNow()-((o.started_at||0)+(o.result.seconds||0))>DONE_LINGER+1)return null;
 return o;
}
function tapOp(){return ST.taps.kind==='posting'?ST.taps.tap:null;}
function shownOp(){const f=ST.taps.kind==='refused'?ST.taps.fail:null;return tapOp()||serverOp()||(f&&serverNow()-f.at<DONE_LINGER?f:null);}
function opRunning(){const o=tapOp()||serverOp();return !!o&&!o.result;}
// A tap on a switch target. A choice inside a running choose phase answers that phase; anything else is an intent.
function startSwitch(target,replace){
 if(!target)return;
 const o=tapOp()||serverOp();
 if(replace&&o&&!o.result&&o.phase==='choose'&&!mut()&&anc.m.kind!=='sending')return startSwitchNow(target,replace,false);
 const q=queued();
 if(!replace&&q&&(q.action==='switch'&&q.target===target||q.action==='here'&&target===ST.here))return cancelQueued(); // same tap again
 if(!replace&&o&&!o.result&&o.target===target)return; // that move is the one running
 act({action:'switch',target,replace:replace||null});
}
async function startSwitchNow(target,replace,fromQueue){
 uiSend({type:'drop-choice'});if(!fromQueue)message('');
 tapSend({type:'tap',tap:{target,phase:'reading',started_at:serverNow(),source:switchSource(),steps:[{name:'reading',label:STEP.reading,state:'active',since:serverNow()}],result:null}});
 render();
 const body={source:switchSource(),request_id:rid(),target};if(replace)body.replace=replace;
 // The accepting POST answers at once: an operation is accepted or refused; no answer in time is a timeout, not a refusal.
 const r=await request('/api/switch',{body,timeout:DEADLINE.accept}).catch(e=>e.reply||{accepted:false,error_key:e.timedOut?'timeout':'unreachable'});
 if(r.operation){tapSend({type:'answered'});ST.snap=foldAccepted(ST.snap,ST.seq,r);}
 else if(r.accepted!==true){const text=r.error||MSG.errors[r.error_key]||MSG.errors.unreachable;tapSend({type:'refused',fail:{target,started_at:serverNow(),at:serverNow(),steps:[],result:{ok:false,text,seconds:0}}});}
 else tapSend({type:'answered'});
 render();pump();
}
// A cancel the controller refuses or does not answer is said in the status line (the operation keeps running).
async function cancelSwitch(){try{const r=await request('/api/switch/cancel',{body:{source:switchSource()},timeout:DEADLINE.accept});if(r.ok===false)throw failure(r.error||'The controller didn’t cancel the switch',{reply:r});}catch(e){message(e.timedOut?MSG.errors.timeout:e.reply?e.message:MSG.errors.unreachable,true);}}
async function refreshState(){
 // A fresh headset read: the controller folds it into the state the long-poll delivers. A press while work runs reads
 // once it ends (pump).
 if(refreshing)return;
 if(workRunning()||queued()){refreshWanted=true;syncControls();return;}
 refreshing=true;syncControls();
 try{await request('/api/overview');}catch(e){message(e.message,true);}finally{refreshing=false;syncControls();}
}
function tick(){
 if(!stateMode()||!ST.snap)return;
 renderHeader();
 document.querySelectorAll('[data-since]').forEach(el=>{el.textContent=secs(Math.max(0,serverNow()-Number(el.dataset.since)));});
 document.querySelectorAll('[data-age]').forEach(el=>{const t=agoText(Number(el.dataset.age)+since());el.textContent=el.dataset.prefix!=null?el.dataset.prefix+t:' · '+t;});
 const shown=!$('op').hidden,want=!!shownOp();if(shown!==want)render();
}

// ---- Ridge plot: outside sound let through ----
const ridges=(()=>{
 const canvas=$('ridges');const ctx=canvas.getContext('2d');
 const LINES=15,KNOTS=9;
 // seeded PRNG so the landscape is the same on every render and device
 function mulberry(a){return()=>{a|=0;a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296;};}
 const rand=mulberry(0x24977df1);
 const field=[];for(let l=0;l<LINES;l++){const k=[];for(let j=0;j<=KNOTS;j++)k.push(rand());const fine=[];for(let j=0;j<=KNOTS*3;j++)fine.push(rand());field.push({k,fine,shift:(rand()-.5)*.12,gain:.75+rand()*.5});}
 function smooth(arr,x){const n=arr.length-1;const p=Math.min(n,Math.max(0,x*n));const i=Math.min(n-1,Math.floor(p));const f=p-i;const s=f*f*(3-2*f);return arr[i]*(1-s)+arr[i+1]*s;}
 function height(l,u){const f=field[l];const c=.5+f.shift;const env=Math.exp(-Math.pow((u-c)/.2,2))*.85+Math.exp(-Math.pow((u-c)/.42,2))*.15;const n=smooth(f.k,u)*.82+smooth(f.fine,u)*.18;return env*Math.pow(n,2.2)*f.gain*1.5;}
 let current=null,from=0,to=0,t0=0,raf=0,dashed=false,known=true;
 function amplitudeFor(n){if(!n)return .1;if(!n.enabled)return 1.18;return .06+.94*(10-Number(n.level))/10;}
 function draw(){
  const w=canvas.clientWidth,h=canvas.clientHeight;if(!w||!h)return;
  const dpr=window.devicePixelRatio||1;const W=Math.round(w*dpr),H=Math.round(h*dpr);
  if(canvas.width!==W||canvas.height!==H){canvas.width=W;canvas.height=H;}
  ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,w,h);
  const css=getComputedStyle(document.documentElement);const v=k=>css.getPropertyValue(k).trim();
  const ground=v('--ground'),ridge=v('--ridge'),a0=parseFloat(v('--ridge-a0'))||.4,lw=parseFloat(v('--ridge-w'))||1.2;
  // ridges never climb into the caption row: displacement saturates smoothly below it
  const cap=canvas.previousElementSibling;const ceiling=cap?cap.offsetTop+cap.offsetHeight+6:h*.15;
  const top=Math.max(h*.25,ceiling+10),bottom=h*.96,gap=(bottom-top)/(LINES-1),peak=h*.25;
  const step=Math.max(4,w/90);const amp=current??.1;
  for(let l=0;l<LINES;l++){
   const base=top+l*gap;const pts=[];
   const room=base-ceiling;
   for(let x=0;x<=w+step;x+=step){const u=Math.min(1,x/w);pts.push([Math.min(x,w),base-room*Math.tanh(height(l,u)*peak*amp/room)]);}
   const line=new Path2D();line.moveTo(pts[0][0],pts[0][1]);
   for(let i=0;i<pts.length-1;i++){const p0=pts[Math.max(0,i-1)],p1=pts[i],p2=pts[i+1],p3=pts[Math.min(pts.length-1,i+2)];line.bezierCurveTo(p1[0]+(p2[0]-p0[0])/6,p1[1]+(p2[1]-p0[1])/6,p2[0]-(p3[0]-p1[0])/6,p2[1]-(p3[1]-p1[1])/6,p2[0],p2[1]);}
   // fill below the ridge so it hides the ones behind; only the ridge itself is stroked
   const below=new Path2D(line);below.lineTo(w,h);below.lineTo(0,h);below.closePath();ctx.fillStyle=ground;ctx.fill(below);
   ctx.globalAlpha=(a0+(1-a0)*l/(LINES-1))*(known?1:.4);ctx.strokeStyle=ridge;ctx.lineWidth=lw;ctx.lineJoin='round';
   ctx.setLineDash(dashed?[5,4]:[]);ctx.stroke(line);ctx.globalAlpha=1;
  }
  ctx.setLineDash([]);
 }
 function frame(now){const p=Math.min(1,(now-t0)/180);const e=1-Math.pow(1-p,3);current=from+(to-from)*e;draw();raf=p<1?requestAnimationFrame(frame):0;}
 function set(n){
  known=!!n;dashed=!!n&&!n.enabled;const target=amplitudeFor(n);
  if(current===null||reducedMotion.matches){cancelAnimationFrame(raf);raf=0;current=to=target;draw();return;}
  if(target===to&&raf)return;
  if(target===to&&current===target){draw();return;}
  from=current;to=target;t0=performance.now();if(!raf)raf=requestAnimationFrame(frame);
 }
 new ResizeObserver(()=>draw()).observe(canvas);
 darkScheme.addEventListener('change',()=>draw());
 return {set};
})();

// ---- Mac popover: report the content height so the native popover fits it (no-op outside WKWebView) ----
let sizeFrame=0,lastSize=0;
function reportSize(){
 if(!popover||sizeFrame||!window.webkit?.messageHandlers?.boseSize)return;
 sizeFrame=requestAnimationFrame(()=>{
  sizeFrame=0;let h=document.querySelector('.shell').getBoundingClientRect().height;
  const d=$('settings-dialog');if(d.open)h=Math.max(h,d.offsetHeight+24);
  h=Math.ceil(h);if(h===lastSize)return;lastSize=h;
  window.webkit.messageHandlers.boseSize.postMessage({height:h});
 });
}
if(popover){new ResizeObserver(reportSize).observe(document.querySelector('.shell'));document.fonts.ready.then(reportSize);}

// ---- Wiring ----
const level=$('noise-level');
level.addEventListener('input',()=>{anc.dragging=true;setFill();const n=shownNoise();if(!n)return;const preview={level:Number(level.value),enabled:true};
 ridges.set(preview);const readout=$('noise-readout');readout.replaceChildren(node('b','',`Level ${preview.level}`),document.createTextNode(' / 10'));$('noise-current').textContent=`On · level ${preview.level} of 10`;});
level.addEventListener('change',()=>{anc.dragging=false;const lvl=Number(level.value);const cur=shownNoise();if(cur&&cur.enabled&&Number(cur.level)===lvl){renderNoise();return;}requestNoise(lvl,true);});
// A drag that ends without a change (back to the start value, cancelled, focus lost) must not freeze the readout.
for(const t of ['pointerup','lostpointercapture'])level.addEventListener(t,()=>{anc.dragging=false;});
for(const t of ['pointercancel','blur'])level.addEventListener(t,()=>{if(anc.dragging){anc.dragging=false;renderNoise();}});
$('noise-enabled').addEventListener('change',e=>{const cur=shownNoise();const lvl=cur?Number(cur.level):Number(level.value);requestNoise(lvl,e.target.checked);});
$('refresh').onclick=refresh;
setInterval(()=>{if(!stateMode()&&state&&live()&&!mut())renderHeader();},30000);
new ResizeObserver(renderHeader).observe(document.querySelector('.top'));

$('settings').onclick=()=>{
 if(!state&&window.Android){Android.settings();return;}if(!state)return;
 $('role-fields').replaceChildren();
 for(const id of roleIds){const label=node('label','',labels[id]);label.htmlFor='role-'+id;const select=node('select');select.id='role-'+id;const empty=node('option','','Not identified');empty.value='';select.append(empty);for(const d of state.devices||[]){const option=node('option','',d.name);option.value=d.address;select.append(option);}select.value=roles()[id]||'';$('role-fields').append(label,select);}
 $('native-settings').hidden=!window.Android;$('open-window').hidden=!(popover||window.webkit?.messageHandlers?.boseOpenWindow);rolesError('');renderSave();$('settings-dialog').showModal();reportSize();
};
// Save devices (machine 7): shown at once, sent alone (after any change or noise write), failure kept inside the dialog.
function renderSave(){
 const b=$('save-roles'),wanted=rs.kind==='wanted',sending=rs.kind==='sending';
 b.classList.toggle('queued',wanted);b.setAttribute('aria-busy',String(sending));
 b.replaceChildren(...(wanted?[node('span','ring'),node('span','','Saves after the change')]:[node('span','',sending?'Saving…':'Save devices')]));
}
function rolesError(text){$('roles-error').textContent=text||'';}
$('save-roles').onclick=()=>{const next={};for(const id of roleIds)if($('role-'+id).value)next[id]=$('role-'+id).value;rolesError('');rolesSend({type:'save',roles:next});pump();};
async function saveRolesNow(){
 rolesSend({type:'send'});
 try{
  await request('/api/roles',{body:{roles:rs.roles}});
  rolesSend({type:'done'});const dialog=$('settings-dialog');if(dialog.open)dialog.close();
  message('Controller settings saved');refresh(true);
 }catch(e){rolesSend({type:'fail'});if($('settings-dialog').open)rolesError(e.message);else message(e.message,true);}
 pump();
}
$('native-settings').onclick=()=>Android.settings();
$('open-window').onclick=()=>{$('settings-dialog').close();window.webkit?.messageHandlers?.boseOpenWindow?.postMessage(null);};
$('settings-dialog').addEventListener('close',()=>{rolesSend({type:'drop'});reportSize();});

ridges.set(null);syncControls();
(async()=>{
 // The cached read is only a first paint: it is dropped once any state (live or an overview) has been adopted, and it never
 // replaces what a live snapshot said about the controller that serves this page.
 request('/api/cached').then(c=>{const was=ST.here;setHere(c?.here,2);if(ST.snap){if(ST.here!==was){state={...state,here:ST.here};render();}return;}if(!state&&c?.devices?.length){adopt(c);render();}}).catch(()=>{});
 // The shared state machine when the controller has it; the old overview polling only on a 404 (older controller) or Android's bridge.
 if(!window.Android){try{const s=await fetchState(null,0);if(s){enterState(s);return;}}catch(e){}}
 linkSend('gone');await refresh();
})();
