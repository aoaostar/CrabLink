use std::{fmt::Debug, process::Command, time::Duration};

use crablink_desktop::{
    models::{Connection, ConnectionInput, Protocol},
    password_vault::PasswordVault,
    rdp::{LocalSession, RdpGateway},
    store::Store,
};
use futures_util::{Sink, SinkExt as _, StreamExt as _};
use serde_json::Value;
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{
        Message,
        client::IntoClientRequest as _,
        http::{HeaderValue, header::ORIGIN},
    },
};
use zeroize::Zeroizing;

fn input_packet(kind: u8, button: u8, x: u16, y: u16, value: u32) -> Message {
    let mut packet = vec![0_u8; 20];
    packet[..4].copy_from_slice(b"CRDP");
    packet[4] = 1;
    packet[5] = kind;
    packet[7] = button;
    packet[8..10].copy_from_slice(&x.to_le_bytes());
    packet[10..12].copy_from_slice(&y.to_le_bytes());
    packet[12..16].copy_from_slice(&value.to_le_bytes());
    Message::Binary(packet.into())
}

async fn send<S>(socket: &mut S, message: Message)
where
    S: Sink<Message> + Unpin,
    S::Error: Debug,
{
    socket.send(message).await.unwrap();
}

async fn key<S>(socket: &mut S, code: u8)
where
    S: Sink<Message> + Unpin,
    S::Error: Debug,
{
    send(socket, input_packet(1, 0, 0, 0, u32::from(code))).await;
    send(socket, input_packet(2, 0, 0, 0, u32::from(code))).await;
}

async fn assert_handshake_rejected(url: &str, origin: &str, expected_status: u16) {
    let mut request = url.into_client_request().unwrap();
    request
        .headers_mut()
        .insert(ORIGIN, HeaderValue::from_str(origin).unwrap());
    let error = connect_async(request).await.unwrap_err();
    match error {
        tokio_tungstenite::tungstenite::Error::Http(response) => {
            assert_eq!(response.status().as_u16(), expected_status);
        }
        other => panic!("unexpected websocket handshake result: {other}"),
    }
}

fn connection_input(port: u16) -> ConnectionInput {
    ConnectionInput {
        name: "desktop live RDP".into(),
        protocol: Protocol::Rdp,
        host: "127.0.0.1".into(),
        port,
        username: "rdptest".into(),
        tags: Vec::new(),
        description: String::new(),
        password: None,
        clear_password: false,
        width: 1280,
        height: 720,
        scale_factor: 100,
        dynamic_resolution: true,
        clipboard: true,
    }
}

type LiveSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

async fn start_session(
    gateway: &RdpGateway,
    connection: &Connection,
    password: &str,
) -> (LiveSocket, LocalSession) {
    let session = gateway
        .prepare(
            connection.clone(),
            Some(Zeroizing::new(password.to_owned())),
        )
        .unwrap();
    let mut request = session.url.as_str().into_client_request().unwrap();
    request
        .headers_mut()
        .insert(ORIGIN, HeaderValue::from_static("http://tauri.localhost"));
    let (mut socket, response) = connect_async(request).await.unwrap();
    assert_eq!(response.status(), 101);
    let ready = tokio::time::timeout(Duration::from_secs(5), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(matches!(ready, Message::Text(_)));
    send(
        &mut socket,
        Message::Text(
            serde_json::json!({
                "type": "start",
                "width": 1280,
                "height": 720,
                "scale_factor": 100,
                "clipboard": true
            })
            .to_string()
            .into(),
        ),
    )
    .await;
    (socket, session)
}

async fn next_control(socket: &mut LiveSocket) -> Value {
    tokio::time::timeout(Duration::from_secs(35), async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => {
                    return serde_json::from_str::<Value>(&text).unwrap();
                }
                Some(Ok(Message::Binary(_))) => {}
                Some(Ok(_)) => {}
                Some(Err(error)) => panic!("RDP websocket failed: {error}"),
                None => panic!("RDP websocket closed without a control result"),
            }
        }
    })
    .await
    .expect("timed out waiting for an RDP control result")
}

fn scancode(character: char) -> Option<u8> {
    Some(match character {
        'a' => 0x1e,
        'b' => 0x30,
        'c' => 0x2e,
        'd' => 0x20,
        'e' => 0x12,
        'f' => 0x21,
        'g' => 0x22,
        'h' => 0x23,
        'i' => 0x17,
        'j' => 0x24,
        'k' => 0x25,
        'l' => 0x26,
        'm' => 0x32,
        'n' => 0x31,
        'o' => 0x18,
        'p' => 0x19,
        'q' => 0x10,
        'r' => 0x13,
        's' => 0x1f,
        't' => 0x14,
        'u' => 0x16,
        'v' => 0x2f,
        'w' => 0x11,
        'x' => 0x2d,
        'y' => 0x15,
        'z' => 0x2c,
        '0' => 0x0b,
        '1' => 0x02,
        '2' => 0x03,
        '3' => 0x04,
        '4' => 0x05,
        '5' => 0x06,
        '6' => 0x07,
        '7' => 0x08,
        '8' => 0x09,
        '9' => 0x0a,
        '-' => 0x0c,
        ' ' => 0x39,
        '/' => 0x35,
        '\n' => 0x1c,
        _ => return None,
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_gateway_enforces_origin_and_single_use_tickets() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(&directory.path().join("desktop.db"))
        .await
        .unwrap();
    let connection = store.create(&connection_input(3389), None).await.unwrap();
    let gateway = RdpGateway::start(store).await.unwrap();
    let session = gateway.prepare(connection.clone(), None).unwrap();

    assert_handshake_rejected(&session.url, "https://attacker.invalid", 403).await;

    let mut request = session.url.as_str().into_client_request().unwrap();
    request
        .headers_mut()
        .insert(ORIGIN, HeaderValue::from_static("http://tauri.localhost"));
    let (mut socket, response) = connect_async(request).await.unwrap();
    assert_eq!(response.status(), 101);
    socket.close(None).await.unwrap();
    assert_handshake_rejected(&session.url, "http://tauri.localhost", 401).await;

    let stopped = gateway.prepare(connection, None).unwrap();
    gateway.stop(&stopped.id);
    assert_handshake_rejected(&stopped.url, "http://tauri.localhost", 401).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn database_stored_password_authenticates_real_rdp_session() {
    if std::env::var("CRABLINK_TEST_RDP").is_err() {
        return;
    }
    let port = std::env::var("CRABLINK_TEST_RDP_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(33891);
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(&directory.path().join("desktop.db"))
        .await
        .unwrap();
    let vault = PasswordVault::load_or_create(directory.path()).unwrap();
    let ciphertext = vault.encrypt("CrabLink-Test-123").unwrap();
    let connection = store
        .create(&connection_input(port), Some(&ciphertext))
        .await
        .unwrap();
    assert!(connection.has_password);

    let stored = store
        .password_ciphertext(&connection.id)
        .await
        .unwrap()
        .unwrap();
    let password = vault.decrypt(&stored).unwrap();
    let gateway = RdpGateway::start(store.clone()).await.unwrap();
    let session = gateway.prepare(connection, Some(password)).unwrap();

    let result = tokio::time::timeout(Duration::from_secs(60), async {
        let mut request = session.url.as_str().into_client_request().unwrap();
        request.headers_mut().insert(ORIGIN, HeaderValue::from_static("http://tauri.localhost"));
        let (mut socket, response) = connect_async(request).await.unwrap();
        assert_eq!(response.status(), 101);
        assert!(matches!(tokio::time::timeout(Duration::from_secs(5), socket.next()).await.unwrap().unwrap().unwrap(), Message::Text(_)));
        send(&mut socket, Message::Text(serde_json::json!({ "type": "start", "width": 1280, "height": 720, "scale_factor": 100, "clipboard": false }).to_string().into())).await;

        let mut connected = false;
        let mut framed = false;
        while !(connected && framed) {
            let message = tokio::time::timeout(Duration::from_secs(30), socket.next()).await.expect("database-backed RDP session timed out").expect("database-backed RDP socket closed").unwrap();
            match message {
                Message::Text(text) => {
                    let event: Value = serde_json::from_str(&text).unwrap();
                    match event["type"].as_str() {
                        Some("certificate") => send(&mut socket, Message::Text(serde_json::json!({ "type": "certificate_decision", "fingerprint": event["fingerprint"], "accept": true }).to_string().into())).await,
                        Some("state") if event["status"] == "connected" => connected = true,
                        Some("state") if event["status"] == "closed" => panic!("database-backed RDP closed early: {event}"),
                        Some("error") => panic!("database-backed RDP failed: {event}"),
                        _ => {}
                    }
                }
                Message::Binary(frame) => {
                    assert!(frame.len() > 32 && &frame[..4] == b"CRDP");
                    framed = true;
                }
                _ => {}
            }
        }
        socket.close(None).await.ok();
    }).await;
    gateway.stop(&session.id);
    result.expect("database-stored password did not authenticate and render the real RDP desktop");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_gateway_rejects_an_untrusted_certificate_without_persisting_it() {
    if std::env::var("CRABLINK_TEST_RDP").is_err() {
        return;
    }
    let port = std::env::var("CRABLINK_TEST_RDP_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(33891);
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(&directory.path().join("desktop.db"))
        .await
        .unwrap();
    let connection = store.create(&connection_input(port), None).await.unwrap();
    let gateway = RdpGateway::start(store.clone()).await.unwrap();
    let (mut socket, session) = start_session(&gateway, &connection, "CrabLink-Test-123").await;
    let mut rejected = false;
    let mut decision_sent = false;
    for _ in 0..8 {
        let event = next_control(&mut socket).await;
        match event["type"].as_str().unwrap() {
            "certificate" if !decision_sent => {
                decision_sent = true;
                send(
                    &mut socket,
                    Message::Text(
                        serde_json::json!({
                            "type": "certificate_decision",
                            "fingerprint": event["fingerprint"],
                            "accept": false
                        })
                        .to_string()
                        .into(),
                    ),
                )
                .await;
            }
            "error" => {
                assert_eq!(event["code"], "certificate_rejected");
                rejected = true;
                break;
            }
            "state" if event["status"] == "closed" && decision_sent => {
                rejected = true;
                break;
            }
            _ => {}
        }
    }
    assert!(rejected, "certificate rejection did not close the session");
    assert!(
        store
            .get(&connection.id)
            .await
            .unwrap()
            .unwrap()
            .server_key_fingerprint
            .is_none()
    );
    gateway.stop(&session.id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_gateway_reports_an_unreachable_target() {
    if std::env::var("CRABLINK_TEST_RDP").is_err() {
        return;
    }
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(&directory.path().join("desktop.db"))
        .await
        .unwrap();
    let connection = store.create(&connection_input(port), None).await.unwrap();
    let gateway = RdpGateway::start(store).await.unwrap();
    let (mut socket, session) = start_session(&gateway, &connection, "secret").await;
    let event = loop {
        let event = next_control(&mut socket).await;
        if event["type"] == "error" || event["status"] == "closed" {
            break event;
        }
    };
    assert_eq!(event["type"], "error");
    assert!(matches!(
        event["code"].as_str().unwrap(),
        "target_unreachable" | "connection_timeout"
    ));
    gateway.stop(&session.id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_gateway_reports_bad_pam_credentials() {
    let Ok(port) = std::env::var("CRABLINK_TEST_RDP_PAM_PORT") else {
        return;
    };
    let port = port.parse().unwrap();
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(&directory.path().join("desktop.db"))
        .await
        .unwrap();
    let connection = store.create(&connection_input(port), None).await.unwrap();
    let gateway = RdpGateway::start(store).await.unwrap();
    let (mut socket, session) = start_session(&gateway, &connection, "definitely-wrong").await;
    let event = loop {
        let event = next_control(&mut socket).await;
        if event["type"] == "certificate" {
            send(
                &mut socket,
                Message::Text(
                    serde_json::json!({
                        "type": "certificate_decision",
                        "fingerprint": event["fingerprint"],
                        "accept": true
                    })
                    .to_string()
                    .into(),
                ),
            )
            .await;
        } else if event["type"] == "error" || event["status"] == "closed" {
            break event;
        }
    };
    assert_eq!(event["type"], "error");
    assert_eq!(event["code"], "authentication_failed");
    gateway.stop(&session.id);
}

#[tokio::test]
async fn attach_tickets_require_a_live_session_and_reuse_session_id() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(&directory.path().join("tickets.db"))
        .await
        .unwrap();
    let gateway = RdpGateway::start(store).await.unwrap();
    let session = gateway.prepare(connection_for_ticket(), None).unwrap();
    assert!(!session.session_id.is_empty());
    assert_ne!(session.id, session.session_id);
    assert!(gateway.prepare_attach(&session.session_id).is_err());
    assert!(gateway.prepare_attach("").is_err());
}

fn connection_for_ticket() -> Connection {
    let now = chrono::Utc::now();
    Connection {
        id: uuid::Uuid::new_v4().to_string(),
        name: "ticket".into(),
        protocol: Protocol::Rdp,
        host: "127.0.0.1".into(),
        port: 3389,
        username: "tester".into(),
        tags: Vec::new(),
        description: String::new(),
        has_password: false,
        server_key_fingerprint: None,
        width: 1280,
        height: 720,
        scale_factor: 100,
        dynamic_resolution: true,
        clipboard: true,
        last_used_at: None,
        created_at: now,
        updated_at: now,
    }
}

async fn attach_existing(gateway: &RdpGateway, session_id: &str) -> LiveSocket {
    let ticket = gateway.prepare_attach(session_id).unwrap();
    assert_eq!(&ticket.session_id, session_id);
    let mut request = ticket.url.as_str().into_client_request().unwrap();
    request
        .headers_mut()
        .insert(ORIGIN, HeaderValue::from_static("http://tauri.localhost"));
    let (mut socket, response) = connect_async(request).await.unwrap();
    assert_eq!(response.status(), 101);
    // An attach socket never sends `start`; backend must immediately stream cached desktop and full frame.
    let mut connected = false;
    let mut full_frame = false;
    tokio::time::timeout(Duration::from_secs(15), async {
        while !(connected && full_frame) {
            let message = socket
                .next()
                .await
                .expect("attach socket closed early")
                .unwrap();
            match message {
                Message::Text(text) => {
                    let event: Value = serde_json::from_str(&text).unwrap();
                    if event["type"] == "state" && event["status"] == "connected" {
                        connected = true;
                    }
                    assert_ne!(event["type"], "error", "attach failed: {event}");
                }
                Message::Binary(frame) => {
                    assert_eq!(&frame[..4], b"CRDP");
                    let x = u16::from_le_bytes(frame[12..14].try_into().unwrap());
                    let y = u16::from_le_bytes(frame[14..16].try_into().unwrap());
                    let width = u16::from_le_bytes(frame[16..18].try_into().unwrap());
                    let height = u16::from_le_bytes(frame[18..20].try_into().unwrap());
                    if x == 0 && y == 0 && width > 0 && height > 0 {
                        full_frame = true;
                    }
                }
                _ => {}
            }
        }
    })
    .await
    .expect("attach socket did not receive connected state and full snapshot in time");
    socket
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn live_session_handoff_keeps_the_same_rdp_client_connected() {
    if std::env::var("CRABLINK_TEST_RDP").is_err() {
        return;
    }
    let port = std::env::var("CRABLINK_TEST_RDP_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(33892);
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(&directory.path().join("desktop.db"))
        .await
        .unwrap();
    let mut input = connection_input(port);
    input.clipboard = false;
    let connection = store.create(&input, None).await.unwrap();
    let gateway = RdpGateway::start(store).await.unwrap();

    tokio::time::timeout(Duration::from_secs(90), async {
        let (mut first_socket, session) = start_session(&gateway, &connection, "CrabLink-Test-123").await;
        // Wait until connected and framed on first socket.
        let mut connected = false;
        let mut framed = false;
        while !(connected && framed) {
            let message = tokio::time::timeout(Duration::from_secs(30), first_socket.next())
                .await
                .expect("initial RDP timed out")
                .unwrap()
                .unwrap();
            match message {
                Message::Text(text) => {
                    let event: Value = serde_json::from_str(&text).unwrap();
                    if event["type"] == "certificate" {
                        send(&mut first_socket, Message::Text(serde_json::json!({ "type": "certificate_decision", "fingerprint": event["fingerprint"], "accept": true }).to_string().into())).await;
                    } else if event["type"] == "state" && event["status"] == "connected" {
                        connected = true;
                    } else if event["type"] == "error" {
                        panic!("initial RDP error: {event}");
                    }
                }
                Message::Binary(_) => framed = true,
                _ => {}
            }
        }

        // 1. Direct handoff to second socket while first socket stays open.
        let mut second_socket = attach_existing(&gateway, &session.session_id).await;
        let close_first = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(Ok(Message::Close(Some(frame)))) = first_socket.next().await {
                    assert_eq!(u16::from(frame.code), 4000, "expected handoff close code");
                    break;
                }
            }
        }).await;
        assert!(close_first.is_ok(), "previous socket should close with handoff code 4000");

        // 2. Simulate source window unmount closing socket without stopping session: grace period must keep RDP alive.
        second_socket.close(None).await.ok();
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(gateway.has_session(&session.session_id), "session must survive socket disconnect within grace period");

        // 3. Reattach from another window again and verify input still reaches remote session.
        let mut third_socket = attach_existing(&gateway, &session.session_id).await;
        send(&mut third_socket, input_packet(3, 0, 80, 80, 0)).await;
        send(&mut third_socket, input_packet(4, 0, 80, 80, 0)).await;
        send(&mut third_socket, input_packet(5, 0, 80, 80, 0)).await;
        assert!(gateway.has_session(&session.session_id));

        gateway.stop(&session.session_id);
        tokio::time::timeout(Duration::from_secs(10), async {
            while gateway.has_session(&session.session_id) {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }).await.expect("explicit session stop did not terminate RDP client");
    })
    .await
    .expect("live handoff verification timed out");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_gateway_drives_a_real_rdp_desktop() {
    if std::env::var("CRABLINK_TEST_RDP").is_err() {
        eprintln!("CRABLINK_TEST_RDP is not set; skipping desktop live RDP test");
        return;
    }
    let port = std::env::var("CRABLINK_TEST_RDP_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(33892);
    let container = std::env::var("CRABLINK_TEST_RDP_CONTAINER")
        .unwrap_or_else(|_| "crablink-rdp-shadow".into());
    let login_screen = std::env::var("CRABLINK_TEST_RDP_LOGIN_SCREEN").is_ok();
    let _ = tracing_subscriber::fmt()
        .with_env_filter("crablink_desktop=debug,ironrdp_client=debug")
        .try_init();
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(&directory.path().join("desktop.db"))
        .await
        .unwrap();
    let input = connection_input(port);
    input.validate().unwrap();
    let connection = store.create(&input, None).await.unwrap();
    let gateway = RdpGateway::start(store.clone()).await.unwrap();
    let session = gateway
        .prepare(
            connection.clone(),
            Some(Zeroizing::new("CrabLink-Test-123".into())),
        )
        .unwrap();

    tokio::time::timeout(Duration::from_secs(90), async {
        let mut request = session.url.as_str().into_client_request().unwrap();
        request
            .headers_mut()
            .insert(ORIGIN, HeaderValue::from_static("http://tauri.localhost"));
        let (mut socket, response) = connect_async(request).await.unwrap();
        assert_eq!(response.status(), 101);
        let ready = tokio::time::timeout(Duration::from_secs(5), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let Message::Text(ready) = ready else {
            panic!("local gateway did not send a ready message");
        };
        assert_eq!(
            serde_json::from_str::<Value>(&ready).unwrap()["type"],
            "ready"
        );
        send(
            &mut socket,
            Message::Text(
                serde_json::json!({
                    "type": "start",
                    "width": 1280,
                    "height": 720,
                    "scale_factor": 100,
                    "clipboard": true
                })
                .to_string()
                .into(),
            ),
        )
        .await;

        let mut connected = false;
        let mut framed = false;
        while !(connected && framed) {
            let message = tokio::time::timeout(Duration::from_secs(30), socket.next())
                .await
                .expect("timed out waiting for the local RDP session")
                .expect("local RDP websocket closed before a frame")
                .unwrap();
            match message {
                Message::Text(text) => {
                    let event: Value = serde_json::from_str(&text).unwrap();
                    match event["type"].as_str().unwrap() {
                        "certificate" => {
                            send(
                                &mut socket,
                                Message::Text(
                                    serde_json::json!({
                                        "type": "certificate_decision",
                                        "fingerprint": event["fingerprint"],
                                        "accept": true
                                    })
                                    .to_string()
                                    .into(),
                                ),
                            )
                            .await;
                        }
                        "state" if event["status"] == "connected" => connected = true,
                        "state" if event["status"] == "closed" => panic!("RDP closed: {event}"),
                        "error" => panic!("RDP error: {event}"),
                        _ => {}
                    }
                }
                Message::Binary(frame) => {
                    assert!(frame.len() > 32);
                    assert_eq!(&frame[..4], b"CRDP");
                    let payload = u32::from_le_bytes(frame[24..28].try_into().unwrap()) as usize;
                    assert_eq!(frame.len(), payload + 32);
                    framed = true;
                }
                _ => {}
            }
        }
        send(
            &mut socket,
            Message::Text(
                serde_json::json!({
                    "type": "resize",
                    "width": 1024,
                    "height": 768,
                    "scale_factor": 100
                })
                .to_string()
                .into(),
            ),
        )
        .await;
        let mut resized = false;
        while !resized {
            let message = tokio::time::timeout(Duration::from_secs(30), socket.next())
                .await
                .expect("dynamic RDP resize timed out")
                .expect("RDP websocket closed during resize")
                .unwrap();
            match message {
                Message::Text(text) => {
                    let event: Value = serde_json::from_str(&text).unwrap();
                    if event["type"] == "error" || event["status"] == "closed" {
                        panic!("RDP resize failed: {event}");
                    }
                }
                Message::Binary(frame) => {
                    assert!(frame.len() > 32);
                    let width = u16::from_le_bytes(frame[8..10].try_into().unwrap());
                    let height = u16::from_le_bytes(frame[10..12].try_into().unwrap());
                    resized = width == 1024 && height == 768;
                }
                _ => {}
            }
        }

        let trusted = store.get(&connection.id).await.unwrap().unwrap();
        assert!(trusted.server_key_fingerprint.is_some());
        assert!(trusted.last_used_at.is_some());

        let (mut socket, mut frame_reader) = socket.split();
        let (first_closed_sender, mut first_closed_receiver) = tokio::sync::mpsc::channel(1);
        let drain_task = tokio::spawn(async move {
            while let Some(message) = frame_reader.next().await {
                match message {
                    Ok(Message::Text(text)) => {
                        tracing::debug!(%text, "desktop gateway control message")
                    }
                    Ok(Message::Binary(_)) => {}
                    Ok(Message::Close(_)) => break,
                    Ok(_) => {}
                    Err(error) => {
                        tracing::debug!(%error, "desktop gateway reader stopped");
                        break;
                    }
                }
            }
            let _ = first_closed_sender.send(()).await;
        });
        if login_screen {
            for character in "CrabLink-Test-123\n".chars() {
                if character.is_ascii_uppercase() {
                    send(&mut socket, input_packet(1, 0, 0, 0, 0x2a)).await;
                    key(
                        &mut socket,
                        scancode(character.to_ascii_lowercase()).unwrap(),
                    )
                    .await;
                    send(&mut socket, input_packet(2, 0, 0, 0, 0x2a)).await;
                } else {
                    key(&mut socket, scancode(character).unwrap()).await;
                }
            }
            let mut desktop_ready = false;
            for _ in 0..30 {
                if Command::new("docker")
                    .args([
                        "exec",
                        "--user",
                        "rdptest",
                        "--env",
                        "DISPLAY=:10",
                        "--env",
                        "XAUTHORITY=/home/rdptest/.Xauthority",
                        &container,
                        "xdotool",
                        "search",
                        "--class",
                        "xterm",
                    ])
                    .output()
                    .is_ok_and(|output| output.status.success())
                {
                    desktop_ready = true;
                    break;
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            assert!(
                desktop_ready,
                "remote xterm did not start after graphical login"
            );
            let _ = Command::new("docker")
                .args([
                    "exec",
                    "--user",
                    "rdptest",
                    "--env",
                    "DISPLAY=:10",
                    "--env",
                    "XAUTHORITY=/home/rdptest/.Xauthority",
                    &container,
                    "sh",
                    "-c",
                    "xdotool search --class xterm windowactivate %1",
                ])
                .output();
            tokio::time::sleep(Duration::from_secs(1)).await;
        } else {
            tokio::time::sleep(Duration::from_millis(750)).await;
        }
        let _ = Command::new("docker")
            .args(["exec", &container, "rm", "-f", "/tmp/rdpproof"])
            .output();
        send(&mut socket, input_packet(3, 0, 160, 120, 0)).await;
        send(&mut socket, input_packet(4, 0, 160, 120, 0)).await;
        send(&mut socket, input_packet(5, 0, 160, 120, 0)).await;
        for character in "echo crablinkdesktopok > /tmp/rdpproof\n".chars() {
            if character == '>' {
                send(&mut socket, input_packet(1, 0, 0, 0, 0x2a)).await;
                key(&mut socket, 0x34).await;
                send(&mut socket, input_packet(2, 0, 0, 0, 0x2a)).await;
            } else {
                key(&mut socket, scancode(character).unwrap()).await;
            }
        }
        send(&mut socket, input_packet(7, 0, 0, 0, 0)).await;

        let mut verified = false;
        for _ in 0..45 {
            if let Ok(output) = Command::new("docker")
                .args(["exec", &container, "cat", "/tmp/rdpproof"])
                .output()
                && output.status.success()
                && String::from_utf8_lossy(&output.stdout).trim() == "crablinkdesktopok"
            {
                verified = true;
                break;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        assert!(
            verified,
            "remote xterm did not receive the desktop gateway input"
        );

        send(
            &mut socket,
            Message::Text("{\"type\":\"clipboard_text\",\"text\":\"crablinkdesktopclip\"}".into()),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(750)).await;
        let _ = Command::new("docker")
            .args(["exec", &container, "rm", "-f", "/tmp/rdpclipproof"])
            .output();
        for character in "xclip -selection clipboard -o > /tmp/rdpclipproof\n".chars() {
            if character == '>' {
                send(&mut socket, input_packet(1, 0, 0, 0, 0x2a)).await;
                key(&mut socket, 0x34).await;
                send(&mut socket, input_packet(2, 0, 0, 0, 0x2a)).await;
            } else {
                key(&mut socket, scancode(character).unwrap()).await;
            }
        }
        let mut clipboard_verified = false;
        for _ in 0..45 {
            if let Ok(output) = Command::new("docker")
                .args(["exec", &container, "cat", "/tmp/rdpclipproof"])
                .output()
                && output.status.success()
                && String::from_utf8_lossy(&output.stdout).trim() == "crablinkdesktopclip"
            {
                clipboard_verified = true;
                break;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        assert!(
            clipboard_verified,
            "remote xclip did not receive desktop clipboard text"
        );

        let second_session = gateway
            .prepare(
                trusted.clone(),
                Some(Zeroizing::new("CrabLink-Test-123".into())),
            )
            .unwrap();
        let mut second_request = second_session.url.as_str().into_client_request().unwrap();
        second_request
            .headers_mut()
            .insert(ORIGIN, HeaderValue::from_static("http://tauri.localhost"));
        let (mut second_socket, second_response) = connect_async(second_request).await.unwrap();
        assert_eq!(second_response.status(), 101);
        let second_ready = tokio::time::timeout(Duration::from_secs(5), second_socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(matches!(second_ready, Message::Text(_)));
        send(
            &mut second_socket,
            Message::Text(
                serde_json::json!({
                    "type": "start",
                    "width": 1280,
                    "height": 720,
                    "scale_factor": 100,
                    "clipboard": false
                })
                .to_string()
                .into(),
            ),
        )
        .await;
        let mut second_connected = false;
        let mut second_framed = false;
        while !(second_connected && second_framed) {
            let message = tokio::time::timeout(Duration::from_secs(30), second_socket.next())
                .await
                .expect("second RDP session timed out")
                .expect("second RDP websocket closed early")
                .unwrap();
            match message {
                Message::Text(text) => {
                    let event: Value = serde_json::from_str(&text).unwrap();
                    match event["type"].as_str().unwrap() {
                        "certificate" => panic!("trusted certificate was requested again: {event}"),
                        "state" if event["status"] == "connected" => second_connected = true,
                        "state" if event["status"] == "closed" => {
                            panic!("second RDP closed: {event}")
                        }
                        "error" => panic!("second RDP error: {event}"),
                        _ => {}
                    }
                }
                Message::Binary(frame) => {
                    assert!(frame.len() > 32);
                    assert_eq!(&frame[..4], b"CRDP");
                    second_framed = true;
                }
                _ => {}
            }
        }

        gateway.stop_connection(&connection.id);
        tokio::time::timeout(Duration::from_secs(15), first_closed_receiver.recv())
            .await
            .expect("first session did not close after connection cleanup")
            .expect("first session reader ended unexpectedly");
        tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(message) = second_socket.next().await {
                if matches!(message, Ok(Message::Close(_)) | Err(_)) {
                    return;
                }
            }
        })
        .await
        .expect("second session did not close after connection cleanup");
        drain_task.abort();
    })
    .await
    .expect("desktop live RDP verification exceeded 150 seconds");
    gateway.stop(&session.id);
}
