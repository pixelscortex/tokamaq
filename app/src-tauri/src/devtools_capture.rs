use tauri::WebviewWindow;

#[cfg(target_os = "macos")]
pub async fn capture_window_png(window: WebviewWindow) -> Result<Vec<u8>, String> {
    use block2::RcBlock;
    use objc2_app_kit::NSImage;
    use objc2_foundation::NSError;
    use objc2_web_kit::WKWebView;
    use std::sync::{Arc, Mutex};
    use tokio::sync::oneshot;

    let (tx, rx) = oneshot::channel::<Result<Vec<u8>, String>>();
    let slot = Arc::new(Mutex::new(Some(tx)));

    let dispatch_res = window.with_webview(move |platform| {
        let sender = slot.clone();
        let handler = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let outcome = if !error.is_null() {
                // SAFETY: WebKit passes a valid NSError pointer when non-null.
                let err = unsafe { &*error };
                Err(format!(
                    "WKWebView snapshot error: {}",
                    err.localizedDescription()
                ))
            } else if image.is_null() {
                Err("WKWebView returned an empty snapshot image".into())
            } else {
                // SAFETY: WebKit passes a valid NSImage pointer on success.
                let ns_image = unsafe { &*image };
                ns_image_to_png(ns_image)
            };
            if let Ok(mut guard) = sender.lock()
                && let Some(tx) = guard.take()
            {
                let _ = tx.send(outcome);
            }
        });
        // SAFETY: `platform.inner()` is the window's WKWebView on the macOS main thread.
        unsafe {
            let wk: &WKWebView = &*platform.inner().cast();
            wk.takeSnapshotWithConfiguration_completionHandler(None, &handler);
        }
    });

    if let Err(err) = dispatch_res {
        return Err(format!("Could not access native webview: {err}"));
    }

    tokio::time::timeout(std::time::Duration::from_secs(10), rx)
        .await
        .map_err(|_| "Timed out waiting for WKWebView snapshot".to_owned())?
        .map_err(|_| "WKWebView snapshot channel closed".to_owned())?
}

#[cfg(target_os = "macos")]
fn ns_image_to_png(image: &objc2_app_kit::NSImage) -> Result<Vec<u8>, String> {
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    use objc2_foundation::NSDictionary;

    let tiff = image
        .TIFFRepresentation()
        .ok_or_else(|| "Could not read TIFF bytes from NSImage".to_owned())?;
    let rep = NSBitmapImageRep::imageRepWithData(&tiff)
        .ok_or_else(|| "Could not build NSBitmapImageRep from snapshot".to_owned())?;
    let empty = NSDictionary::new();
    // SAFETY: Empty dictionary is valid for PNG encoding properties.
    let png = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &empty) }
        .ok_or_else(|| "Could not encode snapshot as PNG".to_owned())?;
    Ok(png.to_vec())
}

#[cfg(not(target_os = "macos"))]
pub async fn capture_window_png(_window: WebviewWindow) -> Result<Vec<u8>, String> {
    Err("Native window capture is currently implemented on macOS only".into())
}
