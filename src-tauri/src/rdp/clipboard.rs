use std::sync::{Arc, Mutex};

use ironrdp::client::rdp::RdpInputSender;
use ironrdp::cliprdr::backend::{ClipboardMessage, CliprdrBackend, CliprdrBackendFactory};
use ironrdp::cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags, FileContentsRequest,
    FileContentsResponse, FormatDataRequest, FormatDataResponse, LockDataId,
};
use ironrdp::core::IntoOwned as _;
use tokio::sync::mpsc;

const MAX_TEXT_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug)]
pub enum ClipboardEvent {
    ReadLocal,
    RemoteText(String),
    Warning(&'static str),
}

#[derive(Clone, Debug)]
pub struct ClipboardHandle {
    input: RdpInputSender,
    events: mpsc::Sender<ClipboardEvent>,
    local_text: Arc<Mutex<Option<String>>>,
}

impl ClipboardHandle {
    pub fn new(input: RdpInputSender, events: mpsc::Sender<ClipboardEvent>) -> Self {
        Self {
            input,
            events,
            local_text: Arc::new(Mutex::new(None)),
        }
    }

    pub fn factory(&self) -> Box<dyn CliprdrBackendFactory + Send> {
        Box::new(DesktopClipboardFactory(self.clone()))
    }

    pub fn update_local(&self, text: String) {
        if text.len() > MAX_TEXT_BYTES {
            let _ = self
                .events
                .try_send(ClipboardEvent::Warning("本地剪贴板文本超过 4 MiB"));
            return;
        }
        if let Ok(mut value) = self.local_text.lock() {
            *value = Some(text);
        }
        let _ = self
            .input
            .send_clipboard(ClipboardMessage::SendInitiateCopy(vec![
                ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT),
            ]));
    }
}

#[derive(Debug)]
struct DesktopClipboardFactory(ClipboardHandle);

impl CliprdrBackendFactory for DesktopClipboardFactory {
    fn build_cliprdr_backend(&self) -> Box<dyn CliprdrBackend> {
        Box::new(DesktopClipboard(self.0.clone()))
    }
}

#[derive(Debug)]
struct DesktopClipboard(ClipboardHandle);
ironrdp::core::impl_as_any!(DesktopClipboard);

impl DesktopClipboard {
    fn emit(&self, event: ClipboardEvent) {
        let _ = self.0.events.try_send(event);
    }
}

impl CliprdrBackend for DesktopClipboard {
    fn max_message_size(&self) -> Option<usize> {
        Some(MAX_TEXT_BYTES)
    }

    fn temporary_directory(&self) -> &str {
        ""
    }

    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        ClipboardGeneralCapabilityFlags::empty()
    }

    fn on_ready(&mut self) {}

    fn on_request_format_list(&mut self) {
        self.emit(ClipboardEvent::ReadLocal);
    }

    fn on_process_negotiated_capabilities(
        &mut self,
        _capabilities: ClipboardGeneralCapabilityFlags,
    ) {
    }

    fn on_remote_copy(&mut self, formats: &[ClipboardFormat]) {
        if formats
            .iter()
            .any(|format| format.id() == ClipboardFormatId::CF_UNICODETEXT)
        {
            let _ = self
                .0
                .input
                .send_clipboard(ClipboardMessage::SendInitiatePaste(
                    ClipboardFormatId::CF_UNICODETEXT,
                ));
        }
    }

    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        if request.format != ClipboardFormatId::CF_UNICODETEXT {
            return;
        }
        let response = self
            .0
            .local_text
            .lock()
            .ok()
            .and_then(|value| value.clone())
            .map_or_else(
                || FormatDataResponse::new_error().into_owned(),
                |text| {
                    let mut bytes = Vec::with_capacity(text.len() * 2 + 2);
                    for unit in text.encode_utf16() {
                        bytes.extend_from_slice(&unit.to_le_bytes());
                    }
                    bytes.extend_from_slice(&[0, 0]);
                    FormatDataResponse::new_data(bytes).into_owned()
                },
            );
        let _ = self
            .0
            .input
            .send_clipboard(ClipboardMessage::SendFormatData(response));
    }

    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        if response.is_error() {
            self.emit(ClipboardEvent::Warning("远端剪贴板暂不可用"));
            return;
        }
        let units: Vec<u16> = response
            .data()
            .as_chunks::<2>()
            .0
            .iter()
            .map(|chunk| u16::from_le_bytes(*chunk))
            .take_while(|unit| *unit != 0)
            .collect();
        match String::from_utf16(&units) {
            Ok(text) => self.emit(ClipboardEvent::RemoteText(text)),
            Err(_) => self.emit(ClipboardEvent::Warning("远端剪贴板不是有效的 Unicode 文本")),
        }
    }

    fn on_file_contents_request(&mut self, _request: FileContentsRequest) {}
    fn on_file_contents_response(&mut self, _response: FileContentsResponse<'_>) {}
    fn on_lock(&mut self, _data_id: LockDataId) {}
    fn on_unlock(&mut self, _data_id: LockDataId) {}
}
