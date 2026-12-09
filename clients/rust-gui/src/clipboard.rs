use image::codecs::png::PngEncoder;
use image::{ColorType, ImageEncoder};
use raw_window_handle::RawDisplayHandle;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const CLIPBOARD_TIMEOUT: Duration = Duration::from_millis(1500);
const MAX_CLIPBOARD_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClipboardContent {
    Image {
        filename: String,
        mime: String,
        bytes: Vec<u8>,
    },
    Files(Vec<PathBuf>),
    Text(String),
    Empty,
}

const IMAGE_MIME_PRIORITY: &[(&str, &str)] = &[
    ("image/png", "clipboard.png"),
    ("image/jpeg", "clipboard.jpg"),
    ("image/webp", "clipboard.webp"),
    ("image/gif", "clipboard.gif"),
    ("image/bmp", "clipboard.bmp"),
];

const URI_MIME_PRIORITY: &[&str] = &["text/uri-list", "x-special/gnome-copied-files"];

const TEXT_MIME_PRIORITY: &[&str] = &["text/plain;charset=utf-8", "UTF8_STRING", "text/plain"];

fn normalize_mime_base(mime: &str) -> String {
    mime.split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

pub fn is_uri_list_mime(mime: &str) -> bool {
    let base = normalize_mime_base(mime);
    URI_MIME_PRIORITY.iter().any(|u| *u == base)
}

pub fn image_filename_for_mime(mime: &str) -> Option<(&'static str, &'static str)> {
    let base = normalize_mime_base(mime);
    IMAGE_MIME_PRIORITY
        .iter()
        .find(|(m, _)| *m == base)
        .map(|(m, name)| (*name, *m))
}

pub fn select_best_mime(mimes: &[String]) -> Option<String> {
    for &(target, _) in IMAGE_MIME_PRIORITY {
        if let Some(found) = mimes.iter().find(|m| normalize_mime_base(m) == target) {
            return Some(found.clone());
        }
    }
    for &target in URI_MIME_PRIORITY {
        if let Some(found) = mimes.iter().find(|m| normalize_mime_base(m) == target) {
            return Some(found.clone());
        }
    }
    select_text_mime(mimes)
}

pub fn select_text_mime(mimes: &[String]) -> Option<String> {
    for &target in TEXT_MIME_PRIORITY {
        if let Some(found) = mimes.iter().find(|m| {
            let trimmed = m.trim();
            if target.contains(';') {
                let target_no_ws: String = target.chars().filter(|c| !c.is_whitespace()).collect();
                let mime_no_ws: String = trimmed
                    .to_ascii_lowercase()
                    .chars()
                    .filter(|c| !c.is_whitespace())
                    .collect();
                mime_no_ws == target_no_ws
            } else if target == "UTF8_STRING" {
                trimmed == "UTF8_STRING"
            } else {
                normalize_mime_base(trimmed) == target
            }
        }) {
            return Some(found.clone());
        }
    }
    None
}

pub fn parse_uri_list(bytes: &[u8]) -> Vec<PathBuf> {
    let text = String::from_utf8_lossy(bytes);
    let mut out = Vec::new();
    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r').trim();
        if line.is_empty() || line.starts_with('#') || line == "copy" || line == "cut" {
            continue;
        }
        if let Ok(parsed) = url::Url::parse(line) {
            if parsed.scheme() == "file" {
                if let Ok(path) = parsed.to_file_path() {
                    out.push(path);
                }
            }
        }
    }
    out
}

pub fn content_from_mime_and_bytes(mime: &str, bytes: Vec<u8>) -> ClipboardContent {
    if let Some((filename, canonical_mime)) = image_filename_for_mime(mime) {
        if !bytes.is_empty() {
            return ClipboardContent::Image {
                filename: filename.to_string(),
                mime: canonical_mime.to_string(),
                bytes,
            };
        }
        return ClipboardContent::Empty;
    }

    if is_uri_list_mime(mime) {
        let files: Vec<PathBuf> = parse_uri_list(&bytes)
            .into_iter()
            .filter(|p| p.is_file())
            .collect();
        if !files.is_empty() {
            return ClipboardContent::Files(files);
        }
        return ClipboardContent::Empty;
    }

    let text = String::from_utf8_lossy(&bytes)
        .replace("\r\n", "\n")
        .replace('\r', "\n");
    if text.is_empty() {
        ClipboardContent::Empty
    } else {
        ClipboardContent::Text(text)
    }
}

pub struct ClipboardManager {
    #[cfg(target_os = "linux")]
    wayland: Option<wayland::WaylandClipboard>,
    arboard: Option<arboard::Clipboard>,
}

impl ClipboardManager {
    pub fn new(raw_display_handle: Option<RawDisplayHandle>) -> Self {
        #[cfg(target_os = "linux")]
        let wayland = match raw_display_handle {
            Some(RawDisplayHandle::Wayland(handle)) => unsafe {
                Some(wayland::WaylandClipboard::new(handle.display.as_ptr().cast()))
            },
            _ => None,
        };
        #[cfg(not(target_os = "linux"))]
        let _ = raw_display_handle;

        Self {
            #[cfg(target_os = "linux")]
            wayland,
            arboard: None,
        }
    }

    pub fn shutdown(&mut self) {
        #[cfg(target_os = "linux")]
        if let Some(wl) = self.wayland.take() {
            drop(wl);
        }
    }

    pub fn read(&mut self) -> Result<ClipboardContent, String> {
        #[cfg(target_os = "linux")]
        let mut last_err: Option<String> = None;
        #[cfg(not(target_os = "linux"))]
        let last_err: Option<String> = None;

        #[cfg(target_os = "linux")]
        if let Some(wl) = &mut self.wayland {
            match wl.load(false) {
                Ok(ClipboardContent::Empty) => {}
                Ok(content) => return Ok(content),
                Err(err) => last_err = Some(err),
            }
        }

        if let Some(content) = read_via_cli(false) {
            return Ok(content);
        }

        match self.read_via_arboard(false) {
            Ok(ClipboardContent::Empty) => {
                if let Some(err) = last_err {
                    Err(err)
                } else {
                    Ok(ClipboardContent::Empty)
                }
            }
            Ok(content) => Ok(content),
            Err(err) => Err(last_err.unwrap_or(err)),
        }
    }

    pub fn read_image_or_files(&mut self) -> Option<ClipboardContent> {
        #[cfg(target_os = "linux")]
        if let Some(wl) = &mut self.wayland {
            match wl.load(true) {
                Ok(c @ (ClipboardContent::Image { .. } | ClipboardContent::Files(_))) => {
                    return Some(c);
                }
                Ok(_) => return None,
                Err(_) => {}
            }
        }

        if let Some(c @ (ClipboardContent::Image { .. } | ClipboardContent::Files(_))) =
            read_via_cli(true)
        {
            return Some(c);
        }

        if let Ok(c @ ClipboardContent::Image { .. }) = self.read_via_arboard(true) {
            return Some(c);
        }

        None
    }

    fn read_via_arboard(&mut self, image_only: bool) -> Result<ClipboardContent, String> {
        if self.arboard.is_none() {
            match arboard::Clipboard::new() {
                Ok(cb) => self.arboard = Some(cb),
                Err(e) => return Err(format!("{e}")),
            }
        }
        let cb = self
            .arboard
            .as_mut()
            .ok_or_else(|| "Clipboard unavailable".to_string())?;

        if let Ok(img) = cb.get_image() {
            if img.width > 0 && img.height > 0 && !img.bytes.is_empty() {
                let mut png_bytes = Vec::new();
                let encoder = PngEncoder::new(&mut png_bytes);
                if encoder
                    .write_image(
                        img.bytes.as_ref(),
                        img.width as u32,
                        img.height as u32,
                        ColorType::Rgba8.into(),
                    )
                    .is_ok()
                {
                    return Ok(ClipboardContent::Image {
                        filename: "clipboard.png".to_string(),
                        mime: "image/png".to_string(),
                        bytes: png_bytes,
                    });
                }
            }
        }

        if image_only {
            return Ok(ClipboardContent::Empty);
        }

        match cb.get_text() {
            Ok(text) if !text.is_empty() => Ok(ClipboardContent::Text(
                text.replace("\r\n", "\n").replace('\r', "\n"),
            )),
            Ok(_) => Ok(ClipboardContent::Empty),
            Err(arboard::Error::ContentNotAvailable) => Ok(ClipboardContent::Empty),
            Err(e) => Err(format!("{e}")),
        }
    }
}

fn run_cmd_with_timeout(program: &str, args: &[&str], timeout: Duration) -> Option<Vec<u8>> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let mut stdout = child.stdout.take()?;
    let reader_handle = std::thread::spawn(move || -> Option<Vec<u8>> {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => return Some(buf),
                Ok(n) => {
                    if buf.len() + n > MAX_CLIPBOARD_BYTES {
                        return None;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                Err(_) => return None,
            }
        }
    });

    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    let _ = reader_handle.join();
                    return None;
                }
                return reader_handle.join().ok().flatten();
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader_handle.join();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = reader_handle.join();
                return None;
            }
        }
    }
}

enum CliToolResult {
    Found(ClipboardContent),
    Empty,
    Unavailable,
}

fn read_cli_tool(
    program: &str,
    list_args: &[&str],
    type_args_prefix: &[&str],
    type_args_suffix: &[&str],
    image_or_files_only: bool,
) -> CliToolResult {
    let Some(types_bytes) = run_cmd_with_timeout(program, list_args, CLIPBOARD_TIMEOUT) else {
        return CliToolResult::Unavailable;
    };
    let mimes: Vec<String> = String::from_utf8_lossy(&types_bytes)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    let Some(mime) = select_best_mime(&mimes) else {
        return CliToolResult::Empty;
    };
    let is_img_or_uri = image_filename_for_mime(&mime).is_some() || is_uri_list_mime(&mime);
    if image_or_files_only && !is_img_or_uri {
        return CliToolResult::Empty;
    }

    let fetch_mime = |target_mime: &str| -> Option<Vec<u8>> {
        let mut args: Vec<&str> = Vec::with_capacity(
            type_args_prefix.len() + 1 + type_args_suffix.len(),
        );
        args.extend_from_slice(type_args_prefix);
        args.push(target_mime);
        args.extend_from_slice(type_args_suffix);
        run_cmd_with_timeout(program, &args, CLIPBOARD_TIMEOUT)
    };

    if let Some(bytes) = fetch_mime(&mime) {
        let content = content_from_mime_and_bytes(&mime, bytes);
        if is_uri_list_mime(&mime) && content == ClipboardContent::Empty && !image_or_files_only {
            if let Some(text_mime) = select_text_mime(&mimes) {
                if let Some(tb) = fetch_mime(&text_mime) {
                    let fallback = content_from_mime_and_bytes(&text_mime, tb);
                    if fallback != ClipboardContent::Empty {
                        return CliToolResult::Found(fallback);
                    }
                }
            }
        }
        if content != ClipboardContent::Empty {
            return CliToolResult::Found(content);
        }
    }
    CliToolResult::Empty
}

fn read_via_cli(image_or_files_only: bool) -> Option<ClipboardContent> {
    if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        match read_cli_tool(
            "wl-paste",
            &["--list-types"],
            &["--no-newline", "--type"],
            &[],
            image_or_files_only,
        ) {
            CliToolResult::Found(c) => return Some(c),
            CliToolResult::Empty => return None,
            CliToolResult::Unavailable => {}
        }
    }

    if std::env::var_os("DISPLAY").is_some() {
        if let CliToolResult::Found(c) = read_cli_tool(
            "xclip",
            &["-selection", "clipboard", "-t", "TARGETS", "-o"],
            &["-selection", "clipboard", "-t"],
            &["-o"],
            image_or_files_only,
        ) {
            return Some(c);
        }
    }

    None
}

#[cfg(target_os = "linux")]
mod wayland {
    use super::{
        content_from_mime_and_bytes, image_filename_for_mime, is_uri_list_mime, select_best_mime,
        select_text_mime, ClipboardContent, CLIPBOARD_TIMEOUT, MAX_CLIPBOARD_BYTES,
    };
    use smithay_client_toolkit as sctk;
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::io::Read;
    use std::os::unix::io::{AsRawFd, RawFd};
    use std::sync::mpsc::{self, Receiver, Sender};
    use std::time::Instant;

    use sctk::data_device_manager::data_device::{DataDevice, DataDeviceHandler};
    use sctk::data_device_manager::data_offer::{DataOfferError, DataOfferHandler, DragOffer};
    use sctk::data_device_manager::data_source::DataSourceHandler;
    use sctk::data_device_manager::{DataDeviceManagerState, WritePipe};
    use sctk::reexports::calloop::channel::{self, Channel};
    use sctk::reexports::calloop::{EventLoop, LoopHandle, PostAction};
    use sctk::reexports::calloop_wayland_source::WaylandSource;
    use sctk::reexports::client::backend::{Backend, ObjectId};
    use sctk::reexports::client::globals::{registry_queue_init, GlobalList};
    use sctk::reexports::client::protocol::wl_data_device::WlDataDevice;
    use sctk::reexports::client::protocol::wl_data_device_manager::DndAction;
    use sctk::reexports::client::protocol::wl_data_source::WlDataSource;
    use sctk::reexports::client::protocol::wl_keyboard::WlKeyboard;
    use sctk::reexports::client::protocol::wl_pointer::WlPointer;
    use sctk::reexports::client::protocol::wl_seat::WlSeat;
    use sctk::reexports::client::protocol::wl_surface::WlSurface;
    use sctk::reexports::client::{Connection, Dispatch, Proxy, QueueHandle};
    use sctk::registry::{ProvidesRegistryState, RegistryState};
    use sctk::seat::pointer::{PointerData, PointerEvent, PointerEventKind, PointerHandler};
    use sctk::seat::{Capability, SeatHandler, SeatState};
    use sctk::{
        delegate_data_device, delegate_pointer, delegate_registry, delegate_seat,
        registry_handlers,
    };

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum LoadFilter {
        Best,
        ImageOrFilesOnly,
        TextOnly,
    }

    enum WlCommand {
        Load { req_id: u64, filter: LoadFilter },
        Exit,
    }

    type WlReply = (u64, Result<Option<(String, Vec<u8>)>, String>);

    pub struct WaylandClipboard {
        request_sender: sctk::reexports::calloop::channel::Sender<WlCommand>,
        reply_receiver: Receiver<WlReply>,
        worker_thread: Option<std::thread::JoinHandle<()>>,
        next_req_id: u64,
    }

    impl WaylandClipboard {
        pub unsafe fn new(display: *mut c_void) -> Self {
            let backend = unsafe { Backend::from_foreign_display(display.cast()) };
            let connection = Connection::from_backend(backend);

            let (request_sender, rx_chan) = channel::channel();
            let (reply_tx, reply_receiver) = mpsc::channel();

            let worker_thread = std::thread::Builder::new()
                .name("zterm-wayland-clipboard".to_string())
                .spawn(move || {
                    worker_impl(connection, rx_chan, reply_tx);
                })
                .ok();

            Self {
                request_sender,
                reply_receiver,
                worker_thread,
                next_req_id: 1,
            }
        }

        pub fn load(&mut self, image_or_files_only: bool) -> Result<ClipboardContent, String> {
            let filter = if image_or_files_only {
                LoadFilter::ImageOrFilesOnly
            } else {
                LoadFilter::Best
            };

            match self.load_with_filter(filter)? {
                None => Ok(ClipboardContent::Empty),
                Some((mime, bytes)) => {
                    let content = content_from_mime_and_bytes(&mime, bytes);
                    if is_uri_list_mime(&mime)
                        && content == ClipboardContent::Empty
                        && !image_or_files_only
                    {
                        if let Some((text_mime, text_bytes)) =
                            self.load_with_filter(LoadFilter::TextOnly)?
                        {
                            return Ok(content_from_mime_and_bytes(&text_mime, text_bytes));
                        }
                    }
                    Ok(content)
                }
            }
        }

        fn load_with_filter(
            &mut self,
            filter: LoadFilter,
        ) -> Result<Option<(String, Vec<u8>)>, String> {
            let req_id = self.next_req_id;
            self.next_req_id += 1;

            self.request_sender
                .send(WlCommand::Load { req_id, filter })
                .map_err(|_| "Wayland clipboard worker is not running".to_string())?;

            let deadline = Instant::now() + CLIPBOARD_TIMEOUT;
            loop {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    return Err("Wayland clipboard read timed out".to_string());
                };
                match self.reply_receiver.recv_timeout(remaining) {
                    Ok((reply_id, res)) if reply_id == req_id => return res,
                    Ok(_) => continue,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        return Err("Wayland clipboard read timed out".to_string());
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        return Err("Wayland clipboard worker disconnected".to_string());
                    }
                }
            }
        }
    }

    impl Drop for WaylandClipboard {
        fn drop(&mut self) {
            let _ = self.request_sender.send(WlCommand::Exit);
            if let Some(handle) = self.worker_thread.take() {
                let _ = handle.join();
            }
        }
    }

    fn worker_impl(
        connection: Connection,
        rx_chan: Channel<WlCommand>,
        reply_tx: Sender<WlReply>,
    ) {
        let (globals, event_queue) = match registry_queue_init(&connection) {
            Ok(data) => data,
            Err(_) => return,
        };

        let Ok(mut event_loop) = EventLoop::<State>::try_new() else {
            return;
        };
        let loop_handle = event_loop.handle();

        let Some(mut state) =
            State::new(&globals, &event_queue.handle(), loop_handle.clone(), reply_tx)
        else {
            return;
        };

        if loop_handle
            .insert_source(rx_chan, |event, _, state| {
                if let channel::Event::Msg(cmd) = event {
                    match cmd {
                        WlCommand::Load { req_id, filter } => {
                            if let Err(err) = state.load_selection(req_id, filter) {
                                let _ = state.reply_tx.send((req_id, Err(err)));
                            }
                        }
                        WlCommand::Exit => {
                            state.exit = true;
                        }
                    }
                }
            })
            .is_err()
        {
            return;
        }

        if WaylandSource::new(connection, event_queue)
            .insert(loop_handle)
            .is_err()
        {
            return;
        }

        loop {
            if event_loop.dispatch(None, &mut state).is_err() || state.exit {
                break;
            }
        }
    }

    #[derive(Default)]
    struct ClipboardSeatState {
        keyboard: Option<WlKeyboard>,
        pointer: Option<WlPointer>,
        data_device: Option<DataDevice>,
    }

    impl Drop for ClipboardSeatState {
        fn drop(&mut self) {
            if let Some(keyboard) = self.keyboard.take() {
                if keyboard.version() >= 3 {
                    keyboard.release();
                }
            }
            if let Some(pointer) = self.pointer.take() {
                if pointer.version() >= 3 {
                    pointer.release();
                }
            }
        }
    }

    struct State {
        data_device_manager_state: Option<DataDeviceManagerState>,
        reply_tx: Sender<WlReply>,
        exit: bool,
        registry_state: RegistryState,
        seat_state: SeatState,
        seats: HashMap<ObjectId, ClipboardSeatState>,
        latest_seat: Option<ObjectId>,
        loop_handle: LoopHandle<'static, Self>,
    }

    impl State {
        fn new(
            globals: &GlobalList,
            queue_handle: &QueueHandle<Self>,
            loop_handle: LoopHandle<'static, Self>,
            reply_tx: Sender<WlReply>,
        ) -> Option<Self> {
            let mut seats = HashMap::new();
            let data_device_manager_state =
                DataDeviceManagerState::bind(globals, queue_handle).ok();
            data_device_manager_state.as_ref()?;

            let seat_state = SeatState::new(globals, queue_handle);
            for seat in seat_state.seats() {
                seats.insert(seat.id(), ClipboardSeatState::default());
            }

            Some(Self {
                data_device_manager_state,
                reply_tx,
                exit: false,
                registry_state: RegistryState::new(globals),
                seat_state,
                seats,
                latest_seat: None,
                loop_handle,
            })
        }

        fn find_selection_offer(
            &self,
        ) -> Option<sctk::data_device_manager::data_offer::SelectionOffer> {
            if let Some(latest) = &self.latest_seat {
                if let Some(seat) = self.seats.get(latest) {
                    if let Some(offer) = seat
                        .data_device
                        .as_ref()
                        .and_then(|dd| dd.data().selection_offer())
                    {
                        return Some(offer);
                    }
                }
            }
            for seat in self.seats.values() {
                if let Some(offer) = seat
                    .data_device
                    .as_ref()
                    .and_then(|dd| dd.data().selection_offer())
                {
                    return Some(offer);
                }
            }
            None
        }

        fn load_selection(&mut self, req_id: u64, filter: LoadFilter) -> Result<(), String> {
            let Some(offer) = self.find_selection_offer() else {
                let _ = self.reply_tx.send((req_id, Ok(None)));
                return Ok(());
            };

            let picked_mime = offer.with_mime_types(|mimes| match filter {
                LoadFilter::Best => select_best_mime(mimes),
                LoadFilter::ImageOrFilesOnly => select_best_mime(mimes).filter(|m| {
                    image_filename_for_mime(m).is_some() || is_uri_list_mime(m)
                }),
                LoadFilter::TextOnly => select_text_mime(mimes),
            });

            let Some(mime_type) = picked_mime else {
                let _ = self.reply_tx.send((req_id, Ok(None)));
                return Ok(());
            };

            let read_pipe = offer.receive(mime_type.clone()).map_err(|err| match err {
                DataOfferError::InvalidReceive => "Clipboard offer not ready".to_string(),
                DataOfferError::Io(e) => format!("Clipboard pipe error: {e}"),
            })?;

            set_non_blocking(read_pipe.as_raw_fd())
                .map_err(|e| format!("Failed to set clipboard pipe non-blocking: {e}"))?;

            let mut reader_buffer = [0u8; 8192];
            let mut content = Vec::new();
            let _ = self.loop_handle.insert_source(read_pipe, move |_, file, state| {
                let file = unsafe { file.get_mut() };
                loop {
                    match file.read(&mut reader_buffer) {
                        Ok(0) => {
                            let bytes = std::mem::take(&mut content);
                            let _ = state
                                .reply_tx
                                .send((req_id, Ok(Some((mime_type.clone(), bytes)))));
                            break PostAction::Remove;
                        }
                        Ok(n) => {
                            if content.len() + n > MAX_CLIPBOARD_BYTES {
                                let _ = state.reply_tx.send((
                                    req_id,
                                    Err("Clipboard payload exceeds 64 MiB limit".to_string()),
                                ));
                                break PostAction::Remove;
                            }
                            content.extend_from_slice(&reader_buffer[..n]);
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            break PostAction::Continue;
                        }
                        Err(err) => {
                            let _ = state
                                .reply_tx
                                .send((req_id, Err(format!("Clipboard read error: {err}"))));
                            break PostAction::Remove;
                        }
                    }
                }
            });

            Ok(())
        }
    }

    impl SeatHandler for State {
        fn seat_state(&mut self) -> &mut SeatState {
            &mut self.seat_state
        }

        fn new_seat(&mut self, _: &Connection, _: &QueueHandle<Self>, seat: WlSeat) {
            self.seats.insert(seat.id(), ClipboardSeatState::default());
        }

        fn new_capability(
            &mut self,
            _: &Connection,
            qh: &QueueHandle<Self>,
            seat: WlSeat,
            capability: Capability,
        ) {
            let seat_state = self.seats.entry(seat.id()).or_default();
            match capability {
                Capability::Keyboard => {
                    seat_state.keyboard = Some(seat.get_keyboard(qh, seat.id()));
                    if seat_state.data_device.is_none() {
                        if let Some(mgr) = self.data_device_manager_state.as_ref() {
                            seat_state.data_device = Some(mgr.get_data_device(qh, &seat));
                        }
                    }
                }
                Capability::Pointer => {
                    seat_state.pointer = self.seat_state.get_pointer(qh, &seat).ok();
                }
                _ => {}
            }
        }

        fn remove_capability(
            &mut self,
            _: &Connection,
            _: &QueueHandle<Self>,
            seat: WlSeat,
            capability: Capability,
        ) {
            let Some(seat_state) = self.seats.get_mut(&seat.id()) else {
                return;
            };
            match capability {
                Capability::Keyboard => {
                    seat_state.data_device = None;
                    if let Some(keyboard) = seat_state.keyboard.take() {
                        if keyboard.version() >= 3 {
                            keyboard.release();
                        }
                    }
                }
                Capability::Pointer => {
                    if let Some(pointer) = seat_state.pointer.take() {
                        if pointer.version() >= 3 {
                            pointer.release();
                        }
                    }
                }
                _ => {}
            }
        }

        fn remove_seat(&mut self, _: &Connection, _: &QueueHandle<Self>, seat: WlSeat) {
            self.seats.remove(&seat.id());
        }
    }

    impl PointerHandler for State {
        fn pointer_frame(
            &mut self,
            _: &Connection,
            _: &QueueHandle<Self>,
            pointer: &WlPointer,
            events: &[PointerEvent],
        ) {
            let seat_id = pointer.data::<PointerData>().unwrap().seat().id();
            for event in events {
                if matches!(
                    event.kind,
                    PointerEventKind::Press { .. } | PointerEventKind::Release { .. }
                ) {
                    self.latest_seat = Some(seat_id);
                    break;
                }
            }
        }
    }

    impl DataDeviceHandler for State {
        fn enter(
            &mut self,
            _: &Connection,
            _: &QueueHandle<Self>,
            _: &WlDataDevice,
            _: f64,
            _: f64,
            _: &WlSurface,
        ) {
        }

        fn leave(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataDevice) {}

        fn motion(
            &mut self,
            _: &Connection,
            _: &QueueHandle<Self>,
            _: &WlDataDevice,
            _: f64,
            _: f64,
        ) {
        }

        fn drop_performed(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataDevice) {}

        fn selection(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataDevice) {}
    }

    impl DataSourceHandler for State {
        fn send_request(
            &mut self,
            _: &Connection,
            _: &QueueHandle<Self>,
            _: &WlDataSource,
            _: String,
            _: WritePipe,
        ) {
        }

        fn cancelled(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataSource) {}

        fn accept_mime(
            &mut self,
            _: &Connection,
            _: &QueueHandle<Self>,
            _: &WlDataSource,
            _: Option<String>,
        ) {
        }

        fn dnd_dropped(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataSource) {}

        fn action(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataSource, _: DndAction) {}

        fn dnd_finished(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlDataSource) {}
    }

    impl DataOfferHandler for State {
        fn source_actions(
            &mut self,
            _: &Connection,
            _: &QueueHandle<Self>,
            _: &mut DragOffer,
            _: DndAction,
        ) {
        }

        fn selected_action(
            &mut self,
            _: &Connection,
            _: &QueueHandle<Self>,
            _: &mut DragOffer,
            _: DndAction,
        ) {
        }
    }

    impl ProvidesRegistryState for State {
        registry_handlers![SeatState];

        fn registry(&mut self) -> &mut RegistryState {
            &mut self.registry_state
        }
    }

    impl Dispatch<WlKeyboard, ObjectId, State> for State {
        fn event(
            state: &mut State,
            _: &WlKeyboard,
            event: <WlKeyboard as Proxy>::Event,
            seat_id: &ObjectId,
            _: &Connection,
            _: &QueueHandle<State>,
        ) {
            use sctk::reexports::client::protocol::wl_keyboard::Event as WlKeyboardEvent;
            if matches!(
                event,
                WlKeyboardEvent::Key { .. }
                    | WlKeyboardEvent::Modifiers { .. }
                    | WlKeyboardEvent::Enter { .. }
            ) {
                state.latest_seat = Some(seat_id.clone());
            }
        }
    }

    delegate_seat!(State);
    delegate_pointer!(State);
    delegate_data_device!(State);
    delegate_registry!(State);

    fn set_non_blocking(raw_fd: RawFd) -> std::io::Result<()> {
        let flags = unsafe { libc::fcntl(raw_fd, libc::F_GETFL) };
        if flags < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let result = unsafe { libc::fcntl(raw_fd, libc::F_SETFL, flags | libc::O_NONBLOCK) };
        if result < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_best_mime_prefers_images_over_uri_and_text() {
        let mimes = vec![
            "text/plain".to_string(),
            "text/html".to_string(),
            "text/uri-list".to_string(),
            "image/jpeg".to_string(),
            "image/png".to_string(),
        ];
        assert_eq!(select_best_mime(&mimes).as_deref(), Some("image/png"));
    }

    #[test]
    fn select_best_mime_handles_case_and_params() {
        let mimes = vec![
            "TEXT/PLAIN;charset=utf-8".to_string(),
            "IMAGE/JPEG;quality=90".to_string(),
        ];
        assert_eq!(
            select_best_mime(&mimes).as_deref(),
            Some("IMAGE/JPEG;quality=90")
        );
    }

    #[test]
    fn select_best_mime_prefers_uri_list_over_plain_text() {
        let mimes = vec![
            "text/plain;charset=utf-8".to_string(),
            "x-special/gnome-copied-files".to_string(),
            "UTF8_STRING".to_string(),
        ];
        assert_eq!(
            select_best_mime(&mimes).as_deref(),
            Some("x-special/gnome-copied-files")
        );
    }

    #[test]
    fn select_text_mime_prioritizes_utf8() {
        let mimes = vec![
            "text/plain".to_string(),
            "UTF8_STRING".to_string(),
            "text/plain;charset=utf-8".to_string(),
        ];
        assert_eq!(
            select_text_mime(&mimes).as_deref(),
            Some("text/plain;charset=utf-8")
        );
    }

    #[test]
    fn image_filename_for_mime_maps_known_types() {
        assert_eq!(
            image_filename_for_mime("image/png"),
            Some(("clipboard.png", "image/png"))
        );
        assert_eq!(
            image_filename_for_mime("image/jpeg;foo=bar"),
            Some(("clipboard.jpg", "image/jpeg"))
        );
        assert_eq!(
            image_filename_for_mime("image/webp"),
            Some(("clipboard.webp", "image/webp"))
        );
        assert_eq!(
            image_filename_for_mime("image/gif"),
            Some(("clipboard.gif", "image/gif"))
        );
        assert_eq!(
            image_filename_for_mime("image/bmp"),
            Some(("clipboard.bmp", "image/bmp"))
        );
        assert_eq!(image_filename_for_mime("text/plain"), None);
    }

    #[test]
    fn parse_uri_list_handles_gnome_copied_files_and_percent_encoding() {
        let payload = b"copy\n# comment\r\nfile:///tmp/hello%20world.png\r\nhttps://example.com\nfile:///var/tmp/a.txt\n";
        let paths = parse_uri_list(payload);
        assert_eq!(
            paths,
            vec![
                PathBuf::from("/tmp/hello world.png"),
                PathBuf::from("/var/tmp/a.txt"),
            ]
        );
    }

    #[test]
    fn content_from_mime_and_bytes_builds_image_and_normalizes_text() {
        let img = content_from_mime_and_bytes("image/png", vec![1, 2, 3, 4]);
        assert_eq!(
            img,
            ClipboardContent::Image {
                filename: "clipboard.png".to_string(),
                mime: "image/png".to_string(),
                bytes: vec![1, 2, 3, 4],
            }
        );

        let txt = content_from_mime_and_bytes("text/plain;charset=utf-8", b"a\r\nb\rc".to_vec());
        assert_eq!(txt, ClipboardContent::Text("a\nb\nc".to_string()));
    }
}
