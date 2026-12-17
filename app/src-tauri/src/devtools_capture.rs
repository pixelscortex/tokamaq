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

#[cfg(windows)]
pub async fn capture_window_png(window: WebviewWindow) -> Result<Vec<u8>, String> {
    use std::{cell::RefCell, rc::Rc};
    use tokio::sync::oneshot;
    use webview2_com::{
        CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    };
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;

    let (tx, rx) = oneshot::channel();
    window
        .with_webview(move |platform| {
            let sender = Rc::new(RefCell::new(Some(tx)));
            let capture = || -> windows::core::Result<()> {
                // SAFETY: with_webview runs on the controller's owning thread.
                let webview = unsafe { platform.controller().CoreWebView2()? };
                let stream = unsafe { CreateStreamOnHGlobal(Default::default(), true)? };
                let output = stream.clone();
                let sender = Rc::clone(&sender);
                let handler = CapturePreviewCompletedHandler::create(Box::new(move |status| {
                    let result = status
                        .map_err(|err| format!("WebView2 capture failed: {err}"))
                        .and_then(|()| read_capture_stream(&output));
                    if let Some(tx) = sender.take() {
                        let _ = tx.send(result);
                    }
                    Ok(())
                }));
                // SAFETY: The callback retains the stream until the capture completes.
                unsafe {
                    webview.CapturePreview(
                        COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                        &stream,
                        &handler,
                    )
                }
            };
            if let Err(err) = capture()
                && let Some(tx) = sender.take()
            {
                let _ = tx.send(Err(format!("Could not start WebView2 capture: {err}")));
            }
        })
        .map_err(|err| format!("Could not access native webview: {err}"))?;

    tokio::time::timeout(std::time::Duration::from_secs(10), rx)
        .await
        .map_err(|_| "Timed out waiting for WebView2 capture".to_owned())?
        .map_err(|_| "WebView2 capture channel closed".to_owned())?
}

#[cfg(windows)]
fn read_capture_stream(stream: &windows::Win32::System::Com::IStream) -> Result<Vec<u8>, String> {
    use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};

    let mut stat = STATSTG::default();
    unsafe { stream.Stat(&mut stat, STATFLAG_NONAME) }
        .map_err(|err| format!("Could not get WebView2 capture size: {err}"))?;
    let size = u32::try_from(stat.cbSize).map_err(|_| "WebView2 capture is too large")?;
    unsafe { stream.Seek(0, STREAM_SEEK_SET, None) }
        .map_err(|err| format!("Could not rewind WebView2 capture: {err}"))?;
    let mut png = vec![0; size as usize];
    let mut bytes_read = 0;
    // SAFETY: png provides size writable bytes and bytes_read is a valid out parameter.
    unsafe { stream.Read(png.as_mut_ptr().cast(), size, Some(&mut bytes_read)) }
        .ok()
        .map_err(|err| format!("Could not read WebView2 capture: {err}"))?;
    if bytes_read == 0 || bytes_read != size {
        return Err("WebView2 returned an incomplete capture".into());
    }
    Ok(png)
}

#[cfg(not(any(target_os = "macos", windows)))]
pub async fn capture_window_png(_window: WebviewWindow) -> Result<Vec<u8>, String> {
    Err("Native window capture is currently implemented on macOS and Windows only".into())
}
