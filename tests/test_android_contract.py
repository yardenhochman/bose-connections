import unittest,json,os,shutil,subprocess,tempfile
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
CONTRACT=json.loads((ROOT/'tests/switch-contract.json').read_text())
JDK=Path(os.environ.get('BOSE_JDK','/data/agent-builds/android-tools/jdk'))
JAVAC=shutil.which('javac') or (str(JDK/'bin/javac') if (JDK/'bin/javac').exists() else None)
JAVA=shutil.which('java') or (str(JDK/'bin/java') if (JDK/'bin/java').exists() else None)

def flat_messages():
 m=CONTRACT['messages'];out={k:v for k,v in m.items() if k!='errors'}
 out.update({'errors.'+k:v for k,v in m['errors'].items()});return out

def rule_lines():
 labels=','.join('%s=%s'%kv for kv in sorted(CONTRACT['labels'].items()))
 return ['sources\t'+','.join(CONTRACT['sources']),'labels\t'+labels,'deadline_seconds\t%s'%CONTRACT['rules']['deadline_seconds']]

def scenario_lines():
 labels=CONTRACT['labels'];msgs=CONTRACT['messages'];others=['mac','pc'];lines=[]
 def label(role):return labels[others[int(role[-1])-1]]
 def text(ref):
  if ref.startswith('messages.errors.'):return msgs['errors'][ref.rsplit('.',1)[1]]
  return msgs[ref.split('.',1)[1]]
 for s in CONTRACT['scenarios']:
  e=s['expect']
  offered=[x.replace('{other1}',label('other1')).replace('{other2}',label('other2')) for x in e.get('offered',[])]
  lines.append('\t'.join(['scn',s['name'],','.join(s['start']),s.get('replace',''),','.join(s['headset']),e['outcome'],text(e['text']),e.get('error_key',''),str(e.get('connect_commands','')),','.join(e.get('connected',[])),','.join(offered)]))
 return lines

@unittest.skipUnless(JAVAC and JAVA,'JDK (javac/java) not available')
class AndroidContract(unittest.TestCase):
 @classmethod
 def setUpClass(cls):
  cls.tmp=tempfile.TemporaryDirectory(prefix='bose-android-test-');out=Path(cls.tmp.name)
  sources=[*sorted((ROOT/'tests/android/shim').rglob('*.java')),ROOT/'android/Switcher.java',ROOT/'tests/android/SwitcherTest.java']
  build=subprocess.run([JAVAC,'-encoding','UTF-8','-d',str(out/'classes'),*map(str,sources)],capture_output=True,text=True)
  if build.returncode:raise AssertionError('javac failed:\n'+build.stderr)
  (out/'contract.txt').write_text('\n'.join(['msg\t%s\t%s'%kv for kv in flat_messages().items()]+rule_lines()+scenario_lines())+'\n',encoding='utf-8')
  run=subprocess.run([JAVA,'-Dfile.encoding=UTF-8','-cp',str(out/'classes'),'local.bose.connections.SwitcherTest',str(out/'contract.txt')],capture_output=True,text=True,encoding='utf-8')
  cls.returncode=run.returncode;cls.output=run.stdout+run.stderr
  cls.results={l.split(' ',2)[1].rstrip(':'):l.startswith('PASS') for l in run.stdout.splitlines() if l.startswith(('PASS ','FAIL '))}
 @classmethod
 def tearDownClass(cls):cls.tmp.cleanup()
 def test_messages_equal_contract(self):self.assertTrue(self.results.get('messages_equal_contract'),self.output)
 def test_every_contract_scenario(self):
  for s in CONTRACT['scenarios']:
   with self.subTest(s['name']):self.assertTrue(self.results.get(s['name']),self.output)
 def test_sources_labels_and_deadline_equal_contract(self):
  for n in ('sources_equal_contract','labels_equal_contract','deadline_equals_contract'):
   with self.subTest(n):self.assertTrue(self.results.get(n),self.output)
 def test_extra_cases_and_exit_status(self):
  self.assertEqual(self.returncode,0,self.output)
  for n in ('replace_ignored_when_slot_free','replace_not_held_offers_busy_again','no_controller_reads_headset_is_unreachable','overview_failure_is_unreachable','replace_must_leave_a_known_device','phone_holds_no_slot_both_busy_is_busy','replace_is_passed_to_override','first_unverified_second_succeeds_after_fresh_overview','executed_via_peer_logs_peer','transport_failure_is_never_resent','verified_connect_after_deadline_is_ok','no_resend_without_time_left','already_here_comes_from_a_fresh_read','request_id_cleaned_and_budget_passed'):
   with self.subTest(n):self.assertTrue(self.results.get(n),self.output)
 def test_android_strings_use_contract_texts_only(self):
  core=(ROOT/'android/Core.java').read_text()
  for drifted in ('Both slots are occupied','Change not verified. Refresh','No controller can make this change','Keep one phone, PC or Mac connected for control"'):
   self.assertNotIn('new IOException("'+drifted,core)
  self.assertIn('"android-tile"',(ROOT/'android/BoseTileService.java').read_text())
  self.assertIn('bose.switch source=',(ROOT/'android/Switcher.java').read_text())

@unittest.skipUnless(JAVAC and JAVA,'JDK (javac/java) not available')
class AndroidRelay(unittest.TestCase):
 def test_listen_address_prefers_tunnel_over_carrier_cgnat(self):
  with tempfile.TemporaryDirectory(prefix='bose-android-net-') as tmp:
   build=subprocess.run([JAVAC,'-encoding','UTF-8','-d',tmp,str(ROOT/'android/Tailnet.java'),str(ROOT/'tests/android/TailnetTest.java')],capture_output=True,text=True)
   self.assertEqual(build.returncode,0,build.stderr)
   run=subprocess.run([JAVA,'-cp',tmp,'local.bose.connections.TailnetTest'],capture_output=True,text=True)
   self.assertEqual(run.returncode,0,run.stdout+run.stderr);self.assertNotIn('FAIL',run.stdout)

@unittest.skipUnless(JAVAC and JAVA,'JDK (javac/java) not available')
class AndroidTileMachines(unittest.TestCase):
 """The tile and panel (docs/state-machines.md 7, 8): the shared tables against android/Machines.java, TileModel driven
 through a fake host, and Core's LOCAL_OK with stub Android types. Each test program prints PASS/FAIL lines."""
 @classmethod
 def setUpClass(cls):
  cls.tmp=tempfile.TemporaryDirectory(prefix='bose-android-tile-');out=Path(cls.tmp.name)
  sources=[*sorted((ROOT/'tests/android/shim').rglob('*.java')),*(ROOT/'android'/n for n in ('Machines.java','TileModel.java','Switcher.java','Core.java','Tailnet.java')),
           *(ROOT/'tests/android'/n for n in ('MachinesTest.java','TileModelTest.java','CoreTest.java','ProtocolTest.java'))]
  build=subprocess.run([JAVAC,'-encoding','UTF-8','-d',str(out),*map(str,sources)],capture_output=True,text=True)
  if build.returncode:raise AssertionError('javac failed:\n'+build.stderr)
  cls.out=out
 @classmethod
 def tearDownClass(cls):cls.tmp.cleanup()
 def run_java(self,main,*args):
  run=subprocess.run([JAVA,'-Dfile.encoding=UTF-8','-cp',str(self.out),'local.bose.connections.'+main,*args],capture_output=True,text=True,encoding='utf-8',timeout=120)
  text=run.stdout+run.stderr
  self.assertEqual(run.returncode,0,text);self.assertNotIn('\nFAIL',text);return text
 def test_shared_tables_run_against_the_android_machines(self):
  self.assertIn('PASS android machines',self.run_java('MachinesTest',str(ROOT/'tests/machine-tables.json')))
 def test_tile_model_queues_holds_and_keeps_one_request_open(self):
  self.assertIn('PASS android tile model',self.run_java('TileModelTest'))
 def test_core_clears_local_ok_when_the_headset_cannot_be_opened(self):
  self.assertIn('PASS android core',self.run_java('CoreTest'))
 def test_shared_protocol_fixtures_run_against_core_client(self):
  self.assertIn('PASS android protocol',self.run_java('ProtocolTest',str(ROOT/'tests/protocol-fixtures.json')))

class AndroidSource(unittest.TestCase):
 core=(ROOT/'android/Core.java').read_text()
 def test_pairing_action_refuses_unknown_targets_before_bluetooth(self):
  head=self.core[self.core.index('static JSONObject action(Context c,JSONObject data,long preludeMs'):]
  self.assertLess(head.index('pairingTarget(c,who)'),head.index('open(c)'),'unknown pairing targets must be refused before opening the headset')
  self.assertIn('out.write(new byte[]{4,8,5,1,1})',self.core)  # BMAP 4.8 START, payload 01, as protocol.py pairing_mode
  self.assertIn('put("held",',self.core)
 def test_bmap_dials_channel_8(self):
  self.assertIn('BMAP_CHANNEL=8',self.core);self.assertIn('getMethod("createRfcommSocket",int.class)',self.core)
 def test_fast_refusal_is_redialled(self):
  # QA 2026-11-09: a redial 30 ms after a close was refused in 3 ms; only quick refusals retry, within the 10 s expiry.
  self.assertIn('REDIALS=3',self.core);self.assertIn('TimeUnit.MILLISECONDS.toNanos(500)',self.core);self.assertIn('expiry.isDone()',self.core)
 def test_tile_draws_the_model_and_reads_apart_from_writes(self):
  tile=(ROOT/'android/BoseTileService.java').read_text()
  self.assertIn('reads=Executors.newSingleThreadExecutor()',tile)
  self.assertIn('path.equals("/api/overview")?reads:work',tile)
  self.assertIn('model.tileTap()',tile)
  for gone in ('boolean mutating','ancInFlight','shownLevel','boolean switching','busy()'):self.assertNotIn(gone,tile)
  self.assertIn('main.removeCallbacks',tile)  # a newer tile note cancels the older one's refresh
 def test_relay_starts_on_boot_update_and_tile(self):
  manifest=(ROOT/'android/AndroidManifest.xml').read_text()
  for needed in ('RECEIVE_BOOT_COMPLETED','android.intent.action.BOOT_COMPLETED','android.intent.action.MY_PACKAGE_REPLACED','.RelayStarter'):self.assertIn(needed,manifest)
  self.assertIn('RelayStarter.start(this)',(ROOT/'android/BoseTileService.java').read_text())
  relay=(ROOT/'android/RelayService.java').read_text()
  self.assertIn('foreground();return START_STICKY',relay)  # every startForegroundService call is answered

if __name__=='__main__':unittest.main()


class ContractTiming(unittest.TestCase):
  """The switch timing of tests/switch-contract.json rules, read from the Java sources (no JDK needed)."""
  def test_java_timing_constants_follow_the_contract(self):
    import re
    root=Path(__file__).resolve().parents[1];rules=json.loads((root/'tests/switch-contract.json').read_text())['rules']
    java=(root/'android/Core.java').read_text()+(root/'android/Switcher.java').read_text()
    def const(name):return int(re.search(rf'\b{name}=(\d+)',java).group(1))
    for name,key,scale in (('PRELUDE_TTL_MS','prelude_ttl_seconds',1000),('POLL_MS','poll_seconds',1000),('DISCONNECT_WAIT_MS','disconnect_wait_seconds',1000),
                           ('CONNECT_WAIT_MS','connect_wait_seconds',1000),('EXCLUDE_GRACE_MS','exclude_grace_seconds',1000),('RESEND_MIN_MS','resend_min_seconds',1000),
                           ('DEADLINE_MS','deadline_seconds',1000),('BMAP_CHANNEL','rfcomm_channel',1)):
      self.assertEqual(const(name),round(rules[key]*scale),name)
