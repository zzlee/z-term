use alacritty_terminal::index::Line;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use z_term_gui::network::{BackendClient, BackendEvent};
use z_term_gui::terminal::TerminalEngine;

struct ServerGuard {
    child: Child,
    upload_dir: PathBuf,
}

impl Drop for ServerGuard {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.upload_dir);
    }
}

fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().unwrap().port()
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

#[tokio::test]
async fn connects_to_real_node_backend_and_renders_pty_output() {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let port = free_port();
    let root = repo_root();
    let upload_dir = std::env::temp_dir().join(format!("zterm-rust-test-upload-{port}"));
    let child = Command::new("node")
        .arg(root.join("server.js"))
        .args(["--host", "127.0.0.1", "--port", &port.to_string()])
        .env("ZTERM_DAEMON", "0")
        .env("ZTERM_TMUX", "0")
        .env("ZTERM_UPLOAD_DIR", &upload_dir)
        .env_remove("ZTERM_TOKEN")
        .current_dir(&root)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn node server.js");
    let _guard = ServerGuard { child, upload_dir };

    let base_url = format!("http://127.0.0.1:{port}");
    let http = reqwest::Client::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(r) = http.get(format!("{base_url}/api/health")).send().await {
            if r.status().is_success() {
                break;
            }
        }
        assert!(Instant::now() < deadline, "server.js did not become healthy in time");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let (event_tx, mut event_rx) = mpsc::unbounded_channel();
    let client = BackendClient::new(
        tokio::runtime::Handle::current(),
        base_url,
        String::new(),
        event_tx,
        Arc::new(|| {}),
    );

    client.create_session(true, 80, 24);
    let session = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = event_rx.recv().await {
            if let BackendEvent::SessionCreated(s) = ev {
                return s;
            }
        }
        panic!("event channel closed");
    })
    .await
    .expect("session created event");

    let engine = TerminalEngine::new(80, 24, 2000, "termux", Arc::new(|| {}));
    client.ensure_term_connected(&session.id, engine.clone(), 500, Some((80, 24)));

    let init_deadline = Instant::now() + Duration::from_secs(5);
    while !engine.is_initialized() {
        assert!(Instant::now() < init_deadline, "init message not received");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    client.send_resize(&session.id, 100, 30);
    client.send_input(&session.id, "printf '%s%s\\n' 'RUST_GUI' '_OK'\n".to_string());

    let out_deadline = Instant::now() + Duration::from_secs(5);
    let mut found = false;
    while Instant::now() < out_deadline {
        for r in 0..24 {
            if engine.line_text(Line(r)).contains("RUST_GUI_OK") {
                found = true;
                break;
            }
        }
        if found {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(found, "expected RUST_GUI_OK in rendered terminal lines");

    client.upload_bytes(
        session.id.clone(),
        "hello.txt".to_string(),
        "text/plain".to_string(),
        b"rust-upload-payload".to_vec(),
    );
    let uploaded_paths = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = event_rx.recv().await {
            if let BackendEvent::UploadedPaths { session_id, paths } = ev {
                assert_eq!(session_id, session.id);
                return paths;
            }
        }
        panic!("event channel closed");
    })
    .await
    .expect("uploaded paths event");
    assert_eq!(uploaded_paths.len(), 1);
    assert_eq!(
        std::fs::read(&uploaded_paths[0]).expect("read uploaded file"),
        b"rust-upload-payload"
    );

    client.shutdown_all();
}
