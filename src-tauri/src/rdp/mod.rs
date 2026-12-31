mod clipboard;
mod frame;
mod protocol;

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    extract::{
        Path, State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket},
    },
    http::{
        HeaderMap, StatusCode,
        header::{HOST, ORIGIN},
    },
    response::Response,
    routing::get,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{SinkExt as _, StreamExt as _};
use ironrdp::{
    client::{
        config::{ClipboardType, ConfigBuilder, Destination},
        output_channel::output_channel,
        rdp::{AutoReconnectDecision, RdpClient, RdpInputEvent, RdpInputSender, RdpOutputEvent},
    },
    connector::ConnectorErrorKind,
    input::{Database as InputDatabase, MouseButton, Operation, Scancode, WheelRotations},
    pdu::input::fast_path::FastPathInputEvent,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use smallvec::SmallVec;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::{models::Connection, store::Store};
use clipboard::{ClipboardEvent, ClipboardHandle};
use frame::FrameCoalescer;
use protocol::ClientInput;

const WRITE_TIMEOUT: Duration = Duration::from_secs(20);
const CERTIFICATE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_CONTROL_BYTES: usize = 4 * 1024 * 1024 + 16 * 1024;
const PENDING_TICKET_TTL: Duration = Duration::from_secs(60);
const INITIAL_ATTACH_TIMEOUT: Duration = Duration::from_secs(15);
const SESSION_DETACH_GRACE: Duration = Duration::from_secs(60);
const HANDOFF_CLOSE_CODE: u16 = 4000;
static NEXT_ATTACHMENT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMessage {
    Start {
        password: Option<String>,
        width: Option<u16>,
        height: Option<u16>,
        scale_factor: Option<u32>,
        clipboard: Option<bool>,
    },
    Resize {
        width: u16,
        height: u16,
        scale_factor: Option<u32>,
    },
    CertificateDecision {
        fingerprint: String,
        accept: bool,
    },
    ClipboardText {
        text: String,
    },
    Close,
    Ping,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerMessage {
    Ready {
        name: String,
        host: String,
        port: u16,
        has_password: bool,
        trusted: bool,
    },
    State {
        status: &'static str,
        message: Option<String>,
    },
    Desktop {
        width: u16,
        height: u16,
    },
    Certificate {
        fingerprint: String,
        changed: bool,
    },
    ClipboardRead,
    ClipboardText {
        text: String,
    },
    Network {
        rtt_ms: u32,
        bandwidth_kbps: u32,
    },
    Error {
        code: &'static str,
        message: String,
    },
    Pong,
}

#[allow(clippy::large_enum_variant)]
enum PendingSession {
    New {
        session_id: String,
        connection: Connection,
        password: Option<Zeroizing<String>>,
        expires_at: Instant,
    },
    Attach {
        session_id: String,
        expires_at: Instant,
    },
}

impl PendingSession {
    fn expires_at(&self) -> Instant {
        match self {
            Self::New { expires_at, .. } | Self::Attach { expires_at, .. } => *expires_at,
        }
    }
}

#[derive(Clone)]
struct SessionHandle {
    connection_id: String,
    commands: mpsc::Sender<SessionCommand>,
}

struct ClientAttachment {
    id: u64,
    outbound: mpsc::Sender<Message>,
    frame_updates: FrameCoalescer,
    close: watch::Sender<Option<u16>>,
}

enum SessionCommand {
    Attach {
        attachment: Arc<ClientAttachment>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Detach {
        attachment_id: u64,
    },
    Input(ClientInput),
    Resize {
        width: u16,
        height: u16,
        scale_factor: Option<u32>,
    },
    CertificateDecision {
        fingerprint: String,
        accept: bool,
    },
    ClipboardText {
        text: String,
    },
    Close,
    Terminate,
}

#[derive(Clone)]
pub struct RdpGateway {
    store: Store,
    address: SocketAddr,
    pending: Arc<Mutex<HashMap<String, PendingSession>>>,
    sessions: Arc<Mutex<HashMap<String, SessionHandle>>>,
    active: Arc<Mutex<HashMap<String, String>>>,
    permits: Arc<Semaphore>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSession {
    pub id: String,
    pub url: String,
    pub session_id: String,
}

impl RdpGateway {
    pub async fn start(store: Store) -> Result<Self, String> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|error| error.to_string())?;
        let address = listener.local_addr().map_err(|error| error.to_string())?;
        let gateway = Self {
            store,
            address,
            pending: Arc::new(Mutex::new(HashMap::new())),
            sessions: Arc::new(Mutex::new(HashMap::new())),
            active: Arc::new(Mutex::new(HashMap::new())),
            permits: Arc::new(Semaphore::new(8)),
        };
        let router = axum::Router::new()
            .route("/rdp/{ticket}", get(websocket))
            .with_state(gateway.clone());
        tauri::async_runtime::spawn(async move {
            if let Err(error) = axum::serve(listener, router).await {
                tracing::error!(%error, "local RDP gateway stopped");
            }
        });
        Ok(gateway)
    }

    pub fn prepare(
        &self,
        connection: Connection,
        password: Option<Zeroizing<String>>,
    ) -> Result<LocalSession, String> {
        let session_id = Uuid::new_v4().simple().to_string();
        let ticket = new_ticket();
        self.pending
            .lock()
            .map_err(|_| "本地会话表不可用".to_owned())?
            .insert(
                ticket.clone(),
                PendingSession::New {
                    session_id: session_id.clone(),
                    connection,
                    password,
                    expires_at: Instant::now() + PENDING_TICKET_TTL,
                },
            );
        Ok(LocalSession {
            url: format!("ws://{}/rdp/{ticket}", self.address),
            id: ticket,
            session_id,
        })
    }

    pub fn prepare_attach(&self, session_id: &str) -> Result<LocalSession, String> {
        if !self.has_session(session_id) {
            return Err("目标 RDP 会话已断开或不存在".to_owned());
        }
        let ticket = new_ticket();
        self.pending
            .lock()
            .map_err(|_| "本地会话表不可用".to_owned())?
            .insert(
                ticket.clone(),
                PendingSession::Attach {
                    session_id: session_id.to_owned(),
                    expires_at: Instant::now() + PENDING_TICKET_TTL,
                },
            );
        Ok(LocalSession {
            url: format!("ws://{}/rdp/{ticket}", self.address),
            id: ticket,
            session_id: session_id.to_owned(),
        })
    }

    pub fn has_session(&self, session_id: &str) -> bool {
        self.sessions
            .lock()
            .ok()
            .is_some_and(|sessions| sessions.contains_key(session_id))
    }

    fn session_commands(&self, session_id: &str) -> Option<mpsc::Sender<SessionCommand>> {
        self.sessions.lock().ok().and_then(|sessions| {
            sessions
                .get(session_id)
                .map(|handle| handle.commands.clone())
        })
    }

    pub fn stop(&self, id: &str) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(id);
        }
        let commands = self.session_commands(id).or_else(|| {
            self.active.lock().ok().and_then(|active| {
                active
                    .get(id)
                    .and_then(|session_id| self.session_commands(session_id))
            })
        });
        if let Some(commands) = commands {
            send_command_or_spawn(commands, SessionCommand::Terminate);
        }
    }

    pub fn stop_connection(&self, connection_id: &str) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.retain(|_, ticket| match ticket {
                PendingSession::New { connection, .. } => connection.id != connection_id,
                PendingSession::Attach { .. } => true,
            });
        }
        let commands: Vec<_> = self
            .sessions
            .lock()
            .map(|sessions| {
                sessions
                    .values()
                    .filter(|handle| handle.connection_id == connection_id)
                    .map(|handle| handle.commands.clone())
                    .collect()
            })
            .unwrap_or_default();
        for sender in commands {
            send_command_or_spawn(sender, SessionCommand::Terminate);
        }
    }
}

fn new_ticket() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn send_command_or_spawn(sender: mpsc::Sender<SessionCommand>, command: SessionCommand) {
    match sender.try_send(command) {
        Ok(()) => {}
        Err(mpsc::error::TrySendError::Full(command)) => {
            tauri::async_runtime::spawn(async move {
                let _ = sender.send(command).await;
            });
        }
        Err(mpsc::error::TrySendError::Closed(_)) => {}
    }
}

async fn websocket(
    State(gateway): State<RdpGateway>,
    Path(ticket): Path<String>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, (StatusCode, &'static str)> {
    validate_local_request(gateway.address, &headers)?;
    let pending = gateway
        .pending
        .lock()
        .ok()
        .and_then(|mut sessions| sessions.remove(&ticket));
    let Some(pending) = pending.filter(|session| session.expires_at() > Instant::now()) else {
        return Err((StatusCode::UNAUTHORIZED, "会话票据无效或已过期"));
    };
    match pending {
        PendingSession::New {
            session_id,
            connection,
            password,
            ..
        } => {
            let upgrade = upgrade
                .max_message_size(68 * 1024 * 1024)
                .max_frame_size(68 * 1024 * 1024);
            Ok(upgrade.on_upgrade(move |socket| async move {
                if let Err(error) = run_new_socket(
                    socket,
                    gateway.clone(),
                    ticket,
                    session_id,
                    connection,
                    password,
                )
                .await
                {
                    tracing::warn!(%error, "local RDP session failed");
                }
            }))
        }
        PendingSession::Attach { session_id, .. } => {
            if !gateway.has_session(&session_id) {
                return Err((StatusCode::GONE, "目标 RDP 会话已断开"));
            }
            Ok(upgrade
                .max_message_size(68 * 1024 * 1024)
                .max_frame_size(68 * 1024 * 1024)
                .on_upgrade(move |socket| async move {
                    if let Err(error) =
                        run_attach_socket(socket, gateway.clone(), ticket, session_id).await
                    {
                        tracing::debug!(%error, "RDP session attach ended");
                    }
                }))
        }
    }
}

fn validate_local_request(
    address: SocketAddr,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, &'static str)> {
    let host = headers
        .get(HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if host != format!("127.0.0.1:{}", address.port())
        && host != format!("localhost:{}", address.port())
    {
        return Err((StatusCode::FORBIDDEN, "本地请求 Host 无效"));
    }
    let origin = headers
        .get(ORIGIN)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !matches!(
        origin,
        "http://tauri.localhost"
            | "tauri://localhost"
            | "http://localhost:5174"
            | "http://127.0.0.1:5174"
    ) {
        return Err((StatusCode::FORBIDDEN, "本地请求 Origin 无效"));
    }
    Ok(())
}

#[derive(Clone)]
struct CertificateBroker {
    trusted: Arc<Mutex<Option<String>>>,
    pending: Arc<Mutex<HashMap<String, std::sync::mpsc::SyncSender<bool>>>>,
    rejected: Arc<AtomicBool>,
    events: mpsc::Sender<ServerMessage>,
}

impl CertificateBroker {
    fn new(trusted: Option<String>, events: mpsc::Sender<ServerMessage>) -> Self {
        Self {
            trusted: Arc::new(Mutex::new(trusted)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            rejected: Arc::new(AtomicBool::new(false)),
            events,
        }
    }

    fn callback(&self, certificate: &[u8]) -> bool {
        if certificate.is_empty() {
            return false;
        }
        let fingerprint = format!(
            "SHA256:{}",
            URL_SAFE_NO_PAD.encode(Sha256::digest(certificate))
        );
        if self
            .trusted
            .lock()
            .ok()
            .and_then(|value| value.clone())
            .as_deref()
            == Some(&fingerprint)
        {
            return true;
        }
        let changed = self
            .trusted
            .lock()
            .ok()
            .is_some_and(|value| value.is_some());
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let Ok(mut pending) = self.pending.lock() else {
            return false;
        };
        pending.insert(fingerprint.clone(), sender);
        drop(pending);
        if self
            .events
            .try_send(ServerMessage::Certificate {
                fingerprint: fingerprint.clone(),
                changed,
            })
            .is_err()
        {
            if let Ok(mut pending) = self.pending.lock() {
                pending.remove(&fingerprint);
            }
            return false;
        }
        let accepted = receiver.recv_timeout(CERTIFICATE_TIMEOUT).unwrap_or(false);
        if !accepted {
            self.rejected.store(true, Ordering::Release);
        }
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&fingerprint);
        }
        accepted
    }

    fn was_rejected(&self) -> bool {
        self.rejected.load(Ordering::Acquire)
    }

    fn resolve(&self, fingerprint: &str, accepted: bool) {
        let sender = self
            .pending
            .lock()
            .ok()
            .and_then(|mut pending| pending.remove(fingerprint));
        if let Some(sender) = sender {
            if accepted && let Ok(mut trusted) = self.trusted.lock() {
                *trusted = Some(fingerprint.to_owned());
            }
            let _ = sender.send(accepted);
        }
    }

    fn reject_all(&self) {
        if let Ok(mut pending) = self.pending.lock() {
            for (_, sender) in pending.drain() {
                let _ = sender.send(false);
            }
        }
    }
}

struct SessionBootstrap {
    connection: Connection,
    config: ironrdp::client::config::Config,
    broker: CertificateBroker,
    control_receiver: mpsc::Receiver<ServerMessage>,
    clipboard_enabled: bool,
    width: u16,
    height: u16,
    scale_factor: u32,
}

async fn send_direct_error(
    writer: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    code: &'static str,
    message: &str,
) {
    if let Ok(text) = serde_json::to_string(&ServerMessage::Error {
        code,
        message: message.to_owned(),
    }) {
        let _ = tokio::time::timeout(WRITE_TIMEOUT, writer.send(Message::Text(text.into()))).await;
    }
}

async fn run_new_socket(
    socket: WebSocket,
    gateway: RdpGateway,
    ticket: String,
    session_id: String,
    connection: Connection,
    pending_password: Option<Zeroizing<String>>,
) -> Result<(), String> {
    let (mut socket_writer, mut socket_reader) = socket.split();
    let permit = match gateway.permits.clone().try_acquire_owned() {
        Ok(permit) => permit,
        Err(_) => {
            send_direct_error(
                &mut socket_writer,
                "capacity_exceeded",
                "本地 RDP 会话已达到上限",
            )
            .await;
            return Ok(());
        }
    };
    if let Ok(ready) = serde_json::to_string(&ServerMessage::Ready {
        name: connection.name.clone(),
        host: connection.host.clone(),
        port: connection.port,
        has_password: pending_password.is_some(),
        trusted: connection.server_key_fingerprint.is_some(),
    }) && !matches!(
        tokio::time::timeout(
            WRITE_TIMEOUT,
            socket_writer.send(Message::Text(ready.into()))
        )
        .await,
        Ok(Ok(()))
    ) {
        return Ok(());
    }
    let initial = tokio::time::timeout(Duration::from_secs(15), socket_reader.next())
        .await
        .map_err(|_| "RDP 握手超时".to_owned())?;
    let Some(Ok(Message::Text(text))) = initial else {
        return Ok(());
    };
    let ClientMessage::Start {
        password,
        width,
        height,
        scale_factor,
        clipboard,
    } = serde_json::from_str::<ClientMessage>(&text).map_err(|_| "RDP 握手无效".to_owned())?
    else {
        return Ok(());
    };
    let password = match password
        .filter(|value| !value.is_empty())
        .map(Zeroizing::new)
        .or(pending_password)
    {
        Some(password) if password.len() <= 4096 => password,
        _ => {
            send_direct_error(
                &mut socket_writer,
                "authentication_required",
                "请输入本次 RDP 密码",
            )
            .await;
            return Ok(());
        }
    };
    let width = width.unwrap_or(connection.width);
    let height = height.unwrap_or(connection.height);
    let scale_factor = scale_factor.unwrap_or(connection.scale_factor);
    if let Err(error) = validate_display(width, height, scale_factor) {
        send_direct_error(&mut socket_writer, "invalid_display", &error).await;
        return Ok(());
    }
    let clipboard_enabled = clipboard.unwrap_or(connection.clipboard);
    let (controls, control_receiver) = mpsc::channel::<ServerMessage>(16);
    let broker = CertificateBroker::new(connection.server_key_fingerprint.clone(), controls);
    let config = match build_config(
        &connection,
        &password,
        width,
        height,
        scale_factor,
        clipboard_enabled,
        broker.clone(),
    ) {
        Ok(config) => config,
        Err(error) => {
            send_direct_error(&mut socket_writer, "config_invalid", &error).await;
            return Ok(());
        }
    };
    let (commands, command_receiver) = mpsc::channel::<SessionCommand>(512);
    let handle = SessionHandle {
        connection_id: connection.id.clone(),
        commands: commands.clone(),
    };
    gateway
        .sessions
        .lock()
        .map_err(|_| "本地会话表不可用".to_owned())?
        .insert(session_id.clone(), handle.clone());
    if let Ok(mut active) = gateway.active.lock() {
        active.insert(ticket.clone(), session_id.clone());
    }
    let bootstrap = SessionBootstrap {
        connection: connection.clone(),
        config,
        broker,
        control_receiver,
        clipboard_enabled,
        width,
        height,
        scale_factor,
    };
    let loop_gateway = gateway.clone();
    let loop_session_id = session_id.clone();
    tauri::async_runtime::spawn(async move {
        run_session_loop(
            loop_gateway,
            loop_session_id,
            bootstrap,
            command_receiver,
            permit,
        )
        .await;
    });

    run_attached_socket(
        gateway,
        session_id,
        handle,
        ticket,
        socket_reader,
        socket_writer,
    )
    .await
}

async fn run_attach_socket(
    socket: WebSocket,
    gateway: RdpGateway,
    ticket: String,
    session_id: String,
) -> Result<(), String> {
    let (socket_writer, socket_reader) = socket.split();
    let handle = gateway
        .sessions
        .lock()
        .ok()
        .and_then(|sessions| sessions.get(&session_id).cloned())
        .ok_or_else(|| "目标 RDP 会话不存在或已结束".to_owned())?;
    run_attached_socket(
        gateway,
        session_id,
        handle,
        ticket,
        socket_reader,
        socket_writer,
    )
    .await
}

async fn run_attached_socket(
    gateway: RdpGateway,
    _session_id: String,
    handle: SessionHandle,
    ticket: String,
    mut socket_reader: futures_util::stream::SplitStream<WebSocket>,
    mut socket_writer: futures_util::stream::SplitSink<WebSocket, Message>,
) -> Result<(), String> {
    let (outbound, outbound_receiver) = mpsc::channel::<Message>(32);
    let (frame_sender, frame_receiver) = mpsc::channel::<Message>(1);
    let mut outbound_messages = Box::pin(futures_util::stream::select(
        tokio_stream::wrappers::ReceiverStream::new(outbound_receiver),
        tokio_stream::wrappers::ReceiverStream::new(frame_receiver),
    ));
    let (close_tx, mut close_notify) = watch::channel(None::<u16>);
    let (frame_updates, mut frame_versions) = FrameCoalescer::new();

    let mut writer_close = close_tx.subscribe();
    let mut writer_task = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                changed = writer_close.changed() => {
                    if changed.is_err() { break; }
                    let code = { *writer_close.borrow() };
                    if let Some(code) = code {
                        while let Some(Some(pending)) = futures_util::FutureExt::now_or_never(outbound_messages.next()) {
                            if tokio::time::timeout(WRITE_TIMEOUT, socket_writer.send(pending)).await.is_err() { break; }
                        }
                        let reason = if code == HANDOFF_CLOSE_CODE { "session handed off" } else { "session closed" };
                        let _ = tokio::time::timeout(WRITE_TIMEOUT, socket_writer.send(Message::Close(Some(CloseFrame { code, reason: reason.into() })))).await;
                        return;
                    }
                }
                message = outbound_messages.next() => {
                    let Some(message) = message else { break; };
                    if !matches!(tokio::time::timeout(WRITE_TIMEOUT, socket_writer.send(message)).await, Ok(Ok(()))) {
                        return;
                    }
                }
            }
        }
        let _ = tokio::time::timeout(WRITE_TIMEOUT, socket_writer.send(Message::Close(None))).await;
        let _ = tokio::time::timeout(WRITE_TIMEOUT, socket_writer.flush()).await;
    });

    let writer_updates = frame_updates.clone();
    let frame_task = tokio::spawn(async move {
        loop {
            if frame_versions.changed().await.is_err() {
                break;
            }
            while let Some((header, pixels)) = writer_updates.take() {
                let Ok(frame) = protocol::encode_frame(header, &pixels) else {
                    continue;
                };
                if frame_sender.send(Message::Binary(frame)).await.is_err() {
                    return;
                }
            }
        }
    });

    let attachment_id = NEXT_ATTACHMENT_ID.fetch_add(1, Ordering::Relaxed);
    let attachment = Arc::new(ClientAttachment {
        id: attachment_id,
        outbound: outbound.clone(),
        frame_updates: frame_updates.clone(),
        close: close_tx.clone(),
    });
    let (reply_tx, reply_rx) = oneshot::channel();
    handle
        .commands
        .send(SessionCommand::Attach {
            attachment: attachment.clone(),
            reply: reply_tx,
        })
        .await
        .map_err(|_| "RDP 会话已结束".to_owned())?;
    match tokio::time::timeout(Duration::from_secs(10), reply_rx).await {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(error))) => {
            let _ = close_tx.send(Some(1000));
            let _ = tokio::time::timeout(Duration::from_millis(500), &mut writer_task).await;
            writer_task.abort();
            frame_task.abort();
            return Err(error);
        }
        _ => {
            send_command_or_spawn(
                handle.commands.clone(),
                SessionCommand::Detach { attachment_id },
            );
            writer_task.abort();
            frame_task.abort();
            return Err("接入 RDP 会话超时".to_owned());
        }
    }

    loop {
        tokio::select! {
            _ = close_notify.changed() => {
                // The session closed this socket (handed over to another window or ended).
                break;
            }
            incoming = socket_reader.next() => {
                let Some(incoming) = incoming else { break; };
                match incoming {
                    Ok(Message::Binary(data)) => match protocol::decode_input(&data) {
                        Ok(event) => {
                            if handle.commands.try_send(SessionCommand::Input(event)).is_err() {
                                let _ = queue_message(&outbound, &ServerMessage::Error { code: "input_failed", message: "输入事件过多，请降低输入速度".into() }).await;
                                break;
                            }
                        }
                        Err(error) => { let _ = queue_message(&outbound, &ServerMessage::Error { code: "invalid_input", message: error.into() }).await; }
                    },
                    Ok(Message::Text(text)) => {
                        if text.len() > MAX_CONTROL_BYTES { break; }
                        match serde_json::from_str::<ClientMessage>(&text) {
                            Ok(ClientMessage::Resize { width, height, scale_factor }) => {
                                send_command_or_spawn(handle.commands.clone(), SessionCommand::Resize { width, height, scale_factor });
                            }
                            Ok(ClientMessage::CertificateDecision { fingerprint, accept }) => {
                                send_command_or_spawn(handle.commands.clone(), SessionCommand::CertificateDecision { fingerprint, accept });
                            }
                            Ok(ClientMessage::ClipboardText { text }) => {
                                send_command_or_spawn(handle.commands.clone(), SessionCommand::ClipboardText { text });
                            }
                            Ok(ClientMessage::Close) => {
                                send_command_or_spawn(handle.commands.clone(), SessionCommand::Close);
                                break;
                            }
                            Ok(ClientMessage::Ping) => { let _ = queue_message(&outbound, &ServerMessage::Pong).await; }
                            Ok(ClientMessage::Start { .. }) => {}
                            Err(_) => { let _ = queue_message(&outbound, &ServerMessage::Error { code: "invalid_control", message: "无效的控制消息".into() }).await; }
                        }
                    }
                    Ok(Message::Ping(payload)) => { let _ = outbound.try_send(Message::Pong(payload)); }
                    Ok(Message::Pong(_)) => {}
                    Ok(Message::Close(_)) => break,
                    Err(error) => {
                        tracing::debug!(%error, "桌面 RDP WebSocket 接收失败");
                        break;
                    }
                }
            }
        }
    }

    // Socket detached: release pressed keys on the remote host, but keep the RDP client alive
    // so another window can attach within the grace period without reconnecting.
    send_command_or_spawn(
        handle.commands.clone(),
        SessionCommand::Detach { attachment_id },
    );
    if let Ok(mut active) = gateway.active.lock() {
        active.remove(&ticket);
    }
    writer_task.abort();
    frame_task.abort();
    drop(outbound);
    drop(frame_updates);
    Ok(())
}

async fn notify_attachment(attachment: &Option<Arc<ClientAttachment>>, message: &ServerMessage) {
    if let Some(att) = attachment {
        let _ = queue_message(&att.outbound, message).await;
    }
}

async fn run_session_loop(
    gateway: RdpGateway,
    session_id: String,
    bootstrap: SessionBootstrap,
    mut commands: mpsc::Receiver<SessionCommand>,
    _permit: OwnedSemaphorePermit,
) {
    let connection = bootstrap.connection;
    let broker = bootstrap.broker;
    let mut control_receiver = bootstrap.control_receiver;
    let (output_sender, mut output_receiver) = output_channel(64);
    let mut client = RdpClient::new(bootstrap.config, output_sender)
        .with_desktop_updates()
        .with_auto_reconnect(3);
    let input = client.input_sender();
    let (clipboard_events, mut clipboard_receiver) = mpsc::channel::<ClipboardEvent>(8);
    let clipboard_handle = ClipboardHandle::new(input.clone(), clipboard_events);
    if bootstrap.clipboard_enabled {
        client = client.with_cliprdr_backend_factory(clipboard_handle.factory());
    }
    if let Err(error) = gateway.store.mark_used(&connection.id).await {
        tracing::warn!(%error, connection_id = %connection.id, "failed to record RDP session usage");
    }
    let (done_sender, mut done_receiver) = mpsc::channel(1);
    let client_task = match std::thread::Builder::new()
        .name(format!("crablink-desktop-rdp-{}", connection.id))
        .spawn(move || {
            match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime.block_on(client.run()),
                Err(error) => tracing::error!(%error, "无法创建桌面 RDP 运行时"),
            }
            let _ = done_sender.blocking_send(());
        }) {
        Ok(task) => task,
        Err(error) => {
            tracing::error!(%error, "无法启动桌面 RDP 线程");
            if let Ok(mut sessions) = gateway.sessions.lock() {
                sessions.remove(&session_id);
            }
            return;
        }
    };
    let (input_events, input_event_receiver) = mpsc::channel::<ClientInput>(512);
    let mut input_task = spawn_input_worker(input.clone(), input_event_receiver);
    let (master_frames, _master_versions) = FrameCoalescer::new();
    let mut last_resize = (bootstrap.width, bootstrap.height, bootstrap.scale_factor);
    let mut desktop_dimensions: Option<(u16, u16)> = None;
    let mut session_ready = false;
    let mut client_connected = false;
    let mut failure_reported = false;
    let mut client_done = false;
    let mut ever_attached = false;
    let mut current: Option<Arc<ClientAttachment>> = None;
    let idle_far_future = Duration::from_secs(365 * 24 * 60 * 60);
    let mut grace_sleep = Box::pin(tokio::time::sleep(INITIAL_ATTACH_TIMEOUT));

    let reason = loop {
        tokio::select! {
            event = output_receiver.recv() => {
                let Some(event) = event else { break "RDP 会话已结束".to_owned(); };
                match event {
                    RdpOutputEvent::Connected => {
                        client_connected = true;
                        notify_attachment(&current, &ServerMessage::State { status: "connected", message: None }).await;
                    }
                    RdpOutputEvent::DesktopSize(size) => {
                        desktop_dimensions = Some((size.width, size.height));
                        notify_attachment(&current, &ServerMessage::Desktop { width: size.width, height: size.height }).await;
                    }
                    RdpOutputEvent::DesktopUpdate(update) => {
                        session_ready = true;
                        let (pixels, desktop_width, desktop_height, region) = update.into_parts();
                        let dw = desktop_width.get();
                        let dh = desktop_height.get();
                        desktop_dimensions = Some((dw, dh));
                        if let Err(error) = master_frames.push(&pixels, dw, dh, region.left, region.top, region.right, region.bottom) {
                            tracing::warn!(connection_id = %connection.id, error, "discarded invalid RDP frame");
                        }
                        if let Some(att) = &current {
                            let _ = att.frame_updates.push(&pixels, dw, dh, region.left, region.top, region.right, region.bottom);
                        }
                    }
                    RdpOutputEvent::Image { buffer, width, height } => {
                        session_ready = true;
                        let dw = width.get();
                        let dh = height.get();
                        desktop_dimensions = Some((dw, dh));
                        if let Err(error) = master_frames.push(&buffer, dw, dh, 0, 0, dw.saturating_sub(1), dh.saturating_sub(1)) {
                            tracing::warn!(connection_id = %connection.id, error, "discarded invalid RDP image");
                        }
                        if let Some(att) = &current {
                            let _ = att.frame_updates.push(&buffer, dw, dh, 0, 0, dw.saturating_sub(1), dh.saturating_sub(1));
                        }
                    }
                    RdpOutputEvent::ConnectionFailure(error) => {
                        let (code, message) = if broker.was_rejected() {
                            ("certificate_rejected", "服务器证书未被信任，连接已停止".into())
                        } else {
                            connection_error(&error)
                        };
                        failure_reported = true;
                        notify_attachment(&current, &ServerMessage::Error { code, message }).await;
                    }
                    RdpOutputEvent::AutoReconnecting { attempt, maximum_attempts, response, .. } => {
                        client_connected = false;
                        let _ = response.send(AutoReconnectDecision::Continue);
                        notify_attachment(&current, &ServerMessage::State { status: "reconnecting", message: Some(format!("正在重连（{attempt}/{maximum_attempts}）") ) }).await;
                    }
                    RdpOutputEvent::AutoReconnected => {
                        client_connected = true;
                        notify_attachment(&current, &ServerMessage::State { status: "connected", message: Some("已重新连接".into()) }).await;
                    }
                    RdpOutputEvent::DisplayResizeFallback(_) => {
                        notify_attachment(&current, &ServerMessage::State { status: "reconnecting", message: Some("服务器要求重新连接以调整分辨率".into()) }).await;
                    }
                    RdpOutputEvent::NetworkCharacteristics { average_rtt_ms, bandwidth_kbps, .. } => {
                        notify_attachment(&current, &ServerMessage::Network { rtt_ms: average_rtt_ms, bandwidth_kbps: bandwidth_kbps.unwrap_or(0) }).await;
                    }
                    RdpOutputEvent::Terminated(result) => {
                        if let Err(error) = &result {
                            tracing::warn!(error = ?error, "desktop RDP terminated with details");
                            if !failure_reported {
                                let (code, message) = if broker.was_rejected() {
                                    ("certificate_rejected", "服务器证书未被信任，连接已停止".into())
                                } else if session_ready {
                                    ("session_terminated", "RDP 会话异常结束，请重新连接".into())
                                } else {
                                    ("authentication_failed", "服务器在认证完成前关闭了连接，请检查账号、密码、域名和安全协商配置".into())
                                };
                                notify_attachment(&current, &ServerMessage::Error { code, message }).await;
                            }
                        }
                        let message = if result.is_ok() { "RDP 会话已正常断开".to_owned() } else { "RDP 会话异常结束，请重新连接".to_owned() };
                        notify_attachment(&current, &ServerMessage::State { status: "closed", message: Some(message.clone()) }).await;
                        break message;
                    }
                    _ => {}
                }
            }
            control = control_receiver.recv() => {
                let Some(message) = control else { break "控制通道已关闭".into(); };
                notify_attachment(&current, &message).await;
            }
            event = clipboard_receiver.recv() => {
                let Some(event) = event else { break "剪贴板通道已关闭".into(); };
                let message = match event {
                    ClipboardEvent::ReadLocal => ServerMessage::ClipboardRead,
                    ClipboardEvent::RemoteText(text) => ServerMessage::ClipboardText { text },
                    ClipboardEvent::Warning(message) => ServerMessage::State { status: "warning", message: Some(message.into()) },
                };
                notify_attachment(&current, &message).await;
            }
            command = commands.recv() => {
                let Some(command) = command else { break "会话命令通道已关闭".to_owned(); };
                match command {
                    SessionCommand::Attach { attachment, reply } => {
                        if client_done {
                            let _ = reply.send(Err("RDP 会话已结束".to_owned()));
                            continue;
                        }
                        if let Some(old) = current.take() {
                            let _ = old.close.send(Some(HANDOFF_CLOSE_CODE));
                        }
                        if let Some((dw, dh)) = desktop_dimensions {
                            let _ = queue_message(&attachment.outbound, &ServerMessage::Desktop { width: dw, height: dh }).await;
                        }
                        if client_connected {
                            let _ = queue_message(&attachment.outbound, &ServerMessage::State { status: "connected", message: Some("已无缝接入当前会话".into()) }).await;
                        } else {
                            let _ = queue_message(&attachment.outbound, &ServerMessage::State { status: "connecting", message: None }).await;
                        }
                        if let Some((header, pixels)) = master_frames.snapshot_full() {
                            let dw = header.desktop_width;
                            let dh = header.desktop_height;
                            if let Err(error) = attachment.frame_updates.push(&pixels, dw, dh, 0, 0, dw.saturating_sub(1), dh.saturating_sub(1)) {
                                tracing::warn!(connection_id = %connection.id, error, "failed to queue snapshot on attach");
                            }
                        }
                        ever_attached = true;
                        current = Some(attachment);
                        grace_sleep.as_mut().reset(tokio::time::Instant::now() + idle_far_future);
                        let _ = reply.send(Ok(()));
                    }
                    SessionCommand::Detach { attachment_id } => {
                        if current.as_ref().is_some_and(|att| att.id == attachment_id) {
                            current = None;
                            let _ = input_events.try_send(ClientInput::ReleaseAll);
                            let grace = if ever_attached { SESSION_DETACH_GRACE } else { INITIAL_ATTACH_TIMEOUT };
                            grace_sleep.as_mut().reset(tokio::time::Instant::now() + grace);
                        }
                    }
                    SessionCommand::Input(event) => {
                        if input_events.try_send(event).is_err() {
                            notify_attachment(&current, &ServerMessage::Error { code: "input_failed", message: "输入事件过多，请降低输入速度".into() }).await;
                            input.request_close();
                            break "输入通道已关闭".to_owned();
                        }
                    }
                    SessionCommand::Resize { width, height, scale_factor } => {
                        let scale = scale_factor.unwrap_or(connection.scale_factor);
                        if let Err(error) = validate_display(width, height, scale) {
                            notify_attachment(&current, &ServerMessage::Error { code: "invalid_display", message: error }).await;
                        } else if last_resize != (width, height, scale)
                            && input.try_send(RdpInputEvent::Resize { width, height, scale_factor: scale, physical_size: None }).is_ok()
                        {
                            last_resize = (width, height, scale);
                        }
                    }
                    SessionCommand::CertificateDecision { fingerprint, accept } => {
                        if accept {
                            match gateway.store.trust_server_key(&connection.id, &fingerprint).await {
                                Ok(_) => broker.resolve(&fingerprint, true),
                                Err(error) => {
                                    broker.resolve(&fingerprint, false);
                                    notify_attachment(&current, &ServerMessage::Error { code: "certificate_trust_failed", message: error }).await;
                                }
                            }
                        } else {
                            broker.resolve(&fingerprint, false);
                        }
                    }
                    SessionCommand::ClipboardText { text } => clipboard_handle.update_local(text),
                    SessionCommand::Close => {
                        input.request_graceful_close();
                        let _ = input_events.send(ClientInput::ReleaseAll).await;
                    }
                    SessionCommand::Terminate => break "会话已显式关闭".to_owned(),
                }
            }
            result = &mut input_task => {
                match result {
                    Ok(Ok(())) => break "输入通道已结束".to_owned(),
                    Ok(Err(error)) => {
                        notify_attachment(&current, &ServerMessage::Error { code: "input_failed", message: error.into() }).await;
                        break error.into();
                    }
                    Err(_) => break "输入任务异常结束".to_owned(),
                }
            }
            _ = &mut grace_sleep, if current.is_none() => {
                break "无客户端接入且宽限期已过".to_owned();
            }
            _ = done_receiver.recv(), if !client_done => {
                client_done = true;
            }
        }
    };

    if let Some(att) = current.take() {
        let _ = att.close.send(Some(1000));
    }
    if let Ok(mut sessions) = gateway.sessions.lock() {
        sessions.remove(&session_id);
    }
    if let Ok(mut active) = gateway.active.lock() {
        active.retain(|_, sid| sid != &session_id);
    }
    drop(input_events);
    broker.reject_all();
    input.request_close();
    if tokio::time::timeout(Duration::from_secs(5), &mut input_task)
        .await
        .is_err()
    {
        input_task.abort();
    }
    let join = tokio::task::spawn_blocking(move || client_task.join());
    let _ = tokio::time::timeout(Duration::from_secs(5), join).await;
    tracing::info!(connection_id = %connection.id, session_id = %session_id, reason = %reason, "desktop RDP session closed");
}

fn build_config(
    connection: &Connection,
    password: &Zeroizing<String>,
    width: u16,
    height: u16,
    scale_factor: u32,
    clipboard: bool,
    broker: CertificateBroker,
) -> Result<ironrdp::client::config::Config, String> {
    let (username, domain) = split_account(&connection.username);
    let callback = Arc::new(move |certificate: &[u8], _endpoint: &str, _error: &str| {
        broker.callback(certificate)
    });
    ConfigBuilder::new()
        .with_destination(Destination::from_parts(
            connection.host.clone(),
            connection.port,
        ))
        .with_username(username)
        .with_domain(domain)
        .with_password(password.as_str())
        .with_client_name("CrabLink Desktop")
        .with_client_build(19045)
        .with_client_dir("C:\\")
        .with_platform(ironrdp::pdu::rdp::capability_sets::MajorPlatformType::WINDOWS)
        .with_desktop_width(width)
        .with_desktop_height(height)
        .with_desktop_scale_factor(scale_factor)
        .with_certificate_validation(ironrdp_tls::CertificateValidation::Strict)
        .with_certificate_validation_callback(callback)
        .with_pointer_software_rendering(true)
        .with_clipboard(if clipboard {
            ClipboardType::Enable
        } else {
            ClipboardType::Disable
        })
        .with_tcp_connect_attempt_timeout(Duration::from_secs(8))
        .with_connection_timeout(Duration::from_secs(60))
        .with_input_send_interval(Duration::ZERO)
        .build()
        .map_err(|error| format!("RDP 配置无效: {error}"))
}

fn split_account(value: &str) -> (String, String) {
    value.split_once('\\').map_or_else(
        || (value.to_owned(), String::new()),
        |(domain, username)| (username.to_owned(), domain.to_owned()),
    )
}

fn validate_display(width: u16, height: u16, scale_factor: u32) -> Result<(), String> {
    let pixels = usize::from(width).saturating_mul(usize::from(height));
    if width < 200
        || height < 200
        || pixels
            .checked_mul(4)
            .is_none_or(|bytes| bytes > protocol::MAX_FRAME_BYTES)
        || !(100..=500).contains(&scale_factor)
    {
        return Err("分辨率或缩放超出允许范围".into());
    }
    Ok(())
}

fn spawn_input_worker(
    sender: RdpInputSender,
    mut receiver: mpsc::Receiver<ClientInput>,
) -> tokio::task::JoinHandle<Result<(), &'static str>> {
    tokio::spawn(async move {
        let mut database = InputDatabase::new();
        while let Some(event) = receiver.recv().await {
            apply_input(&sender, &mut database, event).await?;
        }
        Ok(())
    })
}

async fn apply_input(
    sender: &RdpInputSender,
    database: &mut InputDatabase,
    input: ClientInput,
) -> Result<(), &'static str> {
    if matches!(input, ClientInput::ReleaseAll) {
        return send_events(sender, database.release_all()).await;
    }
    let operations = match input {
        ClientInput::Key {
            code,
            extended,
            pressed,
        } => vec![if pressed {
            Operation::KeyPressed(Scancode::from_u8(extended, code))
        } else {
            Operation::KeyReleased(Scancode::from_u8(extended, code))
        }],
        ClientInput::MouseMove { x, y } => {
            vec![Operation::MouseMove(ironrdp::input::MousePosition { x, y })]
        }
        ClientInput::MouseButton { button, pressed } => {
            let button = MouseButton::from_web_button(button).ok_or("无效的鼠标按键")?;
            vec![if pressed {
                Operation::MouseButtonPressed(button)
            } else {
                Operation::MouseButtonReleased(button)
            }]
        }
        ClientInput::Wheel { vertical, amount } => {
            vec![Operation::WheelRotations(WheelRotations {
                is_vertical: vertical,
                rotation_units: amount,
            })]
        }
        ClientInput::Unicode { character, pressed } => vec![if pressed {
            Operation::UnicodeKeyPressed(character)
        } else {
            Operation::UnicodeKeyReleased(character)
        }],
        ClientInput::ReleaseAll => unreachable!(),
    };
    send_operations(sender, database, operations).await
}

async fn send_operations(
    sender: &RdpInputSender,
    database: &mut InputDatabase,
    operations: Vec<Operation>,
) -> Result<(), &'static str> {
    for _ in 0..2500 {
        match sender.try_reserve() {
            Ok(permit) => {
                let events = database.apply(operations);
                if !events.is_empty() {
                    permit.send(RdpInputEvent::FastPath(events));
                }
                return Ok(());
            }
            Err(mpsc::error::TrySendError::Full(())) => {
                tokio::time::sleep(Duration::from_millis(2)).await
            }
            Err(mpsc::error::TrySendError::Closed(())) => return Err("RDP 输入会话已关闭"),
        }
    }
    Err("RDP 输入队列已满，会话已停止以避免按键状态不一致")
}

async fn send_events(
    sender: &RdpInputSender,
    events: SmallVec<[FastPathInputEvent; 2]>,
) -> Result<(), &'static str> {
    if events.is_empty() {
        return Ok(());
    }
    sender
        .try_send(RdpInputEvent::FastPath(events))
        .map_err(|_| "无法释放 RDP 输入状态")
}

async fn queue_message(sender: &mpsc::Sender<Message>, message: &ServerMessage) -> bool {
    serde_json::to_string(message)
        .is_ok_and(|text| sender.try_send(Message::Text(text.into())).is_ok())
}

fn connection_error(error: &ironrdp::connector::ConnectorError) -> (&'static str, String) {
    match error.kind() {
        ConnectorErrorKind::AccessDenied
        | ConnectorErrorKind::Credssp(_)
        | ConnectorErrorKind::Rdstls(_) => (
            "authentication_failed",
            "RDP 认证失败，请检查账号、密码、域名和 NLA 设置".into(),
        ),
        ConnectorErrorKind::Negotiation(_) => (
            "negotiation_failed",
            "RDP 安全协商失败，请检查服务器 TLS/NLA 配置".into(),
        ),
        _ => {
            let description = error.to_string().to_lowercase();
            if description.contains("timeout") || description.contains("timed out") {
                ("connection_timeout", "连接 RDP 服务器超时".into())
            } else if description.contains("certificate") || description.contains("public key") {
                (
                    "certificate_rejected",
                    "服务器证书未被信任，连接已停止".into(),
                )
            } else {
                (
                    "target_unreachable",
                    "无法连接 RDP 服务器，请检查地址、端口和网络".into(),
                )
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_display_and_account_validation() {
        assert_eq!(
            split_account("WORKGROUP\\alice"),
            ("alice".into(), "WORKGROUP".into())
        );
        assert!(validate_display(1920, 1080, 100).is_ok());
        assert!(validate_display(8192, 8192, 100).is_err());
        assert!(validate_display(1920, 1080, 501).is_err());
    }

    #[test]
    fn desktop_client_configuration_is_complete() {
        let now = chrono::Utc::now();
        let connection = Connection {
            id: Uuid::new_v4().to_string(),
            name: "test".into(),
            protocol: crate::models::Protocol::Rdp,
            host: "127.0.0.1".into(),
            port: 3389,
            username: "LAB\\alice".into(),
            tags: Vec::new(),
            description: String::new(),
            has_password: true,
            server_key_fingerprint: None,
            width: 1920,
            height: 1080,
            scale_factor: 100,
            dynamic_resolution: true,
            clipboard: true,
            last_used_at: None,
            created_at: now,
            updated_at: now,
        };
        let (events, _receiver) = mpsc::channel(1);
        let broker = CertificateBroker::new(None, events);
        let config = build_config(
            &connection,
            &Zeroizing::new("secret".into()),
            1920,
            1080,
            100,
            true,
            broker,
        );
        assert!(
            config.is_ok(),
            "desktop configuration must include Windows metadata"
        );
    }

    #[test]
    fn local_gateway_accepts_only_configured_webview_origins() {
        let address = "127.0.0.1:43123".parse().unwrap();
        for origin in [
            "http://tauri.localhost",
            "tauri://localhost",
            "http://localhost:5174",
            "http://127.0.0.1:5174",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(HOST, "127.0.0.1:43123".parse().unwrap());
            headers.insert(ORIGIN, origin.parse().unwrap());
            assert!(
                validate_local_request(address, &headers).is_ok(),
                "rejected configured origin {origin}"
            );
        }
        let mut headers = HeaderMap::new();
        headers.insert(HOST, "127.0.0.1:43123".parse().unwrap());
        headers.insert(ORIGIN, "https://attacker.invalid".parse().unwrap());
        assert!(validate_local_request(address, &headers).is_err());
    }
}
