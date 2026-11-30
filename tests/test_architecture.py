"""Settled conventions, enforced (docs/architecture.md). Each test names the rule it keeps from coming back."""
import ast,io,json,logging,os,re,sys,tempfile,unittest
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
import controller,statemachine
PY=('protocol.py','statemachine.py','controller.py','configure.py','install_mac.py','build_android.py')
LAYERS={'protocol':set(),'statemachine':set(),'controller':{'protocol','statemachine'},'configure':{'protocol','controller'}}

def local_imports(name):
    tree=ast.parse((ROOT/f'{name}.py').read_text());found=set()
    for node in ast.walk(tree):
        if isinstance(node,ast.Import):found|={a.name.split('.')[0] for a in node.names}
        elif isinstance(node,ast.ImportFrom) and node.module and node.level==0:found.add(node.module.split('.')[0])
    return found&{p[:-3] for p in PY}

class Layers(unittest.TestCase):
    def test_python_modules_depend_only_downwards(self):
        """protocol (headset bytes) and statemachine (model) know nothing of the controller; no cycles."""
        for name,allowed in LAYERS.items():
            self.assertLessEqual(local_imports(name),allowed,name)

    def test_no_unused_imports(self):
        """An import nothing uses is a dead dependency (the controller carried urllib and socket after their callers left)."""
        unused=[]
        for name in PY:
            src=(ROOT/name).read_text()
            for node in ast.walk(ast.parse(src)):
                if isinstance(node,(ast.Import,ast.ImportFrom)):
                    unused+=[f'{name}: {a}' for a in ((x.asname or x.name).split('.')[0] for x in node.names) if len(re.findall(rf'\b{re.escape(a)}\b',src))<2]
        self.assertEqual(unused,[])

class SingleSources(unittest.TestCase):
    def source(self,name):return (ROOT/name).read_text()
    def test_redaction_has_one_implementation(self):
        """Bluetooth addresses are redacted by statemachine.redact (and the bose.timing filter), nowhere else."""
        for name in PY:
            if name!='statemachine.py':self.assertNotIn('MAC_TEXT',self.source(name),name)
    def test_product_id_check_lives_in_the_protocol(self):
        """The NC700 product id (0x40 0x24) is checked only by protocol.Client.identify."""
        for name in PY:
            if name!='protocol.py':self.assertNotRegex(self.source(name),r"x40\\x24|0x40, ?0x24",name)
    def test_role_map_is_read_from_the_normalized_config(self):
        """Controller normalizes roles once (upper-case addresses); no lookups with ad-hoc defaults or case folding."""
        self.assertNotRegex(self.source('controller.py'),r"config\.get\(\s*['\"]roles")
        self.assertIs(controller.LABELS,statemachine.LABELS)
    def test_mesh_address_rules_are_defined_once(self):
        """The Tailscale range, the ports and the role set have one definition in Python."""
        for name in PY:
            text=self.source(name)
            self.assertNotIn('100.64.0.0/10',text.replace("TAILNET=ipaddress.ip_network('100.64.0.0/10')",''),name)
            self.assertNotRegex(text.replace('GUI_PORT=8847;MESH_PORT=8848',''),r'\b884[78]\b',name)
            self.assertNotRegex(text,r"\('pc', ?'mac', ?'phone'\)|\['pc', ?'mac', ?'phone'\]|\{'pc', ?'phone', ?'mac'\}",name)
    def test_state_directory_is_defined_once(self):
        """The private state directory (config, snapshot, signing keys) is controller.STATE_DIR."""
        self.assertEqual(sum(self.source(n).count('state/bose-control') for n in PY),1)
    def test_bluez_paths_are_built_in_one_place(self):
        self.assertEqual(len(re.findall(r"'/org/bluez/'",self.source('controller.py'))),1)
        self.assertEqual(self.source('controller.py').count("'org.bluez.Device1','Connected'"),1)  # bluez_linked

class ErrorKeys(unittest.TestCase):
    def test_own_refusals_carry_their_key(self):
        """A refusal raised here names its contract key; error_key's word matching is only for text from elsewhere."""
        for e,key in ((controller.Refused('busy','x'),'busy'),(controller.Refused('keep_one','x'),'keep_one'),(controller.SwitchError('timeout','x'),'timeout')):
            self.assertEqual(controller.error_key(e),key)
        self.assertNotRegex((ROOT/'controller.py').read_text(),r"raise ValueError\('(Both slots|Keep one|This controller is providing|No controller can)")

    def test_a_change_reply_has_one_reading(self):
        """reply_key is the one reading of a failed change reply (contract_result, the switch loop and release use it)."""
        rk=controller.reply_key
        self.assertEqual(rk(dict(ok=False,error_key='keep_one',detail='x'),'f'),('keep_one','x'))
        self.assertEqual(rk(dict(reachable=False,transport=True,error='Controller unavailable: TimeoutError'),'f')[0],'timeout')
        self.assertEqual(rk(dict(reachable=False,transport=True,error='Controller unavailable: OSError'),'f')[0],'unreachable')
        self.assertEqual(rk(dict(ok=False,detail='Both slots are occupied',error='Couldn’t reach'),'f'),('busy','Both slots are occupied'))
        self.assertEqual(rk(None,'Connect not confirmed'),('unverified','Connect not confirmed'))
        self.assertEqual((ROOT/'controller.py').read_text().count("'timeout' if 'timeout' in"),1)

class FrontEndWords(unittest.TestCase):
    """machine-tables.json texts and release_check texts: one wording in every front end."""
    FRONTS={'dashboard':['web/app.js'],'popup':['linux/*.qml'],'android':['android/*.java'],'mac':['mac/*.m','mac/*.h']}
    def sources(self,globs):return '\n'.join(p.read_text() for g in globs for p in sorted(ROOT.glob(g)))
    def test_every_front_end_uses_the_shared_words(self):
        tables=json.loads((ROOT/'tests/machine-tables.json').read_text())
        words=[v for k,v in tables['texts'].items() if k!='about']+list(tables['release_check']['texts'].values())
        missing=[f'{front}: {part!r}' for front,globs in self.FRONTS.items() for text in [self.sources(globs)] for word in words
                 for part in filter(None,(s.strip(' ') for s in re.split(r'\{\w+\}',word))) if part not in text]
        self.assertEqual(missing,[])

class FrontEndTiming(unittest.TestCase):
    """Every front end's request deadlines and noise gap equal machine-tables.json timing (one value per meaning)."""
    PORTS={  # front end: (sources, {timing key: (regex capturing the value, scale to ms)})
        'popup':(['linux/BoseModel.qml'],{'change_ms':(r'requestTimeoutMs: (\d+)',1),'read_ms':(r'readTimeoutMs: (\d+)',1),'noise_ms':(r'noiseTimeoutMs: (\d+)',1),'noise_gap_ms':(r'noiseGapMs: (\d+)',1)}),
        'android':(['android/TileModel.java'],{'change_ms':(r'\bCHANGE_MS=(\d+)',1),'read_ms':(r'\bREAD_MS=(\d+)',1),'noise_ms':(r'\bNOISE_MS=(\d+)',1),'noise_gap_ms':(r'\bNOISE_GAP_MS=(\d+)',1)}),
        'mac':(['mac/Launcher.m'],{'change_ms':(r'BoseChangeDeadline=([\d.]+)',1000),'read_ms':(r'BoseReadDeadline=([\d.]+)',1000),'noise_ms':(r'BoseNoiseDeadline=([\d.]+)',1000),'noise_gap_ms':(r'BoseNoiseGap=([\d.]+)',1000)}),
        'dashboard':(['web/app.js'],{'change_ms':(r'change:(\d+)',1),'read_ms':(r'read:(\d+)',1),'noise_ms':(r'noise:(\d+)',1),'noise_gap_ms':(r'NOISE_GAP=(\d+)',1)})}
    def test_deadlines_and_gap_follow_the_table(self):
        timing=json.loads((ROOT/'tests/machine-tables.json').read_text())['timing'];wrong=[]
        for front,(files,rules) in self.PORTS.items():
            text='\n'.join((ROOT/f).read_text() for f in files)
            for key,(pattern,scale) in rules.items():
                m=re.search(pattern,text);value=round(float(m.group(1))*scale) if m else None
                if value!=timing[key]:wrong.append(f'{front} {key}={value}')
        self.assertEqual(wrong,[])

class Toolchain(unittest.TestCase):
    """With BOSE_REQUIRE_ALL (CI), a missing tool fails here instead of silently skipping a port's tests."""
    @unittest.skipUnless(os.environ.get('BOSE_REQUIRE_ALL'),'only where every port must be tested')
    def test_every_port_can_be_tested(self):
        sys.path.insert(0,str(ROOT/'tests'));import shutil,test_android_contract
        self.assertTrue(shutil.which('node'),'node (dashboard machines)')
        self.assertTrue(shutil.which('qml6'),'qml6 (Omarchy popup harness)')
        self.assertTrue(test_android_contract.JAVAC and test_android_contract.JAVA,'JDK (Android tests)')

class Behaviour(unittest.TestCase):
    def test_timing_log_never_carries_an_address(self):
        stream=io.StringIO();handler=logging.StreamHandler(stream);controller.TIMING.addHandler(handler)
        try:controller.TIMING.warning('failed for %s','AA:BB:CC:DD:EE:01')
        finally:controller.TIMING.removeHandler(handler)
        self.assertEqual(stream.getvalue().strip(),'failed for device')
    def test_roles_are_validated_normalized_and_saved(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'config.json'
            c=controller.Controller(dict(id='pc',name='PC',headset='AA:BB:CC:DD:EE:01',roles={'pc':'aa:bb:cc:dd:ee:02'},peers=[]),str(path))
            self.assertEqual(c.own_address(),'AA:BB:CC:DD:EE:02')
            self.assertEqual(c.save_roles({'phone':'aa:bb:cc:dd:ee:03'}),{'ok':True})
            self.assertEqual(c.config['roles'],{'phone':'AA:BB:CC:DD:EE:03'})
            self.assertIn('AA:BB:CC:DD:EE:03',path.read_text())
            with self.assertRaises(ValueError):c.save_roles({'tv':'AA:BB:CC:DD:EE:04'})
            with self.assertRaises(ValueError):c.save_roles({'pc':'not-an-address'})

if __name__=='__main__':unittest.main()
