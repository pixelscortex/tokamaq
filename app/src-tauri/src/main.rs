#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod devtools;
mod devtools_capture;
mod folder;
mod quit;
#[cfg(target_os = "macos")]
mod reinstall;
mod runner;
mod sign_in_return;

use tauri::{Manager, RunEvent, WindowEvent};

fn main() {
    let _telemetry = tokamaq_telemetry::init("tokamaq-app");
    let builder = tauri::Builder::default();
    // Windows draws a menu bar inside the window. The shell is the title bar
    // there, so the app has no menu; closing the window still asks first.
    #[cfg(not(windows))]
    let builder = builder.menu(quit::menu);
    builder
        .setup(|app| {
            runner::start(app.handle());
            app.manage(devtools::Devtools::start(app.handle()));
            Ok(())
        })
        .manage(quit::Quit::default())
        .on_menu_event(|app, event| {
            if event.id() == quit::MENU_ID {
                quit::request(app);
            }
            #[cfg(target_os = "macos")]
            if event.id() == reinstall::MENU_ID {
                reinstall::request();
            }
        })
        .on_window_event(|window, event| {
            // Closing the window quits the app: ask first, like the Quit item.
            if let WindowEvent::CloseRequested { api, .. } = event
                && !window.state::<quit::Quit>().finished()
            {
                api.prevent_close();
                quit::request(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            folder::choose_project_folder,
            runner::tokamaq_endpoint,
            runner::tokamaq_set_remote_runner,
            runner::tokamaq_wait_remote_runner,
            runner::reveal_plugins_folder,
            quit::quit_listen,
            quit::quit_hold,
            quit::quit_cancel,
            quit::quit_confirm,
            sign_in_return::sign_in_open_browser,
            sign_in_return::platform_sign_in,
            devtools::devtools_attach,
            devtools::devtools_reply,
            devtools::devtools_push,
            devtools::devtools_status,
            devtools::devtools_set_enabled
        ])
        .build(tauri::generate_context!())
        .expect("Tauri application failed")
        .run(|app, event| {
            if let RunEvent::ExitRequested { ref api, .. } = event
                && !app.state::<quit::Quit>().finished()
            {
                api.prevent_exit();
                quit::request(app);
            }
            if matches!(event, RunEvent::Exit) {
                app.state::<devtools::Devtools>().cleanup();
            }
        });
}
