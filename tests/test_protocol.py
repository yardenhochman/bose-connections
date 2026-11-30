import unittest,json,socket
from pathlib import Path
import protocol,controller
from protocol import Client,ProtocolError,parse_list,parse_info,parse_noise,mac_bytes

FIXTURES=json.loads((Path(__file__).resolve().parent/'protocol-fixtures.json').read_text(encoding='utf-8'))

class Wire:
 """A socket that records what the client sends and answers each send with the next scripted bytes; silence is a timeout."""
 def __init__(self,*replies):self.replies=list(replies);self.sent=[];self.out=b''
 def sendall(self,data):self.sent.append(data);self.out=self.replies.pop(0) if self.replies else b''
 def recv(self,n):
  data,self.out=self.out,b''
  if not data:raise socket.timeout('no reply')
  return data

def drive(case,wire):
 """Run the call a packet or rejection fixture names against a Client on the wire."""
 c=Client(wire);call=case['call']
 if call=='connect':c.action('connect',case['address'])
 elif call=='disconnect':c.action('disconnect',case['address'])
 elif call=='write_noise':c.write_noise(case['level'],case['enabled'])
 elif call=='noise':c.noise()
 elif call=='identify':c.identify()
 elif call=='pairing_mode':c.pairing_mode()
 else:raise AssertionError('unknown call '+call)

class ProtocolFixtures(unittest.TestCase):
 """tests/protocol-fixtures.json: the byte-level cases android/Core.java must also agree on (tests/android/ProtocolTest.java)."""
 def test_every_category_has_cases(self):
  for key in ('device_list','device_info','noise_payload','packets','product_id','rejected','noise_write_refused'):self.assertTrue(FIXTURES[key],key)
 def test_device_list(self):
  for case in FIXTURES['device_list']:
   with self.subTest(case['name']):
    payload=bytes.fromhex(case['payload'])
    if case['expect']=='refuse':self.assertRaises(ProtocolError,parse_list,payload)
    else:self.assertEqual([protocol.mac_text(a) for a in parse_list(payload)],case['expect'])
 def test_device_info(self):
  for case in FIXTURES['device_info']:
   with self.subTest(case['name']):
    payload,address=bytes.fromhex(case['payload']),mac_bytes(case['address'])
    if case['expect']=='refuse':self.assertRaises(ProtocolError,parse_info,payload,address)
    else:self.assertEqual(parse_info(payload,address),case['expect'])
 def test_noise_payload(self):
  for case in FIXTURES['noise_payload']:
   with self.subTest(case['name']):
    payload=bytes.fromhex(case['payload'])
    if case['expect']=='refuse':self.assertRaises(ProtocolError,parse_noise,payload)
    else:self.assertEqual(parse_noise(payload),case['expect'])
 def test_packets_sent(self):
  for case in FIXTURES['packets']:
   with self.subTest(case['name']):
    wire=Wire(bytes.fromhex(case['reply']));drive(case,wire)
    self.assertEqual([p.hex() for p in wire.sent],[case['sent']])
 def test_product_id(self):
  for case in FIXTURES['product_id']:
   with self.subTest(case['name']):
    wire=Wire(bytes([0,3,3,len(bytes.fromhex(case['payload']))])+bytes.fromhex(case['payload']))
    if case['expect']=='refuse':self.assertRaises(ProtocolError,Client(wire).identify)
    else:Client(wire).identify()
 def test_rejected_reply_is_an_error(self):
  for case in FIXTURES['rejected']:
   with self.subTest(case['name']):self.assertRaises(ProtocolError,drive,case,Wire(bytes.fromhex(case['reply'])))
 def test_noise_write_out_of_range_sends_nothing(self):
  for case in FIXTURES['noise_write_refused']:
   with self.subTest(case['name']):
    wire=Wire();self.assertRaises(ValueError,Client(wire).set_noise,case['level'],case['enabled']);self.assertEqual(wire.sent,[])

class ErrorWords(unittest.TestCase):
 """tests/switch-contract.json error_words: controller.error_key matches peer and older-build text by its words. Java does not map text
 (Switcher.Fail carries the key), so only Python runs these rows."""
 def test_rows(self):
  rows=json.loads((Path(__file__).resolve().parent/'switch-contract.json').read_text(encoding='utf-8'))['error_words']['rows']
  self.assertEqual({k for _,k in rows},{'busy','keep_one','timeout','no_audio','unverified','unreachable'})
  for text,key in rows:
   with self.subTest(text):self.assertEqual(controller.error_key(Exception(text)),key)

if __name__=='__main__':unittest.main()
