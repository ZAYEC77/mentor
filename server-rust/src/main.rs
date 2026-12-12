mod setup;
mod sudo;
mod sudo_setup;
mod websocket;
mod events;
mod diagnostics;
use diagnostics::{Trace, millis};
use axum::{body::Bytes,extract::{State,DefaultBodyLimit,Path},http::{HeaderMap,StatusCode},response::{Response,IntoResponse},routing::{get,post},Json,Router};
use clap::Parser;
use rand::{rngs::OsRng,RngCore};
use serde::Deserialize;
use serde_json::{json,Value};
use std::{collections::HashMap,io,path::PathBuf,sync::{Arc,atomic::{AtomicBool,Ordering}},time::{Duration,Instant}};
use subtle::ConstantTimeEq;
use tokio::{io::{AsyncReadExt,AsyncWriteExt},process::{Child,ChildStdin,ChildStdout,Command},sync::{Mutex,Semaphore}};
use base64::{engine::general_purpose::STANDARD,Engine};
use std::os::unix::process::CommandExt;
const LIMIT:usize=65536;
const WORKER:&str=r#"
import ast,base64,sys,traceback
scope={'__name__':'__main__'}
for line in sys.stdin:
    marker,encoded=line.strip().split(' ',1)
    status=0
    try:
        tree=ast.parse(base64.b64decode(encoded).decode(),mode='exec')
        if tree.body and isinstance(tree.body[-1],ast.Expr):
            tail=tree.body.pop()
            exec(compile(tree,'<mentor>','exec'),scope)
            value=eval(compile(ast.Expression(tail.value),'<mentor>','eval'),scope)
            if value is not None: print(repr(value))
        else: exec(compile(tree,'<mentor>','exec'),scope)
    except BaseException:
        traceback.print_exc()
        status=1
    sys.stdout.flush()
    sys.stderr.flush()
    print('\n'+marker+':'+str(status),flush=True)
"#;
#[derive(Parser)]
struct Args{
 #[arg(long, conflicts_with_all=["sudo_setup","sudo_status"])]config:Option<PathBuf>,
 /// Locally prepare a reviewable sudo policy; never installs it.
 #[arg(long, conflicts_with="sudo_status")]sudo_setup:bool,
 /// Show the current user's sudo policy in the local terminal.
 #[arg(long)]sudo_status:bool,
}
#[derive(Deserialize)]
#[serde(default,deny_unknown_fields)]
struct Config{bind:String,workdir:PathBuf,inherit_env:bool,login_shell:bool,timeout_seconds:u64,idle_seconds:u64,sudo_mode:sudo::Mode}
impl Default for Config{fn default()->Self{Self{bind:"127.0.0.1:8090".into(),workdir:"/tmp".into(),inherit_env:true,login_shell:false,timeout_seconds:300,idle_seconds:1800,sudo_mode:sudo::Mode::Disabled}}}
fn random_hex()->String{let mut b=[0u8;32];OsRng.fill_bytes(&mut b);b.iter().map(|b|format!("{b:02x}")).collect()}
// Quote source as one shell word, preserving every newline and metacharacter.
fn shell_quote(code:&str)->String{format!("'{}'",code.replace('\'',"'\\''"))}
type Control=Arc<(AtomicBool,std::sync::Mutex<(String,bool)>,tokio::sync::watch::Sender<u64>,Option<events::ExecutionEvents>)>;
struct Session{child:Child,pid:i32,input:ChildStdin,output:ChildStdout,target:String,last:Instant}
impl Drop for Session{fn drop(&mut self){unsafe{libc::kill(-self.pid,libc::SIGKILL);}let _=self.child.start_kill();}}
impl Session{
 fn spawn(target:&str,c:&Config)->io::Result<Self>{
  let mut cmd=if target=="python"{let mut cmd=Command::new("python3");if !c.inherit_env{cmd.arg("-I");}cmd.args(["-u","-c",WORKER]);cmd}else{let mut cmd=Command::new("bash");if c.login_shell{cmd.arg("--login");}else{cmd.args(["--noprofile","--norc"]);}cmd};
  if !c.inherit_env{cmd.env_clear().env("PATH","/usr/local/bin:/usr/bin:/bin").env("LANG","C.UTF-8");}
  cmd.env_remove("MENTOR_TOKEN").current_dir(&c.workdir).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
  unsafe{cmd.as_std_mut().pre_exec(||{if libc::setsid()<0||libc::dup2(1,2)<0{return Err(io::Error::last_os_error());}Ok(())});}
  let mut child=cmd.spawn()?;let pid=child.id().ok_or_else(||io::Error::other("missing pid"))? as i32;
  let input=child.stdin.take().unwrap();let output=child.stdout.take().unwrap();
  Ok(Self{child,pid,input,output,target:target.into(),last:Instant::now()})
 }
 #[cfg(test)]
 async fn run(&mut self,code:&str,seconds:u64)->(Value,bool){self.run_controlled(code,seconds,None,&Trace::new(random_hex())).await}
 async fn run_controlled(&mut self,code:&str,seconds:u64,control:Option<Control>,trace:&Trace)->(Value,bool){
  let run_start=Instant::now();
  let mut first_read=None;let mut write_ms=None;let mut read_bytes=0usize;let mut read_chunks=0usize;let mut read_timeouts=0usize;let mut marker_ms=None;
  let marker=format!("MENTOR_{}",random_hex());
  let command=if self.target=="python"{format!("{marker} {}\n",STANDARD.encode(code))}else{format!("builtin eval {}; builtin printf '\\n{marker}:%s\\n' \"$?\"\n",shell_quote(code))};
  let mut captured=Vec::new();let mut pending=Vec::new();let mut truncated=false;let prefix=format!("\n{marker}:");
  let pid=self.pid;
  let mut interrupted=false;
  trace.debug("shell_start",format_args!("repl={} pid={} timeout_seconds={} code_bytes={}",self.target,pid,seconds,code.len()));
  let result=tokio::time::timeout(Duration::from_secs(seconds),async{
   let input=&mut self.input;let output=&mut self.output;
   let read=async{let mut buf=[0u8;8192];let mut stop_at=None;loop{
    if control.as_ref().is_some_and(|c|c.0.load(Ordering::Relaxed))&&!interrupted{interrupted=true;unsafe{libc::kill(-pid,libc::SIGINT);};stop_at=Some(Instant::now()+Duration::from_millis(500));}
    if stop_at.is_some_and(|t|Instant::now()>=t){return Err(io::Error::new(io::ErrorKind::Interrupted,"cancelled"));}
    let n=match tokio::time::timeout(Duration::from_millis(100),output.read(&mut buf)).await{Ok(r)=>r?,Err(_)=>{read_timeouts+=1;continue}};if n==0{return Err(io::Error::new(io::ErrorKind::UnexpectedEof,"interpreter exited"));}
    if first_read.is_none(){first_read=Some(millis(run_start.elapsed()));trace.debug("first_pipe_read",format_args!("shell_elapsed_ms={:.3}",first_read.unwrap()));}
    read_bytes+=n;read_chunks+=1;
    pending.extend_from_slice(&buf[..n]);
    if let Some(i)=pending.windows(prefix.len()).position(|w|w==prefix.as_bytes()){
     if let Some(end)=pending[i+prefix.len()..].iter().position(|b|*b==b'\n'){
      if let Some(status)=std::str::from_utf8(&pending[i+prefix.len()..i+prefix.len()+end]).ok().and_then(|s|s.parse::<i32>().ok()){append(&mut captured,&pending[..i],&mut truncated);pending.clear();marker_ms=Some(millis(run_start.elapsed()));trace.debug("completion_marker",format_args!("shell_elapsed_ms={:.3} exit_code={status}",marker_ms.unwrap()));return Ok(status);}
     }
    }
    let p=prefix.as_bytes();let n=pending.windows(p.len()).position(|w|w==p).unwrap_or_else(||pending.len()-(1..p.len().min(pending.len()+1)).rev().find(|&n|pending.ends_with(&p[..n])).unwrap_or(0));
    if n>0{append(&mut captured,&pending[..n],&mut truncated);pending.drain(..n);}
    if let Some(c)=&control{let mut current=c.1.lock().unwrap();let next=(String::from_utf8_lossy(&captured).into_owned(),truncated);if *current!=next{*current=next;c.2.send_modify(|revision|*revision+=1);if let Some(e)=&c.3{e.emit("execution.output");}}}
   }};
   let write=async{let start=Instant::now();let result=input.write_all(command.as_bytes()).await;write_ms=Some(millis(start.elapsed()));trace.debug("stdin_write",format_args!("duration_ms={:.3} ok={}",write_ms.unwrap(),result.is_ok()));result};
   let (_,status)=tokio::try_join!(write,read)?;Ok::<i32,io::Error>(status)
  }).await;
  let finalize_start=Instant::now();
  append(&mut captured,&pending,&mut truncated);self.last=Instant::now();
  let (status,exit,lost)=if interrupted{("cancelled",None,true)}else{match result{Ok(Ok(0))=>("ok",Some(0),false),Ok(Ok(n))=>("error",Some(n),false),Ok(Err(_))=>("error",None,true),Err(_)=>("timeout",None,true)}};
  let response=json!({"status":status,"output":String::from_utf8_lossy(&captured),"truncated":truncated,"exit_code":exit,"session_lost":lost});
  trace.summary("shell_complete",run_start.elapsed(),format_args!("status={status} session_lost={lost} stdin_write_ms={write_ms:?} first_pipe_read_ms={first_read:?} marker_ms={marker_ms:?} read_bytes={read_bytes} read_chunks={read_chunks} read_timeouts={read_timeouts} output_bytes={} truncated={truncated} finalize_ms={:.3}",captured.len(),millis(finalize_start.elapsed())));
  (response,lost)
 }
}
fn append(out:&mut Vec<u8>,data:&[u8],truncated:&mut bool){let n=(LIMIT-out.len()).min(data.len());out.extend_from_slice(&data[..n]);*truncated|=n<data.len();}
#[derive(Clone)]
struct Slot{target:String,session:Arc<Mutex<Option<Session>>>}
impl Slot{
 fn new(target:&str)->Self{Self{target:target.into(),session:Arc::new(Mutex::new(None))}}
 fn try_lock_owned(self)->Result<tokio::sync::OwnedMutexGuard<Option<Session>>,tokio::sync::TryLockError>{self.session.try_lock_owned()}
 fn try_lock(&self)->Result<tokio::sync::MutexGuard<'_,Option<Session>>,tokio::sync::TryLockError>{self.session.try_lock()}
}
struct App{config:Config,token:String,sessions:Mutex<HashMap<String,Slot>>,stateless:Semaphore,jobs:Mutex<HashMap<String,Value>>,controls:Mutex<HashMap<String,Control>>,ws_slots:Arc<Semaphore>,events:events::EventBus}
fn error(status:StatusCode,msg:&str)->Response{(status,Json(json!({"error":msg}))).into_response()}
fn authorized(a:&App,h:&HeaderMap)->bool{h.get("authorization").and_then(|v|v.to_str().ok()).and_then(|s|s.strip_prefix("Bearer ")).map(|s|bool::from(s.as_bytes().ct_eq(a.token.as_bytes()))).unwrap_or(false)}
fn valid_id(s:&str)->bool{s.len()==64&&s.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b))}
async fn repls(State(a):State<Arc<App>>,h:HeaderMap)->Response{
 if !authorized(&a,&h){return error(StatusCode::UNAUTHORIZED,"Unauthorized");}
 let sudo_status=sudo::status(a.config.sudo_mode).await;
 Json(json!({"repls":[{"id":"bash","name":"Bash","sudo_status":sudo_status,"persistent":true,"async_execution":true,"web_terminal":true,"websocket_execution":true,"session_events":true,"default_timeout_seconds":a.config.timeout_seconds,"max_timeout_seconds":1800},{"id":"python","name":"Python","persistent":true,"async_execution":true,"web_terminal":true,"websocket_execution":true,"session_events":true,"default_timeout_seconds":a.config.timeout_seconds,"max_timeout_seconds":1800}]})).into_response()
}
#[derive(Deserialize)]
struct Request{repl_id:String,code:String,session_id:Option<String>,timeout_seconds:Option<u64>}
async fn execute(State(a):State<Arc<App>>,h:HeaderMap,body:Bytes)->Response{{let trace=Trace::new(random_hex());let response=execute_controlled(a,h,body,None,trace.clone()).await;trace.summary("sync_response_ready",trace.elapsed(),format_args!("http_status={}",response.status().as_u16()));response}}
async fn execute_controlled(a:Arc<App>,h:HeaderMap,body:Bytes,control:Option<Control>,trace:Trace)->Response{
 let parse_start=Instant::now();
 if !authorized(&a,&h){return error(StatusCode::UNAUTHORIZED,"Unauthorized");}
 let Ok(r)=serde_json::from_slice::<Request>(&body)else{return error(StatusCode::BAD_REQUEST,"Invalid request");};
 if !matches!(r.repl_id.as_str(),"bash"|"python")||r.code.trim().is_empty()||r.code.len()>LIMIT||r.code.contains('\0')||r.timeout_seconds.is_some_and(|t|t==0||t>1800){return error(StatusCode::BAD_REQUEST,"Invalid request");}
 trace.debug("request_validated",format_args!("repl={} persistent={} parse_ms={:.3}",r.repl_id,r.session_id.is_some(),millis(parse_start.elapsed())));
 let Some(id)=r.session_id else{
  let Ok(_permit)=a.stateless.try_acquire()else{return error(StatusCode::CONFLICT,"Runner busy");};
  let spawn_start=Instant::now();
  let Ok(mut s)=Session::spawn(&r.repl_id,&a.config)else{return error(StatusCode::INTERNAL_SERVER_ERROR,"Execution failed");};
  trace.debug("session_spawned",format_args!("duration_ms={:.3}",millis(spawn_start.elapsed())));
  let(mut v,_)=s.run_controlled(&r.code,r.timeout_seconds.unwrap_or(a.config.timeout_seconds),control,&trace).await;v.as_object_mut().unwrap().remove("session_lost");return Json(v).into_response();
 };
 if !valid_id(&id){return error(StatusCode::BAD_REQUEST,"Invalid session");}
 let lock_start=Instant::now();let mut map=a.sessions.lock().await;trace.debug("session_registry_locked",format_args!("wait_ms={:.3}",millis(lock_start.elapsed())));let created=!map.contains_key(&id);
 if created&&map.len()>=8{return error(StatusCode::CONFLICT,"Session limit reached");}
 let slot=map.entry(id.clone()).or_insert_with(||Slot::new(&r.repl_id)).clone();
 let Ok(mut guard)=slot.try_lock_owned()else{trace.debug("session_busy",format_args!(""));return error(StatusCode::CONFLICT,"Session busy");};
 trace.debug("session_acquired",format_args!("created={created}"));
 let spawn_start=Instant::now();
 if guard.is_none(){match Session::spawn(&r.repl_id,&a.config){Ok(s)=>*guard=Some(s),Err(_)=>{map.remove(&id);return error(StatusCode::INTERNAL_SERVER_ERROR,"Session execution failed");}}}
 if created{trace.debug("session_spawned",format_args!("duration_ms={:.3}",millis(spawn_start.elapsed())));}
 drop(map);
 if guard.as_ref().unwrap().target!=r.repl_id{return error(StatusCode::BAD_REQUEST,"Session target mismatch");}
 a.events.emit(if created{"session.created"}else{"session.updated"},Some(&id),None);
 let job=tokio::spawn(async move{
  trace.debug("session_task_started",format_args!(""));
  let(mut v,lost)=guard.as_mut().unwrap().run_controlled(&r.code,r.timeout_seconds.unwrap_or(a.config.timeout_seconds),control,&trace).await;v["session_created"]=json!(created);
  if lost{let mut map=a.sessions.lock().await;map.remove(&id);*guard=None;a.events.emit("session.closed",Some(&id),None);}else{drop(guard);a.events.emit("session.updated",Some(&id),None);}v
 });
 match job.await{Ok(v)=>Json(v).into_response(),Err(_)=>error(StatusCode::INTERNAL_SERVER_ERROR,"Execution failed")}
}
fn now_seconds()->u64{std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs()}
async fn start_execution(State(a):State<Arc<App>>,h:HeaderMap,body:Bytes)->Response{
 let accepted_start=Instant::now();
 if !authorized(&a,&h){return error(StatusCode::UNAUTHORIZED,"Unauthorized");}
 let Ok(r)=serde_json::from_slice::<Request>(&body)else{return error(StatusCode::BAD_REQUEST,"Invalid request");};
 if !matches!(r.repl_id.as_str(),"bash"|"python")||r.code.trim().is_empty()||r.code.len()>LIMIT||r.code.contains('\0')||r.timeout_seconds.is_some_and(|t|t==0||t>1800)||r.session_id.as_ref().is_some_and(|id|!valid_id(id)){return error(StatusCode::BAD_REQUEST,"Invalid request");}
 let mut jobs=a.jobs.lock().await;
 let previous_count=jobs.len();
 jobs.retain(|_,j|j["finished_at"].as_u64().map(|t|now_seconds().saturating_sub(t)<1800).unwrap_or(true));
 if jobs.len()!=previous_count{a.events.emit("state.invalidated",None,None);}
 if jobs.len()>=128||jobs.values().filter(|j|j["status"]=="running").count()>=8{return error(StatusCode::CONFLICT,"Execution limit reached");}
 let id=random_hex();let trace=Trace::from_start(id.clone(),accepted_start);
 trace.debug("async_registry_locked",format_args!(""));
 let initial=json!({"code":r.code,"execution_id":id,"status":"running","output":"","repl_id":r.repl_id,"session_id":r.session_id,"started_at":now_seconds(),"timeout_seconds":r.timeout_seconds.unwrap_or(a.config.timeout_seconds)});
 let control=Arc::new((AtomicBool::new(false),std::sync::Mutex::new((String::new(),false)),tokio::sync::watch::channel(0).0,Some(events::ExecutionEvents{bus:a.events.clone(),session_id:r.session_id.clone(),execution_id:id.clone()})));
 a.controls.lock().await.insert(id.clone(),control.clone());jobs.insert(id.clone(),initial.clone());a.events.emit("execution.started",r.session_id.as_deref(),Some(&id));drop(jobs);
 trace.debug("async_accepted",format_args!(""));
 tokio::spawn(async move{
  trace.debug("async_task_started",format_args!(""));
  let response=execute_controlled(a.clone(),h,body,Some(control),trace.clone()).await;
  trace.debug("async_response_ready",format_args!("http_status={}",response.status().as_u16()));
  let status=response.status();
  let result=match axum::body::to_bytes(response.into_body(),1048576).await{
   Ok(bytes)=>serde_json::from_slice::<Value>(&bytes).unwrap_or(json!({})),Err(_)=>json!({})
  };
  let mut jobs=a.jobs.lock().await;
  if let Some(job)=jobs.get_mut(&id){
   if status.is_success()&&result["status"].is_string(){
    if let Some(fields)=result.as_object(){for(k,v)in fields{job[k]=v.clone();}}
   }else{job["status"]=json!("error");job["output"]=json!(result["error"].as_str().unwrap_or("Execution failed"));job["exit_code"]=Value::Null;}
   job["finished_at"]=json!(now_seconds());
   a.events.emit("execution.completed",job["session_id"].as_str(),Some(&id));
  }
  if let Some(control)=a.controls.lock().await.remove(&id){control.2.send_modify(|revision|*revision+=1);}
  drop(jobs);
  trace.summary("async_result_published",trace.elapsed(),format_args!("http_status={}",status.as_u16()));
 });
 (StatusCode::ACCEPTED,Json(initial)).into_response()
}
async fn execution_status(State(a):State<Arc<App>>,h:HeaderMap,Path(id):Path<String>)->Response{
 let poll_start=Instant::now();
 if !authorized(&a,&h){return error(StatusCode::UNAUTHORIZED,"Unauthorized");}
 match execution_snapshot(&a,&id).await{Some(v)=>{let status=if v["status"]=="running"{"running"}else{"terminal"};let response=Json(v).into_response();Trace::from_start(id.clone(),poll_start).debug("poll_response_ready",format_args!("status={status}"));response},None=>error(StatusCode::NOT_FOUND,"Not found")}
}
// Both HTTP and WS read exactly the same authoritative snapshot.
async fn execution_snapshot(a:&App,id:&str)->Option<Value>{
 let jobs=a.jobs.lock().await;
 let mut v=jobs.get(id)?.clone();
 if let Some(c)=a.controls.lock().await.get(id){let p=c.1.lock().unwrap();v["output"]=json!(p.0);v["truncated"]=json!(p.1);}
 Some(v)
}
async fn cancel_execution(State(a):State<Arc<App>>,h:HeaderMap,Path(id):Path<String>)->Response{
 if !authorized(&a,&h){return error(StatusCode::UNAUTHORIZED,"Unauthorized");}
 let jobs=a.jobs.lock().await;
 match jobs.get(&id){Some(j)=>{if let Some(c)=a.controls.lock().await.get(&id){c.0.store(true,Ordering::Relaxed);} (StatusCode::ACCEPTED,Json(j.clone())).into_response()},None=>error(StatusCode::NOT_FOUND,"Not found")}
}
async fn list_executions(State(a):State<Arc<App>>,h:HeaderMap)->Response{
 if !authorized(&a,&h){return error(StatusCode::UNAUTHORIZED,"Unauthorized");}
 let jobs=a.jobs.lock().await;
 let items:Vec<Value>=jobs.values().map(|j|{let mut v=j.clone();v.as_object_mut().unwrap().remove("output");v.as_object_mut().unwrap().remove("code");v}).collect();
 Json(json!({"executions":items})).into_response()
}
#[derive(Deserialize)]struct Reset{session_id:String}
fn process_cwd(pid:i32)->Option<String>{
 #[cfg(target_os="linux")]
 {std::fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|p|p.to_string_lossy().into_owned())}
 #[cfg(target_os="macos")]
 {
  // proc_pidinfo(PROC_PIDVNODEPATHINFO) includes the current directory.
  let mut info:libc::proc_vnodepathinfo=unsafe{std::mem::zeroed()};
  let size=std::mem::size_of::<libc::proc_vnodepathinfo>() as i32;
  let n=unsafe{libc::proc_pidinfo(pid,libc::PROC_PIDVNODEPATHINFO,0,(&mut info as *mut libc::proc_vnodepathinfo).cast(),size)};
  if n!=size{return None;}
  let bytes=info.pvi_cdir.vip_path.iter().flatten().map(|&c|c as u8).take_while(|&c|c!=0).collect::<Vec<_>>();
  if bytes.is_empty(){None}else{Some(String::from_utf8_lossy(&bytes).into_owned())}
 }
 #[cfg(not(any(target_os="linux",target_os="macos")))]
 {let _=pid;None}
}
// The immutable target belongs to the registry slot, so listing a running
// session never waits for its execution lock or guesses from execution history.
fn slot_metadata(slot:&Slot)->Value{
 match slot.try_lock(){
  Ok(mut guard)=>match guard.as_mut(){
   Some(s)=>{if matches!(s.child.try_wait(),Ok(None)){json!({"status":"idle","pid":s.pid,"cwd":process_cwd(s.pid),"repl_id":slot.target})}else{json!({"status":"not_started","pid":null,"cwd":null,"repl_id":slot.target})}},
   _=>json!({"status":"not_started","pid":null,"cwd":null,"repl_id":slot.target})
  },
  Err(_)=>json!({"status":"running","pid":null,"cwd":null,"repl_id":slot.target})
 }
}
async fn list_sessions(State(a):State<Arc<App>>,h:HeaderMap)->Response{
 if !authorized(&a,&h){return error(StatusCode::UNAUTHORIZED,"Unauthorized");}
 let map=a.sessions.lock().await;
 let mut sessions:Vec<Value>=map.iter().filter_map(|(id,slot)|{
  let mut item=slot_metadata(slot);
  if item["status"]=="not_started"{return None;}
  item["session_id"]=json!(id);
  Some(item)
 }).collect();
 sessions.sort_by(|a,b|a["session_id"].as_str().cmp(&b["session_id"].as_str()));
 Json(json!({"sessions":sessions})).into_response()
}
async fn session_metadata(State(a):State<Arc<App>>,h:HeaderMap,Path(id):Path<String>)->Response{
 if !authorized(&a,&h){return error(StatusCode::UNAUTHORIZED,"Unauthorized");}
 if !valid_id(&id){return error(StatusCode::BAD_REQUEST,"Invalid session");}
 let map=a.sessions.lock().await;
 let Some(slot)=map.get(&id).cloned()else{return Json(json!({"status":"not_started","pid":null,"cwd":null})).into_response();};
 Json(slot_metadata(&slot)).into_response()
}
async fn reset(State(a):State<Arc<App>>,h:HeaderMap,body:Bytes)->Response{
 if !authorized(&a,&h){return error(StatusCode::UNAUTHORIZED,"Unauthorized");}
 let Ok(r)=serde_json::from_slice::<Reset>(&body)else{return error(StatusCode::BAD_REQUEST,"Invalid session");};
 if !valid_id(&r.session_id){return error(StatusCode::BAD_REQUEST,"Invalid session");}
 let mut map=a.sessions.lock().await;
 if let Some(slot)=map.get(&r.session_id).cloned(){let Ok(mut g)=slot.try_lock_owned()else{return error(StatusCode::CONFLICT,"Session busy");};map.remove(&r.session_id);*g=None;a.events.emit("session.closed",Some(&r.session_id),None);}
 Json(json!({"status":"ok"})).into_response()
}
async fn web_terminal()->Response{
 ([(axum::http::header::CONTENT_SECURITY_POLICY,"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),(axum::http::header::CACHE_CONTROL,"no-store"),(axum::http::header::X_CONTENT_TYPE_OPTIONS,"nosniff")],axum::response::Html(include_str!("terminal.html"))).into_response()
}
async fn web_terminal_js()->Response{
 ([(axum::http::header::CONTENT_TYPE,"text/javascript; charset=utf-8"),(axum::http::header::CACHE_CONTROL,"no-store"),(axum::http::header::X_CONTENT_TYPE_OPTIONS,"nosniff")],include_str!("terminal.js")).into_response()
}
#[tokio::main]
async fn main()->Result<(),Box<dyn std::error::Error>>{
 if unsafe{libc::geteuid()}==0{return Err("Do not run Mentor as root".into());}
 let args=Args::parse();
 if args.sudo_setup {sudo_setup::interactive()?;return Ok(());}
 if args.sudo_status {sudo_setup::show_status()?;return Ok(());}
 let config:Config=match args.config{Some(p)=>toml::from_str(&std::fs::read_to_string(p)?)?,None=>setup::interactive()?};
 if config.timeout_seconds==0||config.timeout_seconds>1800||config.idle_seconds==0{return Err("Invalid timeout (1..1800 seconds) or idle interval".into());}
 if !config.workdir.is_dir(){return Err("Invalid workdir".into());}
 let token=match std::env::var("MENTOR_TOKEN"){Ok(s) if s.len()>=32=>s,Ok(_)=>return Err("MENTOR_TOKEN must be at least 32 characters".into()),Err(std::env::VarError::NotPresent)=>random_hex(),Err(e)=>return Err(e.into())};
 if config.sudo_mode==sudo::Mode::Existing {
  eprintln!("Warning: passwordless sudo may grant remote REPL clients root access. Use only trusted networks and protect the token.");
  eprintln!("Passwordless sudo probe: {}",sudo::status(config.sudo_mode).await);
 }
 let listener=tokio::net::TcpListener::bind(&config.bind).await?;
 eprintln!("Mentor listening on {}",listener.local_addr()?);eprintln!("Mentor token: {token}");
 let a=Arc::new(App{config,token,sessions:Mutex::new(HashMap::new()),stateless:Semaphore::new(1),jobs:Mutex::new(HashMap::new()),controls:Mutex::new(HashMap::new()),ws_slots:Arc::new(Semaphore::new(32)),events:events::EventBus::new()});
 let reaper=a.clone();tokio::spawn(async move{loop{tokio::time::sleep(Duration::from_secs(30)).await;let mut map=reaper.sessions.lock().await;map.retain(|id,slot|{let keep=match slot.try_lock(){Ok(g)=>g.as_ref().map(|s|s.last.elapsed()<Duration::from_secs(reaper.config.idle_seconds)).unwrap_or(false),Err(_)=>true};if !keep{reaper.events.emit("session.closed",Some(id),None);}keep});}});
 let app=Router::new().route("/ws/v1",get(websocket::upgrade)).route("/terminal",get(web_terminal)).route("/terminal.js",get(web_terminal_js)).route("/v1/repls",get(repls)).route("/v1/execute",post(execute)).route("/v1/executions",get(list_executions).post(start_execution)).route("/v1/executions/:id",get(execution_status)).route("/v1/executions/:id/cancel",post(cancel_execution)).route("/v1/sessions",get(list_sessions)).route("/v1/sessions/reset",post(reset)).route("/v1/sessions/:id",get(session_metadata)).layer(DefaultBodyLimit::max(400000)).with_state(a.clone());
 axum::serve(listener,app).with_graceful_shutdown(async{let mut term=tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("signal");tokio::select!{_=tokio::signal::ctrl_c()=>{},_=term.recv()=>{}}}).await?;
 a.sessions.lock().await.clear();Ok(())
}
#[cfg(test)]
mod tests{
 use super::*;
 #[test]fn tokens_and_ids(){let a=random_hex();assert!(valid_id(&a));assert_ne!(a,random_hex());assert!(!valid_id("abc"));}
 #[test]fn bounded_output(){let mut out=vec![];let mut truncated=false;append(&mut out,&vec![0;LIMIT+1],&mut truncated);assert_eq!(out.len(),LIMIT);assert!(truncated);}
 #[tokio::test]async fn login_shell_opt_in(){
  let mut config=Config::default();
  let mut regular=Session::spawn("bash",&config).unwrap();
  assert_eq!(regular.run("shopt -q login_shell",5).await.0["status"],"error");
  config.login_shell=true;
  let mut login=Session::spawn("bash",&config).unwrap();
  assert_eq!(login.run("shopt -q login_shell",5).await.0["status"],"ok");
 }
 #[tokio::test]async fn session_cwd_tracks_interpreter(){
  let mut s=Session::spawn("bash",&Config::default()).unwrap();
  assert_eq!(s.run("cd /",5).await.0["status"],"ok");
  assert_eq!(process_cwd(s.pid).as_deref(),Some("/"));
 }
 #[tokio::test]async fn persistent_bash(){let mut s=Session::spawn("bash",&Config::default()).unwrap();assert_eq!(s.run("x=42",5).await.0["status"],"ok");assert_eq!(s.run("echo $x",5).await.0["output"],"42\n");}
 #[tokio::test]async fn bash_quoting_without_external_tools(){
  let mut s=Session::spawn("bash",&Config::default()).unwrap();
  assert_eq!(s.run("PATH=/nonexistent",5).await.0["status"],"ok");
  let code=r#"value="it's literal: \$HOME"
printf '%s\n' "$value"
printf '%s\n' '$(not-a-command) ; *'
cat_placeholder='unused'
"#;
  let (v,lost)=s.run(code,5).await;
  assert!(!lost);
  assert_eq!(v["status"],"ok");
  assert_eq!(v["output"],"it's literal: $HOME\n$(not-a-command) ; *\n");
  assert_eq!(s.run("printf '%s' \"$value\"",5).await.0["output"],"it's literal: $HOME");
  assert_eq!(s.run("false",5).await.0["exit_code"],1);
  assert_eq!(s.run("printf '%s' 'still alive'",5).await.0["output"],"still alive");
  let (v,lost)=s.run("printf '%s\\n' 'Привіт'\n# trailing comment\n",5).await;
  assert!(!lost);
  assert_eq!(v["output"],"Привіт\n");
 }
 #[tokio::test]async fn controlled_output_and_cancel(){
  let mut session=Session::spawn("bash",&Config::default()).unwrap();
  let control=Arc::new((AtomicBool::new(false),std::sync::Mutex::new((String::new(),false)),tokio::sync::watch::channel(0).0,None));
  let observer=control.clone();
  let run=tokio::spawn(async move{session.run_controlled("echo ready; sleep 20",30,Some(control),&Trace::new(random_hex())).await});
  tokio::time::timeout(Duration::from_secs(5),async{
   loop{if observer.1.lock().unwrap().0.contains("ready"){break;}tokio::time::sleep(Duration::from_millis(20)).await;}
  }).await.unwrap();
  observer.0.store(true,Ordering::Relaxed);
  let (result,lost)=tokio::time::timeout(Duration::from_secs(5),run).await.unwrap().unwrap();
  assert_eq!(result["status"],"cancelled");assert!(lost);
 }
 #[tokio::test]async fn controlled_timeout(){
  let mut s=Session::spawn("bash",&Config::default()).unwrap();
  let (v,lost)=s.run("sleep 20",1).await;
  assert_eq!(v["status"],"timeout");assert!(lost);
 }
 #[tokio::test]async fn persistent_python(){let mut s=Session::spawn("python",&Config::default()).unwrap();assert_eq!(s.run("x=42",5).await.0["status"],"ok");assert_eq!(s.run("x+1",5).await.0["output"],"43\n");}
}
