#!/usr/bin/env python3
"""Local GUI and authenticated symmetric relay for the personal Bose controller."""
import argparse, concurrent.futures, contextlib, functools, hmac, http.client, ipaddress, json, logging, os, queue, re, shutil, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from protocol import connection, mac_bytes, ProtocolError, ActionUnconfirmed, validate_noise
from statemachine import Hub, Operation, STEPS, LABELS, ROLES, BluezWatcher, PactlWatcher, ReadScheduler, redact, config_roles
ROOT=Path(__file__).resolve().parent
GUI_PORT=8847;MESH_PORT=8848  # loopback dashboard; authenticated controller-to-controller relay
PEER_CONNECT=2.0;PEER_READ=35.0;PEER_CHANGE=90.0  # relay: TCP connect, a status read, a change (a reply cut off counts as outstanding)
RFCOMM_CHANNEL=8  # the NC700's control channel (README); a config's `channel` overrides it
STATE_DIR=Path.home()/'.local/state/bose-control'  # private: config.json, snapshot.json, Android signing keys
TAILNET=ipaddress.ip_network('100.64.0.0/10')  # peers are reached and accepted only on Tailscale addresses
TIMING=logging.getLogger('bose.timing')
class _Redacted(logging.Filter):
    """Every bose.timing line leaves without Bluetooth addresses, whoever logs it."""
    def filter(self,record):
        try:record.msg=redact(record.getMessage());record.args=None
        except Exception:pass  # a bad format: the handler reports it, as without the filter
        return True
TIMING.addFilter(_Redacted())
PRELUDE_TTL=5.0        # reuse an overview this young for connect/disconnect checks
EXCLUDE_GRACE=5.0      # after one controller answered, wait this long at most for the rest
POLL_INTERVAL=.15      # read-back poll spacing
DISCONNECT_WAIT=4.0    # was 6 polls x 0.4 s plus six full status reads
CONNECT_WAIT=10.0      # was 4 s ack + 8 polls x 0.5 s plus eight full status reads, from command send
# Tap-to-switch contract (tests/switch-contract.json; a test keeps these equal to it).
SOURCES=('android-app','android-tile','omarchy','web','mac-menu','mac-popover','desk','couch','repair')
MESSAGES={'pending':'Connecting…','replacing':'Replacing {label}…','ok':'Playing on Bose 700','busy':'Both slots busy · choose one to replace',
    'replace':'Replace {label}','retry_hint':' · tap to retry','errors':{'unreachable':'Couldn’t reach the headphones','timeout':'Took too long to switch',
    'unverified':'The headphones didn’t confirm the switch','keep_one':'Can’t replace that one: keep a phone, PC or Mac connected',
    'no_audio':'Connected, but no sound from the headphones','audio_not_moved':'Headphones connected, but PC audio didn’t switch','forgotten':'The headphones forgot this PC · hold their Bluetooth button until “Ready to connect”',
    'adapter_stuck':'This PC’s Bluetooth is stuck · turn it off and on'}}
REQUEST_ID=re.compile(r'[A-Za-z0-9_-]{1,32}')
AUTO_RELEASE=('desk','couch')  # ?wait=1 callers that keep the phone (contract expect_desk); the non-blocking API always does
SWITCH_DEADLINE=150.0  # contract rules.deadline_seconds
PAGE_WAIT=45.0;PAGE_GAP=3.0;SINK_WAIT=6.0  # Linux: page BlueZ every 3 s for up to 45 s; wait up to 6 s for the sink per recovery step
RESEND_MIN=30.0  # start a resend only with this much of the deadline left (worst-case connect)
REPAIR_WAIT=120.0  # how long the PC waits for the headset to enter pairing mode after a refused key
COST=dict(page=17,reset=80,a2dp=12,relink=25,restart=17)  # worst-case seconds of a blocking step: start it only when it can finish in time
A2DP_SINK='0000110b-0000-1000-8000-00805f9b34fb'
class HeadsetUnreachable(ProtocolError):
    """Raised only before any command was sent, so another controller may safely be tried."""
class NotLinked(ProtocolError):
    """The OS reports no Bluetooth link to the headset: this controller certainly holds no slot."""
class SwitchError(Exception):
    """A switch failure with its contract error key; the message is the raw reason for the log."""
    def __init__(self,key,detail):super().__init__(detail);self.key=key
class Refused(ValueError):
    """A change this controller refuses before sending anything (a 400), with its contract error key."""
    def __init__(self,key,detail):super().__init__(detail);self.key=key
class ReplyError(Exception):
    """A refused request whose JSON reply is already in contract shape."""
    def __init__(self,reply):super().__init__(reply.get('detail',''));self.reply=reply
def error_key(error):
    """Contract error key of a failure. Own failures carry it; text from peers and older builds is matched by its words."""
    if isinstance(error,(SwitchError,Refused)):return error.key
    if isinstance(error,HeadsetUnreachable):return 'unreachable'
    text=str(error).lower()
    if 'both slots' in text:return 'busy'
    if 'keep one' in text or 'retaining access' in text or 'providing access' in text:return 'keep_one'
    if 'timed out' in text or 'timeout' in text:return 'timeout'
    if 'no audio' in text:return 'no_audio'
    if 'not verified' in text or 'not confirm' in text or 'acknowledg' in text:return 'unverified'
    return 'unreachable'
def error_reply(key,detail):
    return dict(ok=False,error_key=key,error=MESSAGES['busy'] if key=='busy' else MESSAGES['errors'][key],detail=str(detail))
def reply_key(result,fallback):
    """(key, raw reason) of a change reply that is not a verified success: the key it names, else the words of its reason.
    A transport failure (no reply arrived) is a timeout or unreachable, never a refusal: the peer may still be acting."""
    result=result if isinstance(result,dict) else {}
    raw=str(result.get('detail') or result.get('error') or result.get('message') or fallback)
    if result.get('error_key')=='busy' or result.get('error_key') in MESSAGES['errors']:return result['error_key'],raw
    if result.get('transport'):return ('timeout' if 'timeout' in raw.lower() else 'unreachable'),raw
    return error_key(raw),raw
def switch_error_key(error):
    """The key a switch step fails with: full slots met mid-switch mean the change was not verified."""
    key=error_key(error);return 'unverified' if key=='busy' else key
def bluez_adapter(adapter):
    """The BlueZ object path of a config's adapter, validated (hci0, hci1, …)."""
    if not adapter.startswith('hci') or not adapter[3:].isdigit():raise ValueError('Invalid BlueZ adapter')
    return '/org/bluez/'+adapter
def bluez_device(adapter,address):return bluez_adapter(adapter)+'/dev_'+address.upper().replace(':','_')
def bluez_linked(path,timeout=4):
    """Device1.Connected of a BlueZ device: this PC's own link to it. Raises when busctl cannot answer."""
    return subprocess.run(['busctl','get-property','org.bluez',path,'org.bluez.Device1','Connected'],capture_output=True,text=True,timeout=timeout,check=True).stdout.strip()=='b true'
def clean_id(value):
    """A request id cut down to the allowed pattern (an older phone sends 36-char UUIDs), or None."""
    value=re.sub(r'[^A-Za-z0-9_-]','',value)[:32] if isinstance(value,str) else '';return value or None
def clean_tags(data):
    """Relayed /api/action: keep source/request_id only in their valid form; never refuse the action for them."""
    data=dict(data);rid=clean_id(data.pop('request_id',None))
    if data.get('source') not in SOURCES:data.pop('source',None)
    return dict(data,request_id=rid) if rid else data
def request_tags(data,allowed=None):
    """Validate the optional source/request_id a front end sends; returns (source, id) for the switch log."""
    if allowed is not None and set(data)-allowed:raise ValueError('Unknown request field')
    source=data.get('source','unknown');rid=data.get('request_id','-')
    if 'source' in data and source not in SOURCES:raise ValueError('Unknown source')
    if 'request_id' in data and not (isinstance(rid,str) and REQUEST_ID.fullmatch(rid)):raise ValueError('Invalid request id')
    return source,rid

REPAIR_READS=3  # switch passes after a same-tap re-pair while the headset's device list settles

class Audio:
    """This PC's BlueZ link to the headset and its PipeWire sink (ported from the desk bar). Tests pass a fake with the same methods."""
    def __init__(self,headset,adapter='hci0',hold_units=()):
        self.headset=headset.upper();self.path=bluez_device(adapter,self.headset);self.hold_units=tuple(hold_units)
    def run(self,argv,timeout=4):
        try:
            done=subprocess.run(argv,capture_output=True,text=True,timeout=timeout)
            return done.returncode,done.stdout.strip(),done.stderr.strip()
        except (subprocess.TimeoutExpired,OSError):return 1,'','timed out'
    def bluez(self,method,*args,timeout=4):
        code,_,err=self.run(['busctl',f'--timeout={timeout}','call','org.bluez',self.path,'org.bluez.Device1',method,*args],timeout+2)
        return '' if code==0 else err or 'failed'
    def linked(self):
        try:return bluez_linked(self.path)
        except (subprocess.SubprocessError,OSError):return False
    def page(self):return self.bluez('Connect',timeout=15)
    def reset_blockers(self):
        """Who a Bluetooth power cycle would hurt: connected devices, a running scan (2026-12-07: a reset left another app's
        scan hanging), or an active user unit from the config's `reset_hold_units`. An unreadable state blocks too."""
        adapter=self.path.rsplit('/',1)[0];found=[]
        code,out,err=self.run(['busctl','--json=short','call','org.bluez','/','org.freedesktop.DBus.ObjectManager','GetManagedObjects'])
        try:
            if code:raise ValueError(err or 'no answer')
            objects=json.loads(out)['data'][0]
            if objects[adapter]['org.bluez.Adapter1']['Discovering']['data']:found.append('scan running')
            count=sum(1 for path,o in objects.items() if path.startswith(adapter+'/') and o.get('org.bluez.Device1',{}).get('Connected',{}).get('data'))
            if count:found.append(f'{count} connected')
        except (ValueError,KeyError,IndexError,TypeError,AttributeError) as e:found.append(f'BlueZ state unreadable: {e!r}')
        if self.hold_units:
            code,out,err=self.run(['systemctl','--user','list-units','--state=active','--plain','--no-legend',*self.hold_units])
            if code:found.append('units unreadable: '+err)
            found+=[line.split()[0] for line in out.splitlines() if line.strip()]
        return found
    def power_cycle(self):
        """Adapter off and on. Always ends by asking for on; returns '' or why it is not back."""
        adapter=self.path.rsplit('/',1)[0]
        def power(value):return self.run(['busctl','--timeout=18','set-property','org.bluez',adapter,'org.bluez.Adapter1','Powered','b',value],20)
        off=power('false');time.sleep(1)  # off took 12 s on 2026-12-07: it waits for the stuck connect
        for _ in range(2):
            on=power('true')
            if on[0]==0:return '' if off[0]==0 else 'power off failed: '+off[2]
            time.sleep(1)
        return 'power on failed: '+on[2]
    def connect_a2dp(self):
        # A card stuck on a headset (HFP) profile only needs its profile switched; with no card, ask BlueZ for A2DP.
        if self.run(['pactl','set-card-profile','bluez_card.'+self.headset.replace(':','_'),'a2dp-sink'])[0]==0:return ''
        return self.bluez('ConnectProfile','s',A2DP_SINK,timeout=10)
    def drop(self):return self.bluez('Disconnect')  # only this PC's own link
    def sink(self):
        """The headset's A2DP sink only: an HFP node would play phone-call quality audio."""
        prefix='bluez_output.'+self.headset.replace(':','_')+'.'
        try:sinks=json.loads(self.run(['pactl','--format=json','list','sinks'])[1] or '[]')
        except ValueError:return None
        return next((s['name'] for s in sinks if isinstance(s,dict) and str(s.get('name','')).startswith(prefix)
                     and str((s.get('properties') or {}).get('api.bluez5.profile','')).startswith('a2dp')),None)
    def default(self):return self.run(['pactl','get-default-sink'])[1]
    def set_default(self,sink):self.run(['pactl','set-default-sink',sink])  # WirePlumber moves streams that follow the default
    def in_use(self):
        # Only an explicit "stopped" from the playback guard frees audio for a WirePlumber restart.
        try:return json.loads((Path(os.environ.get('XDG_RUNTIME_DIR',f'/run/user/{os.getuid()}'))/'playback-state.json').read_text()).get('state')!='stopped'
        except (OSError,ValueError,AttributeError):return True
    def restart_audio(self):self.run(['systemctl','--user','restart','wireplumber'],15)
    def transport(self):
        """State of the headset's A2DP MediaTransport1 ('active' while audio flows, 'idle', 'pending'), '' without one."""
        _,out,_=self.run(['busctl','tree','org.bluez','--list'])
        states=[self.run(['busctl','get-property','org.bluez',p,'org.bluez.MediaTransport1','State'])[1].split('"')[1::2]
                for p in out.split() if p.startswith(self.path+'/sep') and '/fd' in p]
        flat=[x for st in states for x in st]
        return 'active' if 'active' in flat else flat[0] if flat else ''
    def chime(self,sink):
        """A short quiet sound into the Bose sink, so an idle transport has something to carry."""
        try:return subprocess.Popen(['pw-play','--target',sink,'--volume','0.3',CHIME],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        except OSError:return None
    def key_refused(self,since):
        """BlueZ logged an AVDTP refusal from the headset since `since` (epoch s). Only meaningful after this PC's page
        brought the link up: btmon 2026-11-09 showed the headset rejecting the stored key ('Pairing Not Allowed'), then
        refusing every profile (AVDTP 111 or 13, HFP 111, control channel 111). Full slots refuse the link itself instead."""
        code,out,_=self.run(['journalctl','-u','bluetooth','--since','@%d'%int(since),'-o','cat','--no-pager','-q'],6)
        return code==0 and any('avdtp' in line and self.headset in line.upper() and ('Permission denied (13)' in line or 'Connection refused (111)' in line)
                               for line in out.splitlines())
    def prop(self,name):return self.run(['busctl','get-property','org.bluez',self.path,'org.bluez.Device1',name])
    def repair(self,wait=REPAIR_WAIT):
        """Re-pair, but only once the headset answers a scan (it is in pairing mode): drop the stale key, pair (just works), trust."""
        adapter=self.path.rsplit('/',1)[0];end=time.monotonic()+wait
        scan=subprocess.Popen(['bluetoothctl','--timeout',str(int(wait)+5),'scan','on'],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        try:
            while self.prop('RSSI')[0]!=0:
                if time.monotonic()>end:return False
                time.sleep(.5)
            self.run(['busctl','call','org.bluez',adapter,'org.bluez.Adapter1','RemoveDevice','o',self.path])
            while self.prop('RSSI')[0]!=0:  # the scan finds it again as a new device
                if time.monotonic()>end:return False
                time.sleep(.3)
            # bluetoothctl's own NoInputNoOutput agent accepts just-works (verified 2026-11-09); stop it as soon as Paired flips.
            pair=subprocess.Popen(['bluetoothctl','--agent','NoInputNoOutput','--timeout','30','pair',self.headset],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            try:
                stop=time.monotonic()+32
                while self.prop('Paired')[1]!='b true':
                    if time.monotonic()>stop or pair.poll() is not None and self.prop('Paired')[1]!='b true':return False
                    time.sleep(.3)
            finally:
                pair.terminate()
                try:pair.wait(5)
                except subprocess.TimeoutExpired:pair.kill()
            self.run(['busctl','set-property','org.bluez',self.path,'org.bluez.Device1','Trusted','b','true'])
            return True
        finally:
            scan.terminate()
            try:scan.wait(5)
            except subprocess.TimeoutExpired:scan.kill()
CHIME='/usr/share/sounds/freedesktop/stereo/message.oga'
FLOW_WAIT=3.0
def ensure_flowing(audio,sink,end):
    """Done means sound reaches the headphones: the A2DP transport goes 'active'. Something already playing counts;
    otherwise play a short chime and require 'active' within FLOW_WAIT s. Added 2026-11-10 after 'connected but silent'."""
    if audio.transport()=='active':return 'playing'
    audio.chime(sink);stop=min(time.monotonic()+FLOW_WAIT,end)
    while time.monotonic()<stop:
        time.sleep(.2)
        if audio.transport()=='active':return 'chime'
    raise SwitchError('no_audio','A2DP transport stayed '+(audio.transport() or 'absent')+' with a chime playing')
DEFAULT_WAIT=3.0
def make_default(audio,sink,end):
    """Make the headset sink the default, verified by read-back; returns the sink that took it. Right after a connect the
    A2DP transport can fail and return within 0.3 s with a new sink (2026-12-28), so look the sink up and set it again."""
    stop=min(time.monotonic()+DEFAULT_WAIT,end);first=True
    while True:
        if sink:
            if audio.default()==sink:return sink
            audio.set_default(sink)
            if audio.default()==sink:return sink
        if time.monotonic()>=stop:raise SwitchError('audio_not_moved','Default sink read-back differs')
        if first:TIMING.info('bose.audio default sink not taken; retrying for up to %.0fs',DEFAULT_WAIT);first=False
        time.sleep(.2);sink=audio.sink()
def stalled(error):
    """Connect got no answer at all. An absent headset is answered within about 5 s (br-connection-page-timeout)."""
    return 'timed out' in error.lower()
def page_once(audio,end):
    """One page. If BlueZ never answers it, this PC's Bluetooth is stuck (2026-12-07: every page hung until a power cycle):
    power-cycle it when nobody else uses it and page again, else fail now as adapter_stuck instead of paging on."""
    error=audio.page()
    if not stalled(error) or audio.linked():return error
    blockers=audio.reset_blockers()
    if end-time.monotonic()<COST['reset']:blockers=blockers+['too little time left']
    if blockers:
        TIMING.warning('bose.adapter stuck: Connect unanswered (%s); not reset: %s',error,', '.join(blockers))
        raise SwitchError('adapter_stuck','Bluetooth stuck; not reset: '+', '.join(blockers))
    start=time.monotonic();failed=audio.power_cycle();error=failed or audio.page();linked=audio.linked()
    TIMING.warning('bose.adapter stuck: Connect unanswered; power cycle and page took %.2fs linked=%s result=%s',time.monotonic()-start,linked,error or 'ok')
    if not linked and (failed or stalled(error)):raise SwitchError('adapter_stuck','Bluetooth still stuck after a power cycle: '+error)
    return error
def page_until_linked(audio,end):
    """Page the headset from BlueZ every PAGE_GAP s for up to PAGE_WAIT s while this PC has no link."""
    stop=min(time.monotonic()+PAGE_WAIT,end);busy=False
    while True:
        if end-time.monotonic()<COST['page']:raise SwitchError('timeout','Deadline reached while paging the headset')
        error=page_once(audio,end)
        if audio.linked():return
        busy=busy or 'busy' in error.lower()
        if time.monotonic()+PAGE_GAP>stop or end-time.monotonic()<PAGE_GAP+COST['page']:
            raise SwitchError('unreachable','BlueZ paging failed: '+('both slots busy' if busy else error or 'not linked'))
        time.sleep(PAGE_GAP)
def await_sink(audio,end,wake=None):
    """Wait for the headset's A2DP sink. `wake(timeout)` returns early on a PipeWire event (Hub.wait_audio); without it, poll."""
    stop=min(time.monotonic()+SINK_WAIT,end)
    while True:
        sink=audio.sink()
        if sink or time.monotonic()>=stop:return sink
        if wake:wake(min(.5,max(.01,stop-time.monotonic())))
        else:time.sleep(.5)
def ensure_sink(audio,end,wake=None):
    """BlueZ can report Connected while the headset refused A2DP. Recover from the least disruptive step up:
    wait, select/ask for A2DP, reconnect this PC's link, and only when audio is stopped restart WirePlumber."""
    def relink():
        audio.drop();time.sleep(1.5);audio.page()
        if not audio.linked():raise SwitchError('unreachable','This PC lost its link while reconnecting audio')
    for name,step,cost in ((None,None,0),('a2dp',audio.connect_a2dp,COST['a2dp']),('relink',relink,COST['relink']),('restart',audio.restart_audio,COST['restart'])):
        if name=='restart' and audio.in_use():break
        if step:
            if end-time.monotonic()<cost+1:break
            step()
        sink=await_sink(audio,end,wake)
        if sink:return sink
    raise SwitchError('no_audio','Connected, but no audio sink appeared')

MAIN_TASKS=queue.Queue()
PARENT_CHECK=1.0  # how often the Mac helper checks that the app which started it still runs
def on_main(func):
    future=concurrent.futures.Future();MAIN_TASKS.put((future,func));return future.result(timeout=90)
def main_thread_on_mac(method):
    """macOS: IOBluetooth only answers on the main thread's run loop, so a call from another thread runs there (main())."""
    @functools.wraps(method)
    def wrapper(*args,**kwargs):
        if sys.platform=='darwin' and threading.current_thread()!=threading.main_thread():return on_main(lambda:method(*args,**kwargs))
        return method(*args,**kwargs)
    return wrapper

class Controller:
    def __init__(self,config,config_path=None):
        config['roles']=config_roles(config)  # one spelling of every address: upper-case, as the headset reports them
        self.config=config;self.config_path=config_path;self.lock=threading.Lock();self.channel=config.get('channel',RFCOMM_CHANNEL)
        self.cache={};self.last_error=None
        self.discovery_lock=threading.Lock();self.discovery_timer=None;self.discovery_restore=None
        self.status_pool=concurrent.futures.ThreadPoolExecutor(max_workers=4)
        self.probes={};self.probe_lock=threading.Lock();self.snapshot_lock=threading.Lock()
        self.last_overview=None;self.ident_ok=False
        self.switch_lock=threading.Lock()  # one switch or connection change at a time; a second one waits, then reads afresh
        self.repair_lock=threading.Lock();self.repairing=False
        self.audio=None  # Linux sink control for /api/switch: None = detect, False = none, or an Audio-like object (tests)
        self.hub=Hub(config)  # the reconciled state behind GET /api/state (statemachine.py)
        self.reads=None;self.watchers=[]
    def snapshot_path(self):return Path(self.config_path).with_name('snapshot.json') if self.config_path else None
    def cached_overview(self):
        try:
            state=json.loads(self.snapshot_path().read_text())
            state['cached']=True
            return state
        except (AttributeError,OSError,ValueError):
            return dict(self.view([],[],self.config['roles'],False),cached=True)
    def view(self,controllers,devices,roles,reachable,read=None):
        """The overview shape every front end reads (GET /api/overview and /api/cached, a change reply's `state`, the hub's
        input). `read` is the freshest controller's read, for battery, noise and observed."""
        read=read or {}
        return dict(controllers=controllers,devices=devices,roles=roles,reachable=reachable,battery=read.get('battery'),capacity=2,
                    here=self.config['id'],known_roles=self.config['roles'],observed=read.get('observed'),cached=False,noise=read.get('noise'))
    def store_snapshot(self,state):
        if self.config_path:
            with self.snapshot_lock:save_config(state,self.snapshot_path())
    def own_address(self):return self.config['roles'].get(self.config['id'],'')
    def save_roles(self,roles):
        """POST /api/roles: replace the role map (pc, phone, mac only) and persist it. Not synchronized to peers."""
        if not isinstance(roles,dict) or set(roles)-set(ROLES):raise ValueError('Unknown controller')
        for a in roles.values():mac_bytes(a)
        self.config['roles']=config_roles(dict(roles=roles))
        if self.config_path:save_config(self.config,self.config_path)
        return {'ok':True}
    @main_thread_on_mac
    def local_status(self):
        with self.lock:
            try:
                if sys.platform.startswith('linux'):
                    mac_bytes(self.config['headset']);path=bluez_device(self.config.get('adapter','hci0'),self.config['headset'])
                    linked=bluez_linked(path,2);self.observe_link(linked)
                    if not linked:raise NotLinked('Headset is not connected to this PC')
                if sys.platform=='darwin':
                    from IOBluetooth import IOBluetoothDevice
                    device=IOBluetoothDevice.deviceWithAddressString_(self.config['headset'])
                    self.observe_link(bool(device and device.isConnected()))
                    if not device or not device.isConnected():raise NotLinked('Headset is not connected to this Mac')
                with connection(self.config['headset'],self.channel) as client:state=client.status()
                state.update(reachable=True,node=self.config['name'],controller=self.config['id'],observed=time.time())
                self.cache=state;self.last_error=None
                return state
            except Exception as e:
                self.last_error=str(e)
                # The last read, marked stale: this controller is not reading now (current=False), and with no OS link its own
                # device holds no slot, whatever that read said (2026-11-10: a stale row showed the PC connected after the Mac let go).
                own=self.own_address()
                unlinked=isinstance(e,NotLinked)
                devices=[dict(d,current=False,**({'connected':False} if unlinked and d.get('address')==own else {})) for d in self.cache.get('devices',[])]
                state=dict(node=self.config['name'],controller=self.config['id'],reachable=False,error=str(e),devices=devices,stale=True)
                if unlinked:state['link']=False
                return state
    def peer_call(self,peer,path,data=None,timeout=None):
        parts=urlsplit(peer['url'])
        host=ipaddress.ip_address(parts.hostname)
        if parts.scheme!='http' or host not in TAILNET:
            raise ValueError('Peers must use Tailscale IPv4 addresses')
        con=http.client.HTTPConnection(parts.hostname,parts.port or MESH_PORT,timeout=PEER_CONNECT)
        try:
            con.connect();con.sock.settimeout(timeout or (PEER_CHANGE if data is not None else PEER_READ))
            con.request('POST' if data is not None else 'GET',path,body=json.dumps(data) if data is not None else None,headers={'Authorization':'Bearer '+self.config['token'],'Content-Type':'application/json'})
            response=con.getresponse();raw=response.read(65537)
            if len(raw)>65536:raise ValueError('Oversized peer response')
            return json.loads(raw)
        # transport=True: no reply arrived, so the peer may still be acting on a mutation.
        except Exception as e:return dict(reachable=False,transport=True,node=peer['name'],controller=peer['id'],error=f'Controller unavailable: {type(e).__name__}')
        finally:con.close()
    def prepare_connect(self,data):
        # BlueZ can be powered but non-connectable when hidden. A short visibility
        # window permits the paired headset's incoming connection without root.
        target=data.get('address','').upper();mac_bytes(target)
        if target!=self.own_address():
            raise ValueError('Only this controller can prepare its own Bluetooth connection')
        if not sys.platform.startswith('linux'):return dict(ok=True)
        base=['busctl'];path=bluez_adapter(self.config.get('adapter','hci0'))
        with self.discovery_lock:
            if self.discovery_restore is None:
                value=subprocess.run(base+['get-property','org.bluez',path,'org.bluez.Adapter1','Discoverable'],capture_output=True,text=True,timeout=2,check=True).stdout.strip()
                self.discovery_restore=value=='b true'
            subprocess.run(base+['set-property','org.bluez',path,'org.bluez.Adapter1','Discoverable','b','true'],capture_output=True,timeout=2,check=True)
            if self.discovery_timer:self.discovery_timer.cancel()
            def restore():
                with self.discovery_lock:
                    try:subprocess.run(base+['set-property','org.bluez',path,'org.bluez.Adapter1','Discoverable','b',str(self.discovery_restore).lower()],capture_output=True,timeout=2,check=True)
                    except (subprocess.SubprocessError,OSError) as e:TIMING.warning('bose.adapter visibility not restored; BlueZ ends it after its own timeout: %s',e)
                    finally:self.discovery_restore=None;self.discovery_timer=None
            self.discovery_timer=threading.Timer(30,restore);self.discovery_timer.daemon=True;self.discovery_timer.start()
        return dict(ok=True)
    def overview(self,wait_all=False,exclude_current=None,budget=None):
        # Reuse unfinished probes; show a fresh successful controller immediately.
        sources=[(self.config['id'],self.config['name'],self.local_status)]+[
            (p['id'],p['name'],lambda p=p:self.peer_call(p,'/api/status')) for p in self.config.get('peers',[])]
        with self.probe_lock:
            jobs=[]
            for ident,name,probe in sources:
                old=self.probes.get(ident)
                job=old if old is not None and not old.done() else self.status_pool.submit(probe)
                self.probes[ident]=job;jobs.append((ident,name,job))
        remaining={job for _,_,job in jobs};deadline=time.monotonic()+(PEER_READ if budget is None else min(PEER_READ,max(0,budget)));grace=False  # as long as a peer's read may take
        while remaining:
            done,remaining=concurrent.futures.wait(remaining,timeout=max(0,deadline-time.monotonic()),return_when=concurrent.futures.FIRST_COMPLETED)
            if (not wait_all and any(j.result().get('reachable') and not any(d.get('current') and d['address']==exclude_current for d in j.result().get('devices',[])) for j in done)) or not done:break
            if not wait_all and not grace and any(j.result().get('reachable') for j in done):
                # One controller answered but cannot do the job (it holds the device being dropped);
                # an unreachable peer must not stall the request for the full probe timeout.
                grace=True;deadline=min(deadline,time.monotonic()+EXCLUDE_GRACE)
        states=[job.result() if job.done() else dict(controller=ident,node=name,reachable=False,checking=True,devices=[])
                for ident,name,job in jobs]
        valid=[s for s in states if s.get('reachable')]
        freshest=max(valid,key=lambda s:s.get('observed',0),default=None)
        # A controller that knows it has no link to the headset holds no slot, even if the headset's list still shows it.
        unlinked={self.config['roles'].get(s['controller']) for s in states if s.get('link') is False}-{None}
        def unlink(devices):return [dict(d,connected=False,current=False) if d.get('address') in unlinked else d for d in devices]
        devices=unlink((freshest or {}).get('devices',[]))
        roles=dict(self.config['roles'])
        for state in valid:
            for d in state.get('devices',[]):
                if d.get('current'):roles[state['controller']]=d['address']
        result=self.view(states,devices,roles,bool(valid),freshest)
        if valid:self.store_snapshot(result);self.last_overview=(time.monotonic(),result)
        elif not wait_all:
            previous=self.cached_overview()
            devices=unlink(previous['devices'])
            result.update(devices=devices,observed=previous.get('observed'),cached=bool(devices),noise=previous.get('noise'),checked=time.time())
        self.observe(result)
        return result
    def observe(self,view):
        try:self.hub.ingest(view)
        except Exception as e:TIMING.warning('bose.state ingest failed: %s',e)
    def observe_link(self,value):
        try:self.hub.set_link(value)
        except Exception as e:TIMING.warning('bose.state link failed: %s',e)
    @contextlib.contextmanager
    def open_headset(self):
        with contextlib.ExitStack() as stack:
            try:client=stack.enter_context(connection(self.config['headset'],self.channel))
            except Exception as e:
                self.ident_ok=False
                raise HeadsetUnreachable(str(e)) from e
            yield client
    @contextlib.contextmanager
    def timed(self,timing,name):
        start=time.monotonic()
        try:yield
        finally:timing[name]=timing.get(name,0)+time.monotonic()-start
    def label(self,address,devices=None):
        for ident,value in self.config['roles'].items():
            if value==address:return ident
        for i,d in enumerate(devices or []):
            if d.get('address')==address:return f'device#{i+1}'
        return 'device#?'
    def log_timing(self,action,outcome,target,mode,timing,total,rid=None):
        parts=[f'action={action}',f'outcome={outcome}',f'target={target}']
        if isinstance(rid,str) and REQUEST_ID.fullmatch(rid):parts.append(f'id={rid}')  # same id as the origin's bose.switch line
        if mode:parts.append(f'prelude_mode={mode}')
        parts+=[f'{k}={v:.2f}s' for k,v in timing.items()]+[f'total={total:.2f}s']
        TIMING.info(' '.join(parts))
    def full_state(self,read,source=None,view=None):
        """Overview-shaped state from a verified headset read merged with the latest known controllers and roles."""
        source=source or self.config['id']
        last=self.last_overview
        base=view or (last[1] if last else self.cached_overview())
        observed=read.get('observed') or time.time()
        names={p['id']:p['name'] for p in self.config.get('peers',[])};names[self.config['id']]=self.config['name']
        entry=dict(controller=source,node=names.get(source,source),reachable=True,observed=observed,devices=read['devices'],battery=read.get('battery'),noise=read.get('noise'))
        controllers=[dict(c) for c in base.get('controllers',[])]
        for i,c in enumerate(controllers):
            if c.get('controller')==source:controllers[i]=entry;break
        else:controllers.append(entry)
        roles=dict(base.get('roles') or self.config['roles'])
        for d in read['devices']:
            if d.get('current'):roles[source]=d['address']
        result=self.view(controllers,read['devices'],roles,True,dict(read,observed=observed))
        self.store_snapshot(result);self.observe(result)
        # Keep the old timestamp: peer entries merged in here are no fresher than the overview they came from.
        self.last_overview=(last[0] if last else float('-inf'),result)
        return result
    @main_thread_on_mac
    def local_action(self,data,prelude=None,mode=None):
        timing={} if prelude is None else {'prelude':prelude}
        info=dict(outcome=None,target='-');start=time.monotonic()
        try:
            result=self.run_local_action(data,timing,info)
            info['outcome']=info['outcome'] or 'ok'
            return result
        except Exception as e:
            info['outcome']='error:'+type(e).__name__;raise
        finally:self.log_timing(str(data.get('action')),info['outcome'],info['target'],mode,timing,time.monotonic()-start+(prelude or 0),data.get('request_id'))
    def await_read(self,client,matches,wait,start=None):
        deadline=(start if start is not None else time.monotonic())+wait
        while True:
            read=client.status(full=False,check_ident=False)
            if matches(read):return read
            remaining=deadline-time.monotonic()
            if remaining<=0:return None
            time.sleep(min(POLL_INTERVAL,remaining))
    def run_local_action(self,data,timing,info):
        if data.get('action')=='noise':
            level=data.get('level');enabled=data.get('enabled');validate_noise(level,enabled)
            with self.lock:
                with self.open_headset() as client:
                    try:
                        with self.timed(timing,'before'):
                            if not self.ident_ok:client.identify();self.ident_ok=True
                        with self.timed(timing,'command'):result=client.set_noise(level,enabled)
                    except Exception:
                        self.ident_ok=False;raise
                    try:
                        with self.timed(timing,'verify'):fresh=client.status(full=False,check_ident=False)
                    except (ProtocolError,OSError):fresh=None
            last=self.last_overview
            known=self.cache if self.cache.get('devices') else (last[1] if last else self.cached_overview())
            if self.cache:self.cache['noise']=result
            if fresh is None:
                # No fresh device list: report only the noise change; clients re-read the overview. /api/state shows it now.
                self.hub.set_noise(result)
                return dict(ok=True,verified=True,noise=result,message='Noise cancellation updated')
            battery=known.get('battery');observed=time.time()
            self.cache=dict(devices=fresh['devices'],battery=battery,noise=result,observed=observed)
            state=self.full_state(dict(self.cache))
            return dict(ok=True,verified=True,noise=result,state=state,message='Noise cancellation updated')
        action=data.get('action');target=data.get('address','').upper();replace=data.get('replace','').upper()
        mac_bytes(target)
        if action=='pairing':
            # Only for a configured controller whose key the headset dropped; returns who was connected, since pairing mode drops a device.
            if target not in set(self.config['roles'].values()):raise ValueError('Pairing mode only for a known controller')
            with self.lock:
                with self.open_headset() as client:
                    before=client.status(check_ident=not self.ident_ok);self.ident_ok=True
                    info['target']=self.label(target,before['devices'])
                    client.pairing_mode()
            return dict(ok=True,verified=False,held=[d['address'] for d in before['devices'] if d['connected']],message='Pairing mode')
        if action not in ('connect','disconnect'):raise ValueError('Unknown action')
        if replace:mac_bytes(replace)
        with self.lock:
            with self.open_headset() as client:
                try:
                    with self.timed(timing,'before'):
                        before=client.status(check_ident=not self.ident_ok);self.ident_ok=True
                    devices={d['address']:d for d in before['devices']}
                    info['target']=self.label(target,before['devices'])
                    if target not in devices:raise ValueError('Select a device already remembered by the headset')
                    current={d['address'] for d in devices.values() if d['current']}
                    anchors=set(self.config['roles'].values())|current|set(data.get('anchors',[]))
                    connected={d['address'] for d in devices.values() if d['connected']}
                    disconnect=target if action=='disconnect' else replace
                    if action=='connect' and target in connected:
                        info['outcome']='already';return dict(ok=True,verified=True,state=self.full_state(before),message='Already connected')
                    if action=='disconnect' and target not in connected:
                        info['outcome']='already';return dict(ok=True,verified=True,state=self.full_state(before),message='Already disconnected')
                    if action=='connect' and len(connected)>=2 and not replace:
                        raise Refused('busy','Both slots are occupied. Choose which device to replace.')
                    interim=None
                    if disconnect:
                        if disconnect not in connected:raise ValueError('The device to disconnect is no longer connected; refresh')
                        if not ((connected-{disconnect})&anchors):
                            raise Refused('keep_one','Keep one phone, PC or Mac connected so control stays available. Replace the other device first.')
                        if disconnect in current:
                            raise Refused('keep_one','This controller is providing access. Use another connected controller to disconnect it.')
                        sent=time.monotonic()
                        with self.timed(timing,'command'):
                            try:client.action('disconnect',disconnect)
                            except ActionUnconfirmed:pass
                        with self.timed(timing,'verify'):
                            interim=self.await_read(client,lambda s:not any(d['address']==disconnect and d['connected'] for d in s['devices']),DISCONNECT_WAIT,sent)
                        if interim is None:raise ProtocolError('Disconnect was not verified; no further commands sent')
                    if action=='connect':
                        sent=time.monotonic()
                        # An unacknowledged connect is never resent: wait for read-back instead.
                        with self.timed(timing,'command'):
                            try:client.action('connect',target)
                            except ActionUnconfirmed:pass
                        with self.timed(timing,'verify'):
                            after=self.await_read(client,lambda s:any(d['address']==target and d['connected'] for d in s['devices']),CONNECT_WAIT,sent)
                    else:after=interim
                    if after is None:raise ProtocolError('Command acknowledged but connection change was not verified. Refresh before trying again.')
                except ValueError:raise
                except Exception:
                    self.ident_ok=False;raise
                after=dict(after,battery=before.get('battery'),noise=before.get('noise'),observed=time.time())
                self.cache=after
                return dict(ok=True,verified=True,state=self.full_state(after),message='Connection updated')
    def prelude_overview(self,disconnect,budget=None):
        last=self.last_overview
        if last and time.monotonic()-last[0]<=PRELUDE_TTL and self.usable(last[1],disconnect):return last[1],'reused'
        return self.overview(exclude_current=disconnect,budget=budget),'fresh'
    @staticmethod
    def usable(view,disconnect):
        return any(s.get('reachable') and not any(d.get('current') and d['address']==disconnect for d in s.get('devices',[])) for s in view.get('controllers',[]))
    def adopt_peer_state(self,result,source,view):
        if not isinstance(result,dict) or not result.get('ok') or not result.get('verified'):return result
        state=result.get('state')
        if isinstance(state,dict) and isinstance(state.get('devices'),list):
            read=dict(devices=state['devices'],battery=state.get('battery'),noise=state.get('noise'),observed=state.get('observed'))
        elif result.get('noise'):read=dict(devices=view.get('devices',[]),battery=view.get('battery'),noise=result['noise'],observed=time.time())
        else:
            result['state']=self.overview(wait_all=False);return result  # older peer without a state: one fresh read
        return dict(result,state=self.full_state(read,source,view))
    def override(self,data,info=None,budget=None):
        """budget: seconds left of a switch deadline; bounds the prelude wait and the relay timeout."""
        start=time.monotonic();info=info if info is not None else {}
        if data.get('action')=='noise' and self.cache and self.last_error is None:
            # This controller already talks to the headset: no overview needed.
            try:return self.local_action(data,0.0,'skipped')
            except HeadsetUnreachable as e:
                self.last_overview=None;self.last_error=str(e)  # neither a cached prelude nor the next write picks this link again
        disconnect=data.get('replace') if data.get('action')=='connect' else data.get('address')
        overview,mode=self.prelude_overview(disconnect,budget)
        prelude=time.monotonic()-start
        anchors=list(set(overview['roles'].values()))
        data={**clean_tags(data),'anchors':anchors}
        eligible=[s for s in overview['controllers'] if s.get('reachable')]
        # Prefer a controller that is not the one being disconnected.
        eligible=[s for s in eligible if not any(d.get('current') and d['address']==disconnect for d in s.get('devices',[]))]
        if not eligible:raise Refused('keep_one','No controller can perform this change while retaining access. Refresh or connect a controller manually.')
        if data.get('action')=='connect':
            target=data.get('address','').upper()
            if target==overview['roles'].get(self.config['id']):self.prepare_connect(data)
            else:
                destination=next((p for p in self.config.get('peers',[]) if target==overview['roles'].get(p['id'])),None)
                if destination and destination['id']=='pc':
                    prepared=self.peer_call(destination,'/api/prepare-connect',{'address':target})
                    if not prepared.get('ok'):raise ValueError(prepared.get('error','Target controller unavailable'))
        state=eligible[0];info['via']='local' if state['controller']==self.config['id'] else 'peer:'+state['controller']
        if state['controller']==self.config['id']:return self.local_action(data,prelude,mode)
        peer=next(p for p in self.config['peers'] if p['id']==state['controller'])
        # Never retry a mutation through another peer: a timed-out command may have succeeded.
        timeout=None if budget is None else max(1.0,min(PEER_CHANGE,budget-(time.monotonic()-start)))  # a reply cut off by this counts as outstanding
        sent=time.monotonic();result=self.peer_call(peer,'/api/action',data,timeout);relay=time.monotonic()-sent
        outcome='ok' if isinstance(result,dict) and result.get('ok') else 'error'
        self.log_timing(str(data.get('action')),outcome,self.label(data.get('address','').upper(),overview.get('devices')),mode,dict(prelude=prelude,relay=relay),time.monotonic()-start,data.get('request_id'))
        return self.adopt_peer_state(result,state['controller'],overview)
    # ---- Tap to switch: one line per request, role labels only ----
    def role_label(self,address,devices=None):
        role=self.label(address,devices);return LABELS.get(role,role)
    def log_switch(self,source,rid,info,outcome,start):
        TIMING.info(f"bose.switch source={source} id={rid} target={info.get('target','-')} replace={info.get('replace','-')} outcome={outcome} via={info.get('via','local')} total={time.monotonic()-start:.2f}s")
    def override_request(self,data):
        """POST /api/override from a front end. Connection changes take the switch lock, carry contract texts and log one bose.switch line."""
        if data.get('action') not in ('connect','disconnect'):request_tags(data);return self.override(data)  # noise: not a switch, no line
        start=time.monotonic();info=dict(via='local');outcome='error:invalid';source=rid='?'
        try:
            source,rid=request_tags(data)
            known=(self.last_overview or (0,{}))[1].get('devices')
            info['target']=self.role_label(str(data.get('address','')).upper(),known)
            if data.get('replace'):info['replace']=self.role_label(str(data['replace']).upper(),known)
            with self.switch_lock:
                # The same one-at-a-time machine as /api/switch: GET /api/state shows releasing/connecting for it too.
                op=self.override_operation(data,source,rid,known);result=None
                try:
                    try:result=self.override(data,info)
                    except Exception as e:result=self.refusal(e,None)
                    result=self.contract_result(result)
                finally:self.settle(op,result,start)
            outcome='ok' if result.get('ok') else 'busy' if result.get('busy') else 'error:'+result['error_key']
            if not result.get('ok'):raise ReplyError(result)
            return result
        finally:self.log_switch(source,rid,info,outcome,start)
    def role_of(self,address):
        address=str(address or '').upper()
        return next((r for r,a in self.config['roles'].items() if a==address and r in LABELS),None)
    def device_label(self,address,devices=None):
        """A label for step texts: the role label, else the name the headset gave the device."""
        role=self.role_of(address)
        if role:return LABELS[role]
        return next((d.get('name') for d in devices or [] if str(d.get('address','')).upper()==str(address).upper() and d.get('name')),'device')
    def connect_label(self,role,address=None,devices=None):
        if role==self.config['id']:return STEPS['connecting_here'].format(label=LABELS.get(role,role))
        return STEPS['connecting'].format(label=LABELS.get(role) or self.device_label(address,devices))
    def op_id(self,rid):return rid if isinstance(rid,str) and rid!='-' and REQUEST_ID.fullmatch(rid) else None
    def override_operation(self,data,source,rid,known):
        address=str(data.get('address','')).upper();replace=str(data.get('replace') or '').upper();role=self.role_of(address)
        label=self.device_label(address,known)
        if data['action']=='connect':first,text,marks='connecting',self.connect_label(role,address,known),{address:'connecting',**({replace:'releasing'} if replace else {})}
        else:first,text,marks='releasing',STEPS['releasing'].format(label=label),{address:'releasing'}
        op=Operation(source,role or 'other',action=data['action'],op_id=self.op_id(rid),deadline=SWITCH_DEADLINE,first=first,label=text,marks=marks)
        op.label=label;return self.hub.begin(op)
    def settle(self,op,result,start):
        """End an operation from its reply (contract shape) and log its one bose.timing line."""
        try:
            if isinstance(result,dict) and result.get('busy'):
                if op.phase!='choose':op.choose(result.get('slots') or [])
            elif isinstance(result,dict) and result.get('ok'):
                text=MESSAGES['ok'] if op.action=='switch' else STEPS['connected' if op.action=='connect' else 'disconnected'].format(label=getattr(op,'label','Device'))
                op.finish(True,text)
            else:
                result=result if isinstance(result,dict) else {}
                key=result.get('error_key') if result.get('error_key') in MESSAGES['errors'] else 'unreachable'
                text=MESSAGES['errors'][key]
                if op.phase=='releasing' and op.action=='switch':text=STEPS['release_failed'].format(label=getattr(op,'release_label','device'))
                op.finish(False,text,key,result.get('detail') or result.get('error'))
        finally:
            times=' '.join(f'{k}={v:.2f}s' for k,v in op.timings().items())
            TIMING.info(f'bose.timing id={op.id} {times} total={time.monotonic()-start:.2f}s'.replace('  ',' '))
            if self.reads:self.reads.kick()
    def relay_action(self,data):
        """Mesh /api/action from a peer: runs here; a connection change logs one bose.switch line with the origin's id (via=local)."""
        data=clean_tags(data)
        if data.get('action') not in ('connect','disconnect'):return self.local_action(data)
        start=time.monotonic();info=dict(via='local',target=self.role_label(str(data.get('address','')).upper()),replace=self.role_label(str(data['replace']).upper()) if data.get('replace') else '-')
        outcome='error:unreachable'
        try:
            try:result=self.local_action(data)
            except Exception as e:
                raise ReplyError(error_reply(error_key(e),e)) from e
            outcome='ok';return result
        except ReplyError as e:
            outcome='error:'+e.reply['error_key'];raise
        finally:self.log_switch(data.get('source','unknown'),data.get('request_id','-'),info,outcome,start)
    def refusal(self,error,view):
        """Contract reply for a refused connection change; full slots become a busy reply from a fresh read."""
        key=error_key(error)
        if key=='busy':return self.busy_reply(view or self.overview())
        return error_reply(key,error)
    def contract_result(self,result):
        if isinstance(result,dict) and (result.get('ok') and result.get('verified') or result.get('busy') or result.get('error_key') in MESSAGES['errors']):
            return result
        key,raw=reply_key(result,'Change not verified')
        return self.refusal(SwitchError(key,raw),None) if key=='busy' else error_reply(key,raw)
    def switch_tags(self,data,start):
        """Validate a /api/switch body; returns (source, id, target role). A refused body logs one error:invalid line."""
        source=rid='?'
        try:
            source,rid=request_tags(data,{'source','request_id','replace','target'})
            if 'source' not in data:raise ValueError('Missing source')
            if 'replace' in data and not isinstance(data['replace'],str):raise ValueError('Invalid replace address')
            if data.get('replace'):mac_bytes(data['replace'])
            role=data.get('target',self.config['id'])
            if role not in ROLES or not self.config['roles'].get(role):raise ValueError('Unknown target')
            return source,rid,role
        except Exception:
            self.log_switch(source,rid,dict(via='local',target=LABELS.get(data.get('target'),'-') if isinstance(data.get('target'),str) else '-'),'error:invalid',start);raise
    def switch_request(self,data):
        """POST /api/switch?wait=1 (and the old blocking callers): run one operation, reply in the old contract shapes.
        A second tap while one runs waits for it, then reads afresh (already here: no second connect)."""
        start=time.monotonic();source,rid,role=self.switch_tags(data,start)
        with self.switch_lock:
            op=self.hub.begin(Operation(source,role,op_id=self.op_id(rid),deadline=SWITCH_DEADLINE))
            return self.run_operation(data,dict(via='local',op=op,auto=source in AUTO_RELEASE),op,start,source,rid)
    def switch_start(self,data):
        """POST /api/switch: start an operation and answer at once; the front end follows GET /api/state.
        A tap while one runs is refused with the running operation."""
        start=time.monotonic();source,rid,role=self.switch_tags(data,start)
        def free():
            # Held while an operation runs. With none running the holder is a worker between settle and release (or an
            # override about to begin its operation): wait briefly instead of refusing with a finished operation.
            if self.switch_lock.acquire(blocking=False):return True
            current=self.hub.operation
            return not (current and current.running) and self.switch_lock.acquire(timeout=2.0)
        if not free():
            running=self.hub.operation
            self.log_switch(source,rid,dict(via='local',target=LABELS.get(role,role)),'rejected',start)
            return dict(accepted=False,operation=running.to_json() if running else None,seq=self.hub.seq)
        try:op=self.hub.begin(Operation(source,role,op_id=self.op_id(rid),deadline=SWITCH_DEADLINE))
        except Exception:self.switch_lock.release();raise
        reply=dict(accepted=True,operation=op.to_json(),seq=self.hub.seq)  # taken before the worker can move the operation on
        def work():
            try:self.run_operation(data,dict(via='local',op=op,auto=True),op,start,source,rid)
            except Exception as e:TIMING.warning('bose.switch worker failed: %s',e)
            finally:self.switch_lock.release()
        threading.Thread(target=work,name='bose-switch-'+op.id,daemon=True).start()
        return reply
    def switch_cancel(self,data=None):
        """POST /api/switch/cancel: end a choose phase (nothing else can be cancelled)."""
        with self.hub.cond:
            op=self.hub.operation
            if op and op.phase=='choose':self.hub.clear();return dict(ok=True,seq=self.hub.seq)
            return dict(ok=False,error='No choice to cancel',operation=op.to_json() if op else None,seq=self.hub.seq)
    def run_operation(self,data,info,op,start,source,rid):
        outcome='error:unreachable';result=None
        try:
            wall=time.time()
            try:result=self.switch(data,info)
            except Exception as e:
                key=switch_error_key(e)
                if info.get('paged_unreadable') and key=='unreachable' and self.key_forgotten(wall-1):result=self.recover_forgotten(data,info,wall)
                else:result=error_reply(key,e)
            outcome='ok' if result.get('ok') else 'busy' if result.get('busy') else 'error:'+result['error_key']
            return result
        finally:
            self.log_switch(source,rid,info,outcome,start)
            self.settle(op,result,start)
    def key_forgotten(self,since):
        audio=self.switch_audio()
        return bool(audio and getattr(audio,'key_refused',None) and audio.key_refused(since))
    def remote_pairing(self,target):
        """Ask each peer that can reach the headset to start pairing mode. Returns the addresses it saw connected, or None."""
        for peer in self.config.get('peers',[]):
            reply=self.peer_call(peer,'/api/action',dict(action='pairing',address=target,source='repair'),15)
            if isinstance(reply,dict) and reply.get('ok'):return [a for a in reply.get('held',[]) if a!=target]
        return None
    def recover_forgotten(self,data,info,wall):
        """The headset dropped this PC's key. With a peer's help: pairing mode, re-pair, switch, give back the dropped slot, all in
        this tap. Without one: reply forgotten (hold the button) and keep waiting for pairing mode in the background."""
        here=self.own_address()
        held=self.remote_pairing(here)
        if held is not None and self.switch_audio().repair(wait=30):
            # Just after pairing the headset briefly sends a device list no controller accepts ("Unexpected device information
            # layout") and may drop the new link; a peer's connect then goes unconfirmed (QA 2026-11-09). So each pass first
            # pages from this PC, which brought the link straight back, and an unreachable/unverified pass is retried.
            audio=self.switch_audio()
            for attempt in range(REPAIR_READS):
                if not audio.linked():
                    try:page_until_linked(audio,time.monotonic()+COST['page']+PAGE_GAP+15)  # room for two pages
                    except SwitchError:pass
                try:result=self.switch({k:v for k,v in data.items() if k!='replace'},info)
                except Exception as e:result=error_reply(switch_error_key(e),e)
                if result.get('error_key') not in ('unreachable','unverified') or attempt==REPAIR_READS-1:break
                time.sleep(1.5)
            self.give_back(held,here)
            return result
        self.start_repair()
        return error_reply('forgotten','Headset refused this PC\'s key; waiting for pairing mode')
    def give_back(self,held,here):
        """Pairing mode drops a connected device: reconnect the ones that were connected before, while a slot is free."""
        for address in held:
            if address==here:continue
            try:self.override(dict(action='connect',address=address,source='repair'),{},40)
            except Exception as e:TIMING.warning('bose.repair reconnect failed: %s',e)
    def start_repair(self):
        """Background: wait for pairing mode, re-pair, then run the switch once (source=repair). One at a time."""
        with self.repair_lock:
            if self.repairing:return
            self.repairing=True
        def run():
            try:
                if self.switch_audio().repair():self.switch_request(dict(source='repair'))
            except Exception as e:TIMING.warning('bose.repair failed: %s',e)
            finally:
                with self.repair_lock:self.repairing=False
        threading.Thread(target=run,daemon=True).start()
    def switch_audio(self):
        if self.audio is None:
            self.audio=Audio(self.config['headset'],self.config.get('adapter','hci0'),self.config.get('reset_hold_units',())) if sys.platform.startswith('linux') and shutil.which('pactl') else False
        return self.audio or None
    @staticmethod
    def held(view):return [d for d in view.get('devices',[]) if d.get('connected')] if view.get('reachable') else []
    def busy_reply(self,view):
        return dict(ok=False,busy=True,error_key='busy',error=MESSAGES['busy'],slots=[dict(address=d['address'],label=self.device_label(d['address'],[d])) for d in self.held(view)])
    def switch(self,data,info):
        """Move the headset to roles[target] (default: this controller) with a true status (docs/state-machine.md §2,
        tests/switch-contract.json): reading → [releasing] → connecting → [audio, own device on Linux only].
        Both slots busy: with info['auto'] keep the phone and release the other slot; otherwise (or no single clear
        choice) a busy reply / choose phase, never a guess. Resends a connect at most once, after a fresh read shows the
        target absent and a slot free; never while a peer's reply may be outstanding."""
        end=time.monotonic()+SWITCH_DEADLINE;here=self.config['id'];role=data.get('target') or here
        target=self.config['roles'].get(role,'')
        audio=self.switch_audio() if role==here else None
        op=info.get('op') or Operation(data.get('source','unknown'),role)
        info.update(target=LABELS.get(role,role),replace='-',via='local')
        def left():return end-time.monotonic()
        def check_time(what):
            if left()<=0:raise SwitchError('timeout',what+' passed the switch deadline')
        def connected(view):return target in {d['address'] for d in self.held(view or {})}
        def connecting():op.step('connecting',self.connect_label(role,target),{target:'connecting'})
        if not target:raise SwitchError('unreachable','This controller has no device role')
        op.step('reading')
        if audio and self.hub.link_watched and self.hub.own_link:
            # Already on this PC (BlueZ link, watched live): no headset read, only the sink check (spec: ≤ 0.5 s).
            op.plan(['audio']);return self.switch_done(self.known_state(),end,op,audio)
        view=self.overview(budget=left());check_time('First read')
        if not view.get('reachable') and audio:
            # No controller reaches the headset: this PC pages it from BlueZ, then reads again.
            connecting();page_until_linked(audio,end);view=self.overview(budget=left());check_time('Read after paging')
            info['paged_unreadable']=not view.get('reachable')  # linked, yet the headset refuses even its control channel
        if not view.get('reachable'):raise SwitchError('unreachable','No controller can read the headset')
        held=[d['address'] for d in self.held(view)]
        if target in held:op.plan(['audio'] if audio else []);return self.switch_done(view,end,op,audio)
        if target not in {d.get('address') for d in view['devices']}:raise SwitchError('unreachable','This device is not saved on the headset')
        replace=str(data.get('replace') or '').upper() or None
        if replace and (len(held)<2 or replace not in held):replace=None  # honoured only while both slots are still busy and it still holds one
        if len(held)>=2 and not replace and info.get('auto'):replace=self.release_choice(held,role)
        if len(held)>=2 and not replace:
            reply=self.busy_reply(view);op.choose(reply['slots']);return reply
        tags={k:data[k] for k in ('source','request_id') if k in data}
        if replace:
            info['replace']=self.role_label(replace,view['devices']);op.release_label=self.device_label(replace,view['devices'])
            op.plan({'releasing':STEPS['releasing'].format(label=op.release_label),'connecting':self.connect_label(role,target),**({'audio':STEPS['audio']} if audio else {})})
            op.step('releasing',STEPS['releasing'].format(label=op.release_label),{replace:'releasing'})
            self.release(replace,tags,info,left)
            held=[a for a in held if a!=replace];check_time('Release')
        else:op.plan({'connecting':self.connect_label(role,target),**({'audio':STEPS['audio']} if audio else {})})
        connecting()
        if audio and len(held)<2 and left()>=COST['page']:
            # A slot is free: this PC pages the headset itself first (one BlueZ page, seconds; QA 11-10).
            page_once(audio,end)
            if audio.linked():
                fresh=self.overview(budget=max(1.0,left()))
                if not fresh.get('reachable'):
                    info['paged_unreadable']=True;raise SwitchError('unreachable','Linked, but no controller can read the headset')
                return self.switch_done(fresh,end,op,audio)  # BlueZ is newer than a read that may still lack this PC
        for attempt in range(2):
            result=error=None
            try:result=self.override(dict(tags,action='connect',address=target),info,left())
            except Exception as e:error=e
            # A verified connect counts even when it lands after the deadline.
            if isinstance(result,dict) and result.get('ok') and result.get('verified') and connected(result.get('state')):
                return self.switch_done(result['state'],end,op,audio)
            # A transport failure means the peer's reply may still be outstanding: never send another connect.
            key,raw=(error_key(error),str(error)) if error else reply_key(result,'Connect not confirmed')
            if isinstance(result,dict) and result.get('transport'):raise SwitchError(key,raw)
            # Not confirmed: exactly one fresh read decides.
            fresh=self.overview(wait_all=False,budget=max(1.0,left()))
            if connected(fresh):return self.switch_done(fresh,end,op,audio)
            check_time('Connect')
            if not fresh.get('reachable'):raise SwitchError('unreachable',raw)
            if key=='busy':
                reply=self.busy_reply(fresh);op.choose(reply['slots']);return reply
            if key in ('keep_one','no_audio','audio_not_moved'):raise SwitchError(key,raw)
            if len(self.held(fresh))>=2:raise SwitchError('unverified',raw)
            if attempt:
                if audio:return self.page_after_connect(audio,end,op,raw)
                raise SwitchError('unverified',raw)
            if left()<RESEND_MIN:raise SwitchError('timeout','Too little time left to resend: '+raw)
        raise SwitchError('unverified','Connect not confirmed')
    def page_after_connect(self,audio,end,op,raw):
        """The connect stayed unconfirmed with a slot free: page from this PC every 3 s up to 45 s, failing as unverified."""
        try:page_until_linked(audio,end)
        except SwitchError as e:
            raise SwitchError(e.key if e.key in ('timeout','adapter_stuck') else 'unverified',raw+'; '+str(e)) from e
        fresh=self.overview(wait_all=False,budget=max(1.0,end-time.monotonic()))
        return self.switch_done(fresh if fresh.get('reachable') else self.known_state(),end,op,audio)
    def release_choice(self,held,role):
        """Keep the phone: with the phone and exactly one other device in the slots, release that one. None otherwise
        (target is the phone, or no phone holds a slot): the user chooses."""
        phone=self.config['roles'].get('phone','')
        others=[a for a in held if a!=phone]
        return others[0] if role!='phone' and phone in held and len(others)==1 else None
    def release(self,address,tags,info,left):
        """Free one slot with a verified disconnect, sent once. This PC's own slot: drop its own BlueZ link."""
        audio=self.switch_audio()
        if address==self.own_address() and audio and audio.linked():
            error=audio.drop();stop=time.monotonic()+DISCONNECT_WAIT
            while audio.linked():
                if time.monotonic()>stop:raise SwitchError('unverified','This PC did not release its link: '+(error or 'still linked'))
                time.sleep(POLL_INTERVAL)
            self.last_overview=None  # its reads came from this PC, which no longer reaches the headset
            return
        try:result=self.override(dict(tags,action='disconnect',address=address),info,max(1.0,left()))
        except Exception as e:
            raise SwitchError(switch_error_key(e),str(e)) from e
        if isinstance(result,dict) and result.get('ok') and result.get('verified'):return
        key,raw=reply_key(result,'Release not confirmed')
        raise SwitchError('unverified' if key=='busy' else key,raw)
    def known_state(self):
        last=self.last_overview;return last[1] if last else self.cached_overview()
    def switch_done(self,state,end,op=None,audio=None):
        """The target holds a slot. On a Linux PC moving to itself, also make its A2DP sink the default; macOS routes audio itself."""
        if audio:
            if op:op.step('audio')
            if not audio.linked():page_until_linked(audio,end)
            sink=ensure_sink(audio,end,self.hub.wait_audio if self.hub.audio_watched else None)
            sink=make_default(audio,sink,end)
            self.hub.set_audio(sink,True)
            ensure_flowing(audio,sink,end)
        return dict(ok=True,verified=True,message=MESSAGES['ok'],state=state)
    def diagnostics(self):
        """GET /api/diagnostics (macOS): Bluetooth permission, pairing and the headset's RFCOMM services, for setup help."""
        import objc
        from Foundation import NSBundle,NSRunLoop,NSDate,NSDefaultRunLoopMode
        from IOBluetooth import IOBluetoothDevice
        NSBundle.bundleWithPath_('/System/Library/Frameworks/CoreBluetooth.framework').load()
        dev=IOBluetoothDevice.deviceWithAddressString_(self.config['headset'])
        dev.performSDPQuery_(None);end=time.monotonic()+1.5
        while time.monotonic()<end:NSRunLoop.currentRunLoop().runMode_beforeDate_(NSDefaultRunLoopMode,NSDate.dateWithTimeIntervalSinceNow_(.05))
        services=[]
        for service in dev.services() or []:
            try:services.append({'name':str(service.getServiceName()),'channel':str(service.getRFCOMMChannelID_(None))})
            except Exception as e:services.append({'error':str(e)})
        return dict(authorization=objc.lookUpClass('CBManager').authorization(),paired=bool(dev.isPaired()),connected=bool(dev.isConnected()),services=services)
    def start_background(self):
        """Service only (main): headset read cadence, and on a Linux PC the BlueZ and PipeWire watchers."""
        self.reads=ReadScheduler(self.hub,lambda:self.overview(wait_all=False)).start()
        audio=self.switch_audio()
        if audio:self.watchers=[BluezWatcher(self.hub,audio,audio.path).start(),PactlWatcher(self.hub,audio).start()]

class Server(ThreadingHTTPServer):
    daemon_threads=True
    def __init__(self,address,controller,mesh=False):
        self.controller=controller;self.mesh=mesh
        super().__init__(address,Handler)

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def send(self,status,data,kind='application/json'):
        raw=json.dumps(data).encode() if kind=='application/json' else data
        self.send_response(status);self.send_header('Content-Type',kind);self.send_header('Content-Length',str(len(raw)))
        self.send_header('Cache-Control','no-store');self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'")
        self.end_headers();self.wfile.write(raw)
    def allowed(self):
        if self.server.mesh:
            remote=ipaddress.ip_address(self.client_address[0])
            if remote not in TAILNET:return False
            return hmac.compare_digest(self.headers.get('Authorization',''),'Bearer '+self.server.controller.config['token'])
        port=self.server.server_address[1]  # GUI_PORT in service; tests and the smoke run bind a random loopback port
        hosts=(f'127.0.0.1:{port}',f'localhost:{port}')
        if self.headers.get('Host','') not in hosts:return False
        origin=self.headers.get('Origin')
        return not origin or origin in tuple('http://'+h for h in hosts)
    def do_GET(self):
        path=urlsplit(self.path).path
        if not self.allowed():return self.send(403,{'error':'Access denied'})
        if path=='/api/diagnostics' and sys.platform=='darwin':return self.send(200,self.server.controller.diagnostics())
        if path=='/api/status':return self.send(200,self.server.controller.local_status())
        if path=='/api/cached' and not self.server.mesh:return self.send(200,self.server.controller.cached_overview())
        if path=='/api/overview':return self.send(200,self.server.controller.overview())
        if path=='/api/state':  # long-poll; the mesh port serves it to authenticated peers too
            query=parse_qs(urlsplit(self.path).query)
            try:
                after=int(query['after'][0]) if 'after' in query else None
                wait=float(query.get('wait',['0'])[0])
                if wait!=wait:raise ValueError('wait')
                boot=query['boot'][0] if 'boot' in query else None  # the boot id the caller's `after` belongs to
                if boot is not None and not re.fullmatch(r'[0-9a-f]{1,32}',boot):raise ValueError('boot')
            except ValueError:return self.send(400,{'error':'Invalid after, wait or boot'})
            return self.send(200,self.server.controller.hub.state(after,wait,boot))
        if self.server.mesh:return self.send(404,{'error':'Not found'})
        files={'/':('index.html','text/html; charset=utf-8'),'/app.js':('app.js','text/javascript'),'/style.css':('style.css','text/css'),'/favicon.svg':('favicon.svg','image/svg+xml'),'/fonts/jost-latin.woff2':('fonts/jost-latin.woff2','font/woff2'),'/fonts/jost-latin-ext.woff2':('fonts/jost-latin-ext.woff2','font/woff2')}
        if path not in files:return self.send(404,{'error':'Not found'})
        name,kind=files[path];self.send(200,(ROOT/'web'/name).read_bytes(),kind)
    def do_POST(self):
        if not self.allowed():return self.send(403,{'error':'Access denied'})
        try:
            size=int(self.headers.get('Content-Length','0'))
            path=urlsplit(self.path).path;query=parse_qs(urlsplit(self.path).query)
            if size==0 and path=='/api/switch/cancel':data={}
            else:
                if not 0<size<=4096:raise ValueError('Invalid request size')
                data=json.loads(self.rfile.read(size))
            if not isinstance(data,dict):raise ValueError('Invalid request')
            if path=='/api/override' and not self.server.mesh:result=self.server.controller.override_request(data)
            elif path=='/api/switch' and not self.server.mesh:
                # ?wait=1: the old blocking reply (contract tests, current Mac and Android builds); otherwise accepted at once.
                blocking=query.get('wait',['0'])[0] in ('1','true')
                result=(self.server.controller.switch_request if blocking else self.server.controller.switch_start)(data)
            elif path=='/api/switch/cancel' and not self.server.mesh:result=self.server.controller.switch_cancel(data)
            elif path=='/api/prepare-connect':result=self.server.controller.prepare_connect(data)
            elif path=='/api/action' and self.server.mesh:result=self.server.controller.relay_action(data)
            elif path=='/api/roles' and not self.server.mesh:result=self.server.controller.save_roles(data.get('roles',{}))
            else:return self.send(404,{'error':'Not found'})
            self.send(200,result)
        except ReplyError as e:self.send(400,e.reply)
        except (ValueError,KeyError,ProtocolError,OSError) as e:self.send(400,{'ok':False,'error':str(e)})
        except Exception as e:self.send(500,{'ok':False,'error':str(e)})

def save_config(config,path):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    temp=path.with_suffix('.tmp');temp.write_text(json.dumps(config,indent=2));temp.chmod(0o600);temp.replace(path)

def main():
    logging.basicConfig(level=logging.INFO,format='%(message)s',stream=sys.stdout)
    parser=argparse.ArgumentParser();parser.add_argument('--config',default=str(STATE_DIR/'config.json'));parser.add_argument('--status',action='store_true')
    args=parser.parse_args();config=json.loads(Path(args.config).read_text());ctl=Controller(config,args.config)
    if args.status:print(json.dumps(ctl.local_status(),indent=2));return
    for attempt in range(6):
        try:
            servers=[Server(('127.0.0.1',GUI_PORT),ctl)];break
        except OSError as e:
            if not os.environ.get('BOSE_PARENT_PID') or e.errno not in (48,98) or attempt==5:raise
            time.sleep(.5)
    if config.get('mesh_bind'):servers.append(Server((config['mesh_bind'],MESH_PORT),ctl,True))
    # Under the Mac app this process watches its parent and hands its ports over quickly; otherwise it sleeps until there is work.
    parent=os.environ.get('BOSE_PARENT_PID')
    for server in servers:threading.Thread(target=server.serve_forever,args=(.5 if parent else 3600,),daemon=True).start()
    if sys.platform.startswith('linux'):ctl.start_background()  # the PC hub: watchers and headset read cadence
    print(f'Bose controller GUI: http://127.0.0.1:{GUI_PORT}',flush=True)
    try:
        while True:
            try:
                future,func=MAIN_TASKS.get(timeout=PARENT_CHECK if parent else None)
                try:future.set_result(func())
                except Exception as error:future.set_exception(error)
            except queue.Empty:pass
            if parent and os.getppid()!=int(parent):break
    except KeyboardInterrupt:pass
    finally:
        if parent:
            for server in servers:server.shutdown();server.server_close()
if __name__=='__main__':main()
