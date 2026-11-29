package local.bose.connections;
import android.content.Context;
import android.bluetooth.*;
import org.json.*;
import java.io.*;
import java.nio.file.*;
import java.util.*;

/** Core.java findings that are real bugs (docs/state-machines.md 8), driven in the JVM with stub Android types
 (tests/android/shim/android): a phone whose headset link is gone. Prints PASS/FAIL lines. */
public class CoreTest {
 static int failures=0,count=0;
 static void check(String name,boolean ok,String why){count++;System.out.println((ok?"PASS ":"FAIL ")+name+(ok?"":": "+why));if(!ok)failures++;}
 static Context context(File dir,boolean bluetoothOn){
  return new Context(){
   public File getFilesDir(){return dir;}
   public Object getSystemService(String name){return new BluetoothManager(new BluetoothAdapter(bluetoothOn));}
  };
 }

 /** A scripted headset: answers BMAP requests; a connect or disconnect changes the second device at once but its acknowledgement
  is cut short (header and three of seven payload bytes) when partial is set. Counts the commands it received. */
 static class Headset extends BluetoothSocket {
  static final byte[] A={(byte)0xAA,0,0,0,0,1},B={(byte)0xAA,0,0,0,0,2};
  final boolean partial;boolean secondOn;int connects=0,disconnects=0;byte[] buf=new byte[0];int pos=0;final ByteArrayOutputStream cmd=new ByteArrayOutputStream();
  Headset(boolean partial,boolean secondOn){this.partial=partial;this.secondOn=secondOn;}
  public void connect(){}
  synchronized void reply(int block,int func,int kind,byte[] payload,int sendLen){byte[] r=new byte[4+payload.length];r[0]=(byte)block;r[1]=(byte)func;r[2]=(byte)kind;r[3]=(byte)payload.length;System.arraycopy(payload,0,r,4,payload.length);
   byte[] n=Arrays.copyOfRange(buf,pos,buf.length+Math.min(sendLen,r.length));System.arraycopy(r,0,n,buf.length-pos,Math.min(sendLen,r.length));buf=n;pos=0;}
  synchronized void handle(byte[] c){
   int block=c[0],func=c[1];byte[] p=Arrays.copyOfRange(c,4,c.length);
   if(block==0&&func==3)reply(0,3,3,new byte[]{0x40,0x24,0},99);
   else if(block==4&&func==4){byte[] l=new byte[13];l[0]=2;System.arraycopy(A,0,l,1,6);System.arraycopy(B,0,l,7,6);reply(4,4,3,l,99);}
   else if(block==4&&func==5){boolean first=p[5]==1;byte[] i=new byte[9+1];System.arraycopy(p,0,i,0,6);i[6]=(byte)(first?3:secondOn?1:0);i[9]='x';reply(4,5,3,i,99);}
   else if(block==4&&func==1){connects++;secondOn=true;reply(4,1,7,new byte[7],partial?7:99);}
   else if(block==4&&func==2){disconnects++;secondOn=false;reply(4,2,7,new byte[7],partial?7:99);}
   else reply(block,func,15,new byte[0],99);
  }
  public InputStream getInputStream(){return new InputStream(){
   public int available(){synchronized(Headset.this){return buf.length-pos;}}
   public int read(){synchronized(Headset.this){return pos<buf.length?buf[pos++]&255:-1;}}
   public int read(byte[] b,int o,int l){synchronized(Headset.this){if(pos>=buf.length)return -1;int n=Math.min(l,buf.length-pos);System.arraycopy(buf,pos,b,o,n);pos+=n;return n;}}};}
  public OutputStream getOutputStream(){return new OutputStream(){
   public void write(int b){cmd.write(b);byte[] c=cmd.toByteArray();if(c.length>=4&&c.length>=4+(c[3]&255)){cmd.reset();handle(c);}}};}
 }
 public static void main(String[] args)throws Exception{
  File dir=Files.createTempDirectory("bose-core-test").toFile();
  Files.write(new File(dir,"config.json").toPath(),"{\"id\":\"phone\",\"headset\":\"AA:00:00:00:00:09\",\"token\":\"\",\"roles\":{\"pc\":\"AA:00:00:00:00:03\"},\"peers\":[]}".getBytes("UTF-8"));
  for(boolean on:new boolean[]{true,false}){
   // LOCAL_OK said "this phone read the headset". It was set by a good read and cleared only by a failed overview probe,
   // so after the link dropped every noise write still went to Bluetooth first, and fullState marked the phone as a
   // reachable controller in a peer's reply.
   Core.LOCAL_OK=true;Core.IDENT_OK=true;Context c=context(dir,on);
   String thrown="none";
   try{Core.action(c,new JSONObject().put("action","noise").put("level",5).put("enabled",true));}catch(Exception e){thrown=e.getClass().getSimpleName();}
   check("a local action that cannot open the headset is Unreachable (bluetooth "+(on?"on":"off")+")",thrown.equals("Unreachable"),thrown);
   check("and clears LOCAL_OK (bluetooth "+(on?"on":"off")+")",!Core.LOCAL_OK,"LOCAL_OK stayed true");
   JSONObject view=new JSONObject().put("controllers",new JSONArray()).put("roles",new JSONObject()).put("devices",new JSONArray());
   JSONObject read=new JSONObject().put("devices",new JSONArray()).put("observed",1.0);
   JSONObject state=Core.fullState(c,read,"pc",view);JSONArray cs=state.getJSONArray("controllers");boolean phoneShown=false;
   for(int i=0;i<cs.length();i++)if("phone".equals(cs.getJSONObject(i).optString("controller"))&&cs.getJSONObject(i).optBoolean("reachable"))phoneShown=true;
   check("a peer's reply no longer marks the phone reachable (bluetooth "+(on?"on":"off")+")",!phoneShown,state.toString());
  }
  // Python treats a connect/disconnect acknowledgement that stops short as unconfirmed (protocol.py Client.action): verify
  // by reading, never resend. Java threw "Incomplete Bluetooth response" and failed the action without a read-back.
  for(String action:new String[]{"connect","disconnect"}){
   boolean connect=action.equals("connect");Headset h=new Headset(true,!connect);BluetoothSocket.factory=()->h;Core.IDENT_OK=false;
   String got;try{JSONObject r=Core.action(context(dir,true),new JSONObject().put("action",action).put("address","AA:00:00:00:00:02"));got=r.optBoolean("ok")&&r.optBoolean("verified")?"verified":r.toString();}catch(Exception e){got=e.getMessage();}
   check("a cut-short "+action+" acknowledgement is verified by a read",got.equals("verified"),got);
   check("and the command is sent once",(connect?h.connects:h.disconnects)==1,connect+" "+h.connects+" "+h.disconnects);
  }
  BluetoothSocket.factory=null;
  // The last overview is one value (content and age): a state fullState builds is fresh, a forgotten one is not reusable.
  {JSONObject cs=new JSONObject().put("controller","pc").put("reachable",true).put("devices",new JSONArray());
   JSONObject view=new JSONObject().put("controllers",new JSONArray().put(cs)).put("roles",new JSONObject()).put("devices",new JSONArray());
   Core.LAST=new Core.Seen(view,System.nanoTime()-60_000_000_000L);
   check("an overview older than 5 s is not reused",Core.reusable("")==null,"");
   JSONObject built=Core.fullState(context(dir,true),new JSONObject().put("devices",new JSONArray()).put("observed",1.0),"pc",view);
   check("a state built from a read is fresh and reusable",Core.reusable("")==built,String.valueOf(Core.LAST));
   Core.LAST=null;check("forgetting it leaves nothing to reuse",Core.reusable("")==null,"");}
  System.out.println((failures==0?"PASS":"FAIL")+" android core: "+count+" checks, "+failures+" failures");
  System.exit(failures==0?0:1);
 }
}
