use std::path::Path;

use tauri::WebviewWindow;

#[tauri::command]
pub(crate) async fn choose_project_folder(window: WebviewWindow) -> Result<Option<String>, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            let dialog = rfd::AsyncFileDialog::new()
                .set_parent(&parent)
                .set_title("Choose a project folder")
                .set_can_create_directories(true)
                .pick_folder();
            tauri::async_runtime::spawn(async move {
                let choice = dialog.await;
                let _ = send.send(folder_path(choice.as_ref().map(rfd::FileHandle::path)));
            });
        })
        .map_err(|error| error.to_string())?;
    receive.await.map_err(|error| error.to_string())?
}

fn folder_path(choice: Option<&Path>) -> Result<Option<String>, String> {
    choice
        .map(|path| {
            path.to_str()
                .map(str::to_owned)
                .ok_or_else(|| "The folder path is not valid Unicode.".to_owned())
        })
        .transpose()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::utils::config::{CapabilityEntry, Config};

    #[test]
    fn cancel_returns_none() {
        assert_eq!(folder_path(None), Ok(None));
    }

    #[test]
    fn a_unicode_path_is_returned_unchanged() {
        let path = "/projects/café";
        assert_eq!(
            folder_path(Some(Path::new(path))),
            Ok(Some(path.to_owned()))
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_non_unicode_path_is_rejected() {
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt};

        let path = Path::new(OsStr::from_bytes(b"/projects/\xff"));
        assert_eq!(
            folder_path(Some(path)),
            Err("The folder path is not valid Unicode.".to_owned())
        );
    }

    #[test]
    fn only_the_main_window_can_choose_a_folder() {
        let config: Config = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let mut grants = Vec::new();
        for entry in &config.app.security.capabilities {
            let CapabilityEntry::Inlined(capability) = entry else {
                panic!("inspect referenced capabilities for folder and dialog permissions");
            };
            for permission in &capability.permissions {
                let id = permission.identifier().as_ref();
                assert!(!id.starts_with("dialog:"), "unexpected permission: {id}");
                if id == "allow-choose-project-folder" {
                    assert!(capability.webviews.is_empty());
                    grants.push(capability.windows.as_slice());
                }
            }
        }
        assert_eq!(grants, [&["main"]]);
    }
}
