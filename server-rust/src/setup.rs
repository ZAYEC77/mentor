use super::Config;
use std::{io::{self,BufRead,Write,IsTerminal},net::{IpAddr,Ipv4Addr,Ipv6Addr,SocketAddr},path::PathBuf};

#[derive(Clone,Debug,PartialEq,Eq)]
struct Interface { name:String, ip:IpAddr, scope:u32 }

fn interfaces()->io::Result<Vec<Interface>>{
    let mut head=std::ptr::null_mut();
    if unsafe{libc::getifaddrs(&mut head)}!=0{return Err(io::Error::last_os_error());}
    struct Guard(*mut libc::ifaddrs);
    impl Drop for Guard {fn drop(&mut self){unsafe{libc::freeifaddrs(self.0)}}}
    let _guard=Guard(head);
    let mut found=vec![];
    let mut ptr=head;
    while !ptr.is_null(){
        let item=unsafe{&*ptr};
        ptr=item.ifa_next;
        if item.ifa_addr.is_null()||item.ifa_name.is_null()||item.ifa_flags & libc::IFF_UP as u32==0{continue;}
        let name=unsafe{std::ffi::CStr::from_ptr(item.ifa_name)}.to_string_lossy().into_owned();
        let (ip,scope)=match unsafe{(*item.ifa_addr).sa_family as i32}{
            libc::AF_INET=>{let a=unsafe{&*(item.ifa_addr as *const libc::sockaddr_in)};(IpAddr::V4(Ipv4Addr::from(a.sin_addr.s_addr.to_ne_bytes())),0)},
            libc::AF_INET6=>{let a=unsafe{&*(item.ifa_addr as *const libc::sockaddr_in6)};(IpAddr::V6(Ipv6Addr::from(a.sin6_addr.s6_addr)),a.sin6_scope_id)},
            _=>continue
        };
        if ip.is_unspecified()||ip.is_multicast(){continue;}
        let entry=Interface{name,ip,scope};
        if !found.contains(&entry){found.push(entry);}
    }
    found.sort_by_key(|a|(!a.ip.is_loopback(),a.ip.is_ipv6(),a.name.clone(),a.ip));
    Ok(found)
}

fn ask<R:BufRead,W:Write,T>(input:&mut R,out:&mut W,label:&str,default:&str,parse:impl Fn(&str)->Option<T>)->io::Result<T>{
    loop{
        write!(out,"{label} [{default}]: ")?;out.flush()?;
        let mut line=String::new();
        if input.read_line(&mut line)?==0{return Err(io::Error::new(io::ErrorKind::UnexpectedEof,"Interactive setup cancelled (EOF)"));}
        let line=line.trim();
        if let Some(value)=parse(if line.is_empty(){default}else{line}){return Ok(value);}
        writeln!(out,"Invalid value. Try again.")?;
    }
}
fn boolean(s:&str)->Option<bool>{match s.to_ascii_lowercase().as_str(){"y"|"yes"=>Some(true),"n"|"no"=>Some(false),_=>None}}
fn socket(i:&Interface,port:u16)->SocketAddr{
    match i.ip{IpAddr::V4(ip)=>SocketAddr::new(ip.into(),port),IpAddr::V6(ip)=>SocketAddr::V6(std::net::SocketAddrV6::new(ip,port,0,i.scope))}
}
fn configure<R:BufRead,W:Write>(input:&mut R,out:&mut W,mut addresses:Vec<Interface>,cwd:PathBuf)->io::Result<Config>{
    // Loopback is always the safe default, even if enumeration was incomplete.
    let loopback=IpAddr::V4(Ipv4Addr::LOCALHOST);
    if let Some(i)=addresses.iter().position(|a|a.ip==loopback){addresses.swap(0,i);}
    else{addresses.insert(0,Interface{name:"loopback".into(),ip:loopback,scope:0});}
    writeln!(out,"\nMentor server setup\nChoose a listening address (only trusted private networks):")?;
    for (i,a) in addresses.iter().enumerate(){writeln!(out,"  {}) {} — {}{}",i+1,a.name,a.ip,if a.scope!=0{format!("%{}",a.scope)}else{String::new()})?;}
    let index=ask(input,out,"Interface","1",|s|s.parse::<usize>().ok().filter(|n|*n>=1&&*n<=addresses.len()))?-1;
    let address=&addresses[index];
    if !address.ip.is_loopback(){
        writeln!(out,"Warning: this permits remote access to a native command runner. Use a trusted private network.")?;
        if !ask(input,out,"Confirm remote bind (y/n)","n",boolean)?{return Err(io::Error::new(io::ErrorKind::Interrupted,"Remote bind declined"));}
    }
    let port=ask(input,out,"Port","8090",|s|s.parse::<u16>().ok().filter(|n|*n>0))?;
    let default_dir=cwd.to_string_lossy().into_owned();
    let workdir=ask(input,out,"Initial working directory",&default_dir,|s|{let p=PathBuf::from(s);p.canonicalize().ok().filter(|p|p.is_dir())})?;
    let inherit_env=ask(input,out,"Inherit host environment (y/n)","y",boolean)?;
    let login_shell=ask(input,out,"Bash login shell (y/n)","n",boolean)?;
    let timeout_seconds=ask(input,out,"Default execution timeout in seconds (1–1800)","300",|s|s.parse::<u64>().ok().filter(|n|(1..=1800).contains(n)))?;
    let idle_seconds=ask(input,out,"Idle session lifetime in seconds","1800",|s|s.parse::<u64>().ok().filter(|n|*n>0))?;
    let sudo_mode=ask(input,out,"Passwordless sudo discovery (disabled/existing)","disabled",|s|match s{"disabled"=>Some(super::sudo::Mode::Disabled),"existing"=>Some(super::sudo::Mode::Existing),_=>None})?;
    if sudo_mode==super::sudo::Mode::Existing {
        writeln!(out,"Warning: existing NOPASSWD rules may grant remote clients root access. Mentor does not install or change sudoers rules.")?;
        if !ask(input,out,"Confirm sudo discovery (y/n)","n",boolean)?{return Err(io::Error::new(io::ErrorKind::Interrupted,"Sudo discovery declined"));}
    }
    let bind=socket(address,port).to_string();
    writeln!(out,"\nBind: {bind}\nWorking directory: {}\nInherit environment: {inherit_env}\nLogin shell: {login_shell}\nTimeout: {timeout_seconds}s\nIdle lifetime: {idle_seconds}s",workdir.display())?;
    if !ask(input,out,"Start server (y/n)","y",boolean)?{return Err(io::Error::new(io::ErrorKind::Interrupted,"Startup cancelled"));}
    Ok(Config{bind,workdir,inherit_env,login_shell,timeout_seconds,idle_seconds,sudo_mode})
}
pub(super) fn interactive()->io::Result<Config>{
    let stdin=io::stdin();let stderr=io::stderr();
    if !stdin.is_terminal()||!stderr.is_terminal(){return Err(io::Error::new(io::ErrorKind::InvalidInput,"Interactive setup requires a terminal; pass --config for unattended startup"));}
    let addresses=interfaces()?;
    configure(&mut stdin.lock(),&mut stderr.lock(),addresses,std::env::current_dir()?)
}

#[cfg(test)]
mod tests{
    use super::*;
    fn loopback()->Vec<Interface>{vec![Interface{name:"lo".into(),ip:Ipv4Addr::LOCALHOST.into(),scope:0}]}
    #[test]fn defaults(){
        let mut input=io::Cursor::new(b"\n\n\n\n\n\n\n\n\n");let mut out=vec![];
        let c=configure(&mut input,&mut out,loopback(),std::env::current_dir().unwrap()).unwrap();
        assert_eq!(c.bind,"127.0.0.1:8090");assert!(c.inherit_env);assert!(!c.login_shell);assert_eq!(c.timeout_seconds,300);assert_eq!(c.idle_seconds,1800);assert_eq!(c.sudo_mode,super::super::sudo::Mode::Disabled);
    }
    #[test]fn custom_and_invalid_port(){
        let mut input=io::Cursor::new(b"1\n0\n99999\n9090\n/\nn\ny\n60\n120\ndisabled\ny\n");let mut out=vec![];
        let c=configure(&mut input,&mut out,loopback(),std::env::current_dir().unwrap()).unwrap();
        assert_eq!(c.bind,"127.0.0.1:9090");assert_eq!(c.workdir,PathBuf::from("/"));assert!(!c.inherit_env);assert!(c.login_shell);assert_eq!(c.timeout_seconds,60);assert_eq!(c.idle_seconds,120);
        assert!(String::from_utf8(out).unwrap().contains("Invalid value"));
    }
    #[test]fn existing_requires_confirmation(){
        let mut input=io::Cursor::new(b"\n\n\n\n\n\n\nexisting\nn\n");
        assert!(configure(&mut input,&mut vec![],loopback(),std::env::current_dir().unwrap()).is_err());
    }
    #[test]fn existing_confirmed(){
        let mut input=io::Cursor::new(b"\n\n\n\n\n\n\nexisting\ny\ny\n");
        let c=configure(&mut input,&mut vec![],loopback(),std::env::current_dir().unwrap()).unwrap();
        assert_eq!(c.sudo_mode,super::super::sudo::Mode::Existing);
    }
    #[test]fn eof_cancels(){assert!(configure(&mut io::Cursor::new(b""),&mut vec![],loopback(),PathBuf::from("/")).is_err());}
    #[test]fn remote_requires_confirmation(){
        let mut a=loopback();a.push(Interface{name:"vpn".into(),ip:"10.0.0.1".parse().unwrap(),scope:0});
        assert!(configure(&mut io::Cursor::new(b"2\nn\n"),&mut vec![],a,PathBuf::from("/")).is_err());
    }
}
