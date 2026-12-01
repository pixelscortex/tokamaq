use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
pub(crate) async fn choose_project_folder(window: WebviewWindow) -> Result<Option<String>, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Choose where to keep this project")
        .pick_folder(move |choice| {
            let _ = send.send(choice);
        });
    let choice = receive.await.map_err(|error| error.to_string())?;
    choice
        .map(|file| {
            file.into_path()
                .map_err(|error| error.to_string())?
                .into_os_string()
                .into_string()
                .map_err(|_| "The folder path is not valid Unicode.".to_owned())
        })
        .transpose()
}
