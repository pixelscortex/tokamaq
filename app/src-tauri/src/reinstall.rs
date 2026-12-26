use rfd::{MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use std::{path::Path, process::Command};

pub const MENU_ID: &str = "tokamaq-reinstall";
pub const SOURCE: Option<&str> = option_env!("TOKAMAQ_REINSTALL_SOURCE");

pub fn request() {
    let Some(source) = SOURCE else {
        return;
    };
    let launcher = Path::new(source).join("Reinstall Tokamaq.command");
    if !launcher.is_file() {
        error(
            "The original checkout is unavailable. Open Reinstall Tokamaq.command in your current checkout to reconnect it.",
        );
        return;
    }
    let choice = MessageDialog::new()
        .set_title("Rebuild and reinstall Tokamaq?")
        .set_description(format!(
            "Terminal will run the installer from this checkout, including uncommitted changes. Only continue if you trust its contents.\n\n{source}\n\nAfter a successful build, Tokamaq will quit, replace /Applications/Tokamaq.app and reopen."
        ))
        .set_buttons(MessageButtons::OkCancelCustom("Rebuild".into(), "Cancel".into()))
        .show();
    if choice != MessageDialogResult::Custom("Rebuild".into()) {
        return;
    }
    if !Command::new("/usr/bin/open")
        .args(["-a", "Terminal"])
        .arg(launcher)
        .status()
        .is_ok_and(|status| status.success())
    {
        error(
            "Could not launch Terminal. Open Reinstall Tokamaq.command in the checkout to try again.",
        );
    }
}

fn error(message: &str) {
    MessageDialog::new()
        .set_level(MessageLevel::Error)
        .set_title("Could not start the Tokamaq installer")
        .set_description(message)
        .show();
}
