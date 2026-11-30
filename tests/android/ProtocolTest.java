package local.bose.connections;
import android.content.Context;
import android.bluetooth.*;
import org.json.*;
import java.io.*;
import java.nio.file.*;
import java.util.*;
import java.util.function.*;

/** Runs tests/protocol-fixtures.json (path in args[0]) against Core.Client: the same byte-level cases tests/test_protocol.py runs
 against protocol.py. A scripted socket answers each command and records what was sent. Prints PASS/FAIL lines. */
public class ProtocolTest {
 static int failures=0,count=0;
 static void check(String name,boolean ok,String why){count++;if(!ok){failures++;System.out.println("FAIL "+name+": "+why);}}
 static byte[] hex(String s){byte[] b=new byte[s.length()/2];for(int i=0;i<b.length;i++)b[i]=(byte)Integer.parseInt(s.substring(2*i,2*i+2),16);return b;}
 static String hex(byte[] b){StringBuilder s=new StringBuilder();for(byte x:b)s.append(String.format("%02x",x&255));return s.toString();}
 /** Answers each complete command with answer(command), or with nothing when it returns null; remembers every command. */
 static class Wire extends BluetoothSocket {
  final Function<byte[],byte[]> answer;final List<String> sent=new ArrayList<>();final ByteArrayOutputStream cmd=new ByteArrayOutputStream();byte[] buf=new byte[0];int pos=0;
  Wire(Function<byte[],byte[]> answer){this.answer=answer;}
  public void connect(){}
  public InputStream getInputStream(){return new InputStream(){
   public int available(){return buf.length-pos;}
   public int read(){return pos<buf.length?buf[pos++]&255:-1;}
   public int read(byte[] b,int o,int l){if(pos>=buf.length)return -1;int n=Math.min(l,buf.length-pos);System.arraycopy(buf,pos,b,o,n);pos+=n;return n;}};}
  public OutputStream getOutputStream(){return new OutputStream(){
   public void write(int b){cmd.write(b);byte[] c=cmd.toByteArray();if(c.length>=4&&c.length>=4+(c[3]&255)){cmd.reset();sent.add(hex(c));byte[] r=answer.apply(c);if(r!=null){byte[] n=Arrays.copyOfRange(buf,pos,buf.length+r.length);System.arraycopy(r,0,n,buf.length-pos,r.length);buf=n;pos=0;}}}};}
 }
 static byte[] packet(int block,int func,int kind,byte[] payload){byte[] r=new byte[4+payload.length];r[0]=(byte)block;r[1]=(byte)func;r[2]=(byte)kind;r[3]=(byte)payload.length;System.arraycopy(payload,0,r,4,payload.length);return r;}
 static boolean is(byte[] c,int block,int func){return (c[0]&255)==block&&(c[1]&255)==func;}
 static Context context(File dir){return new Context(){public File getFilesDir(){return dir;}public Object getSystemService(String name){return new BluetoothManager(new BluetoothAdapter(true));}};}
 /** A client on a wire whose answers are given by answer; the Throwable of run (or null) comes back. */
 static String with(Context c,Function<byte[],byte[]> answer,List<String> sent,ThrowingConsumer run){
  Wire w=new Wire(answer);BluetoothSocket.factory=()->w;
  try(Core.Client client=new Core.Client(c)){run.accept(client);return null;}catch(Exception e){return e.getClass().getSimpleName()+": "+e.getMessage();}finally{if(sent!=null)sent.addAll(w.sent);}
 }
 interface ThrowingConsumer{void accept(Core.Client c)throws Exception;}
 static boolean refuse(Object expect){return "refuse".equals(expect);}

 public static void main(String[] args)throws Exception{
  JSONObject fx=new JSONObject(new String(Files.readAllBytes(Paths.get(args[0])),"UTF-8"));
  File dir=Files.createTempDirectory("bose-protocol-test").toFile();
  Files.write(new File(dir,"config.json").toPath(),"{\"id\":\"phone\",\"headset\":\"AA:00:00:00:00:09\",\"token\":\"\",\"roles\":{},\"peers\":[]}".getBytes("UTF-8"));
  Context c=context(dir);
  JSONArray list=fx.getJSONArray("device_list");
  for(int i=0;i<list.length();i++){JSONObject f=list.getJSONObject(i);String name="device_list: "+f.getString("name");byte[] payload=hex(f.getString("payload"));
   // Every listed device answers with a valid information packet, so only the list layout can make status refuse.
   JSONObject[] got=new JSONObject[1];
   String err=with(c,cmd->is(cmd,4,4)?packet(4,4,3,payload):is(cmd,4,5)?packet(4,5,3,concat(Arrays.copyOfRange(cmd,4,10),new byte[]{0,0,0,'x'})):null,null,cl->got[0]=cl.status(false,false));
   if(refuse(f.opt("expect")))check(name,err!=null,"accepted "+got[0]);
   else{JSONArray want=f.getJSONArray("expect"),devices=err==null?got[0].getJSONArray("devices"):null;boolean ok=err==null&&devices.length()==want.length();
    for(int k=0;ok&&k<want.length();k++)ok=want.getString(k).equals(devices.getJSONObject(k).getString("address"));
    check(name,ok,err!=null?err:devices.toString());}
  }
  JSONArray infos=fx.getJSONArray("device_info");
  for(int i=0;i<infos.length();i++){JSONObject f=infos.getJSONObject(i);String name="device_info: "+f.getString("name");byte[] payload=hex(f.getString("payload"));
   JSONObject[] got=new JSONObject[1];byte[] a=Core.address(f.getString("address"));
   String err=with(c,cmd->is(cmd,4,4)?packet(4,4,3,concat(new byte[]{1},a)):is(cmd,4,5)?packet(4,5,3,payload):null,null,cl->got[0]=cl.status(false,false));
   if(refuse(f.opt("expect")))check(name,err!=null,"accepted "+got[0]);
   else{JSONObject want=f.getJSONObject("expect"),d=err==null?got[0].getJSONArray("devices").getJSONObject(0):null;
    check(name,err==null&&want.getString("address").equals(d.getString("address"))&&want.getString("name").equals(d.getString("name"))&&want.getBoolean("connected")==d.getBoolean("connected")&&want.getBoolean("current")==d.getBoolean("current"),err!=null?err:d.toString());}
  }
  JSONArray noises=fx.getJSONArray("noise_payload");
  for(int i=0;i<noises.length();i++){JSONObject f=noises.getJSONObject(i);String name="noise_payload: "+f.getString("name");byte[] payload=hex(f.getString("payload"));
   JSONObject[] got=new JSONObject[1];String err=with(c,cmd->packet(1,5,3,payload),null,cl->got[0]=cl.noise());
   if(refuse(f.opt("expect")))check(name,err!=null,"accepted "+got[0]);
   else{JSONObject want=f.getJSONObject("expect");check(name,err==null&&want.getInt("level")==got[0].getInt("level")&&want.getBoolean("enabled")==got[0].getBoolean("enabled"),err!=null?err:got[0].toString());}
  }
  JSONArray packets=fx.getJSONArray("packets");
  for(int i=0;i<packets.length();i++){JSONObject f=packets.getJSONObject(i);String name="packets: "+f.getString("name");byte[] reply=hex(f.getString("reply"));List<String> sent=new ArrayList<>();
   String err=with(c,cmd->reply,sent,cl->call(cl,f));
   // Core's identify is the first request of status(); the list that follows is answered with the same reply and is not part of the case.
   check(name,!sent.isEmpty()&&sent.get(0).equals(f.getString("sent")),sent+" want "+f.getString("sent")+(err==null?"":" ("+err+")"));
  }
  JSONArray ids=fx.getJSONArray("product_id");
  for(int i=0;i<ids.length();i++){JSONObject f=ids.getJSONObject(i);String name="product_id: "+f.getString("name");byte[] payload=hex(f.getString("payload"));
   String err=with(c,cmd->is(cmd,0,3)?packet(0,3,3,payload):is(cmd,4,4)?packet(4,4,3,new byte[]{0}):null,null,cl->cl.status(false,true));
   check(name,refuse(f.opt("expect"))==(err!=null),String.valueOf(err));
  }
  JSONArray rejected=fx.getJSONArray("rejected");
  for(int i=0;i<rejected.length();i++){JSONObject f=rejected.getJSONObject(i);byte[] reply=hex(f.getString("reply"));
   String err=with(c,cmd->reply,null,cl->call(cl,f));check("rejected: "+f.getString("name"),err!=null&&err.contains("rejected"),String.valueOf(err));
  }
  JSONArray refused=fx.getJSONArray("noise_write_refused");
  for(int i=0;i<refused.length();i++){JSONObject f=refused.getJSONObject(i);List<String> sent=new ArrayList<>();
   String err=with(c,cmd->null,sent,cl->cl.setNoise(f.getInt("level"),f.getBoolean("enabled")));check("noise_write_refused: "+f.getString("name"),err!=null&&sent.isEmpty(),sent+" "+err);
  }
  BluetoothSocket.factory=null;
  System.out.println((failures==0?"PASS":"FAIL")+" android protocol: "+count+" checks, "+failures+" failures");
  System.exit(failures==0?0:1);
 }
 static byte[] concat(byte[] a,byte[] b){byte[] r=Arrays.copyOf(a,a.length+b.length);System.arraycopy(b,0,r,a.length,b.length);return r;}
 static void call(Core.Client cl,JSONObject f)throws Exception{
  switch(f.getString("call")){
   case "connect":case "disconnect":cl.action(f.getString("call"),f.getString("address"));break;
   case "write_noise":cl.writeNoise(f.getInt("level"),f.getBoolean("enabled"));break;
   case "noise":cl.noise();break;
   case "identify":cl.status(false,true);break;
   case "pairing_mode":cl.pairingMode();break;
   default:throw new IllegalStateException(f.getString("call"));
  }
 }
}
