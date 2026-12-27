"""The controller process itself (controller.main) on random loopback ports, with a config that reaches no headset."""
import json, os, signal, subprocess, sys, tempfile, time, unittest, urllib.request
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
# main() with the service's side effects out: a random port, no watchers, no reads.
RUN='''import sys,controller
controller.GUI_PORT=int(sys.argv.pop(1));controller.Controller.start_background=lambda self:None
controller.main()'''
@unittest.skipUnless(sys.platform.startswith('linux'),'/proc is Linux only')
class ServiceTests(unittest.TestCase):
    def setUp(self):
        self.folder=tempfile.TemporaryDirectory();self.addCleanup(self.folder.cleanup)
        self.config=Path(self.folder.name)/'config.json'
        self.config.write_text(json.dumps(dict(id='pc',name='PC',headset='AA:AA:AA:AA:AA:AA',roles={},peers=[],token='x'*32)))
    def start(self,port,**env):
        base={k:v for k,v in os.environ.items() if k!='BOSE_PARENT_PID'}
        p=subprocess.Popen([sys.executable,'-c',RUN,str(port),'--config',str(self.config)],cwd=ROOT,env={**base,**env},stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        self.addCleanup(lambda:(p.poll() is None and p.kill(),p.wait()));self.get(p,port);return p
    def get(self,p,port):
        for _ in range(100):
            try:
                with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/state',timeout=2) as r:return json.load(r)
            except OSError:
                self.assertIsNone(p.poll(),'the controller exited');time.sleep(.05)
        self.fail('the controller did not answer')
    def port(self):
        import socket
        with socket.socket() as s:s.bind(('127.0.0.1',0));return s.getsockname()[1]
    def switches(self,p):
        return sum(int(line.split()[1]) for t in Path(f'/proc/{p.pid}/task').iterdir() for line in (t/'status').read_text().splitlines() if line.startswith('voluntary_ctxt'))
    def test_an_idle_controller_sleeps_still_answers_and_ends_on_ctrl_c(self):
        port=self.port();p=self.start(port);time.sleep(.3);before=self.switches(p);time.sleep(2)
        self.assertLessEqual(self.switches(p)-before,3,'idle wake-ups in 2 s')
        self.assertIn('seq',self.get(p,port))
        p.send_signal(signal.SIGINT);self.assertEqual(p.wait(3),0)
    def test_the_mac_helper_ends_when_its_parent_is_gone(self):
        p=self.start(self.port(),BOSE_PARENT_PID='1')  # not this process: the parent that started it is gone
        self.assertEqual(p.wait(4),0)
if __name__=='__main__':unittest.main()
