//! Read-only probe of existing OS policy. Never collects credentials or changes sudoers.
use serde::Deserialize;
use std::{process::Stdio,time::Duration};
use tokio::process::Command;

#[derive(Clone,Copy,Debug,Default,Deserialize,PartialEq,Eq)]
#[serde(rename_all="snake_case")]
pub(super) enum Mode {
    #[default]
    Disabled,
    Existing,
}

pub(super) async fn status(mode:Mode)->&'static str {
    if mode==Mode::Disabled {return "disabled";}
    let mut cmd=Command::new("/usr/bin/sudo");
    cmd.args(["-k","-n","/usr/bin/true"])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .kill_on_drop(true);
    match tokio::time::timeout(Duration::from_secs(2),cmd.status()).await {
        Ok(Ok(exit)) if exit.success()=>"available",
        _=>"unavailable",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn disabled_does_not_probe(){assert_eq!(status(Mode::Disabled).await,"disabled");}
    #[test]
    fn config_modes(){
        assert_eq!(toml::from_str::<crate::Config>("").unwrap().sudo_mode,Mode::Disabled);
        assert_eq!(toml::from_str::<crate::Config>("sudo_mode = \"existing\"").unwrap().sudo_mode,Mode::Existing);
        assert!(toml::from_str::<crate::Config>("sudo_mode = \"unknown\"").is_err());
    }
}
