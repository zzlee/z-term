//! X11 forwarding relay, modelled on `ssh -X`.
//!
//! The server exposes a loopback proxy display and injects DISPLAY /
//! XAUTHORITY (with a fake MIT-MAGIC-COOKIE-1) into sessions. When a GUI
//! app connects there, the server asks this client to open a /ws/x11/<id>
//! channel. We verify the fake cookie in the X setup request, swap in the
//! real local cookie, and relay the X protocol to the local X server, so
//! the window appears on this desktop. Closing the GUI breaks the X
//! connections, exactly like ssh -X.

use futures_util::{SinkExt, StreamExt};
use std::path::PathBuf;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpStream, UnixStream};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

const AUTH_NAME: &[u8] = b"MIT-MAGIC-COOKIE-1";
const FAMILY_WILD: u16 = 0xffff;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum XTarget {
    Unix(PathBuf),
    Tcp(String, u16),
}

/// Parse a DISPLAY value into (target, display number).
/// Handles `:0`, `:0.0`, `unix/:0`, `localhost:10.0`, `host:10.0`.
pub fn parse_display(display: &str) -> Option<(XTarget, u32)> {
    let display = display.trim();
    let (host, rest) = display.rsplit_once(':')?;
    let number: u32 = rest.split('.').next()?.parse().ok()?;
    let host = host.trim().trim_end_matches('/');
    if host.is_empty() || host == "unix" {
        Some((
            XTarget::Unix(PathBuf::from(format!("/tmp/.X11-unix/X{number}"))),
            number,
        ))
    } else {
        let port = u16::try_from(6000u32 + number).ok()?;
        Some((XTarget::Tcp(host.to_string(), port), number))
    }
}

/// Find the MIT-MAGIC-COOKIE-1 for `display_number` in Xauthority file bytes.
pub fn cookie_from_xauthority(data: &[u8], display_number: u32) -> Option<Vec<u8>> {
    let mut off = 0usize;
    let mut wild: Option<Vec<u8>> = None;
    let read_u16 = |data: &[u8], off: &mut usize| -> Option<u16> {
        let bytes = data.get(*off..*off + 2)?;
        *off += 2;
        Some(u16::from_be_bytes([bytes[0], bytes[1]]))
    };
    let read_field = |data: &[u8], off: &mut usize| -> Option<Vec<u8>> {
        let len = read_u16(data, off)? as usize;
        let bytes = data.get(*off..*off + len)?;
        *off += len;
        Some(bytes.to_vec())
    };
    // Mutter's XWayland auth file stores an empty display number, so accept
    // that as a lower-priority match after exact-number entries.
    let mut empty_number: Option<Vec<u8>> = None;
    while off < data.len() {
        let family = read_u16(data, &mut off)?;
        let _address = read_field(data, &mut off)?;
        let number = read_field(data, &mut off)?;
        let name = read_field(data, &mut off)?;
        let value = read_field(data, &mut off)?;
        if name != AUTH_NAME {
            continue;
        }
        if number == display_number.to_string().as_bytes() {
            if family == FAMILY_WILD {
                wild = Some(value);
            } else {
                return Some(value);
            }
        } else if number.is_empty() && empty_number.is_none() {
            empty_number = Some(value);
        }
    }
    wild.or(empty_number)
}

/// Read the real local cookie for a display, if one exists. Local unix-socket
/// connections are often authorized by the localuser mechanism without a
/// cookie; in that case this returns None and auth is stripped instead.
pub fn read_local_cookie(display_number: u32) -> Option<Vec<u8>> {
    let path = std::env::var_os("XAUTHORITY")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".Xauthority")))?;
    let data = std::fs::read(path).ok()?;
    cookie_from_xauthority(&data, display_number)
}

/// Parse a hex-encoded cookie as sent by the server in x11Registered.
pub fn parse_cookie_hex(hex: &str) -> Option<Vec<u8>> {
    if hex.len() % 2 != 0 {
        return None;
    }
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(hex.get(i..i + 2)?, 16).ok())
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupError {
    /// Not enough bytes yet; wait for more.
    NeedMore,
    /// Malformed setup request, or the fake cookie did not match.
    Invalid,
}

fn padded(len: usize) -> usize {
    (len + 3) & !3
}

/// Verify the X setup request at the start of `buf` carries the fake cookie,
/// and rewrite it with the real local cookie (or no auth when `real` is
/// None). Returns the rewritten setup packet and how many bytes of `buf`
/// it consumed; any remaining bytes are regular X protocol traffic.
pub fn rewrite_setup(
    buf: &[u8],
    fake_cookie: &[u8],
    real_cookie: Option<&[u8]>,
) -> Result<(Vec<u8>, usize), SetupError> {
    if buf.len() < 12 {
        return Err(SetupError::NeedMore);
    }
    let little_endian = match buf[0] {
        b'l' => true,
        b'B' => false,
        _ => return Err(SetupError::Invalid),
    };
    let read_u16 = |off: usize| -> usize {
        if little_endian {
            u16::from_le_bytes([buf[off], buf[off + 1]]) as usize
        } else {
            u16::from_be_bytes([buf[off], buf[off + 1]]) as usize
        }
    };
    let name_len = read_u16(6);
    let data_len = read_u16(8);
    let total = 12 + padded(name_len) + padded(data_len);
    if buf.len() < total {
        return Err(SetupError::NeedMore);
    }
    let name = &buf[12..12 + name_len];
    let data_start = 12 + padded(name_len);
    let data = &buf[data_start..data_start + data_len];
    if name != AUTH_NAME || data != fake_cookie {
        return Err(SetupError::Invalid);
    }

    let (new_name, new_data): (&[u8], &[u8]) = match real_cookie {
        Some(cookie) => (AUTH_NAME, cookie),
        None => (&[], &[]),
    };
    let mut out = Vec::with_capacity(12 + padded(new_name.len()) + padded(new_data.len()));
    out.extend_from_slice(&buf[..12]);
    let write_u16 = |out: &mut Vec<u8>, off: usize, value: usize| {
        let bytes = if little_endian {
            (value as u16).to_le_bytes()
        } else {
            (value as u16).to_be_bytes()
        };
        out[off] = bytes[0];
        out[off + 1] = bytes[1];
    };
    write_u16(&mut out, 6, new_name.len());
    write_u16(&mut out, 8, new_data.len());
    out.extend_from_slice(new_name);
    out.resize(12 + padded(new_name.len()), 0);
    out.extend_from_slice(new_data);
    out.resize(12 + padded(new_name.len()) + padded(new_data.len()), 0);
    Ok((out, total))
}

/// Relay one forwarded X connection: WebSocket channel <-> local X server.
pub async fn relay_channel(ws_url: String, fake_cookie: Vec<u8>) {
    if let Err(err) = relay_channel_inner(ws_url, fake_cookie).await {
        eprintln!("[x11] relay ended: {err}");
    }
}

async fn relay_channel_inner(
    ws_url: String,
    fake_cookie: Vec<u8>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let display = std::env::var("DISPLAY").unwrap_or_default();
    let (target, display_number) =
        parse_display(&display).ok_or_else(|| format!("unparseable DISPLAY {display:?}"))?;
    let real_cookie = read_local_cookie(display_number);

    let (ws, _) = connect_async(&ws_url).await?;
    match target {
        XTarget::Unix(path) => {
            let stream = UnixStream::connect(&path).await?;
            relay(ws, stream, &fake_cookie, real_cookie.as_deref()).await
        }
        XTarget::Tcp(host, port) => {
            let stream = TcpStream::connect((host.as_str(), port)).await?;
            relay(ws, stream, &fake_cookie, real_cookie.as_deref()).await
        }
    }
}

async fn relay<S>(
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    mut x: S,
    fake_cookie: &[u8],
    real_cookie: Option<&[u8]>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (mut ws_write, mut ws_read) = ws.split();

    // First: accumulate the X setup request, verify + swap the cookie.
    let mut pending: Vec<u8> = Vec::new();
    let rest = loop {
        match rewrite_setup(&pending, fake_cookie, real_cookie) {
            Ok((setup, consumed)) => {
                x.write_all(&setup).await?;
                break pending[consumed..].to_vec();
            }
            Err(SetupError::Invalid) => {
                return Err("X setup rejected: fake cookie mismatch".into());
            }
            Err(SetupError::NeedMore) => match ws_read.next().await {
                Some(Ok(Message::Binary(data))) => pending.extend_from_slice(&data),
                Some(Ok(Message::Ping(data))) => {
                    ws_write.send(Message::Pong(data)).await?;
                }
                _ => return Err("channel closed during X setup".into()),
            },
        }
        if pending.len() > 64 * 1024 {
            return Err("X setup request too large".into());
        }
    };
    if !rest.is_empty() {
        x.write_all(&rest).await?;
    }

    // Then: raw bidirectional relay.
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        tokio::select! {
            inbound = ws_read.next() => {
                match inbound {
                    Some(Ok(Message::Binary(data))) => x.write_all(&data).await?,
                    Some(Ok(Message::Ping(data))) => {
                        ws_write.send(Message::Pong(data)).await?;
                    }
                    _ => break,
                }
            }
            read = x.read(&mut buf) => {
                match read {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        ws_write
                            .send(Message::Binary(buf[..n].to_vec().into()))
                            .await?;
                    }
                }
            }
        }
    }
    let _ = ws_write.close().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_packet(cookie: &[u8]) -> Vec<u8> {
        let mut pkt = vec![b'l', 0];
        pkt.extend_from_slice(&11u16.to_le_bytes());
        pkt.extend_from_slice(&0u16.to_le_bytes());
        pkt.extend_from_slice(&(AUTH_NAME.len() as u16).to_le_bytes());
        pkt.extend_from_slice(&(cookie.len() as u16).to_le_bytes());
        pkt.extend_from_slice(&[0, 0]);
        pkt.extend_from_slice(AUTH_NAME);
        pkt.resize(12 + padded(AUTH_NAME.len()), 0);
        pkt.extend_from_slice(cookie);
        pkt.resize(12 + padded(AUTH_NAME.len()) + padded(cookie.len()), 0);
        pkt
    }

    #[test]
    fn parses_display_values() {
        assert_eq!(
            parse_display(":0"),
            Some((XTarget::Unix(PathBuf::from("/tmp/.X11-unix/X0")), 0))
        );
        assert_eq!(
            parse_display("unix/:1.0"),
            Some((XTarget::Unix(PathBuf::from("/tmp/.X11-unix/X1")), 1))
        );
        assert_eq!(
            parse_display("localhost:10.0"),
            Some((XTarget::Tcp("localhost".into(), 6010), 10))
        );
        assert_eq!(parse_display(""), None);
        assert_eq!(parse_display("nonsense"), None);
    }

    #[test]
    fn rewrites_setup_cookie() {
        let fake = [0xaa; 16];
        let real = [0xbb; 16];
        let mut pkt = setup_packet(&fake);
        pkt.extend_from_slice(b"trailing");
        let (out, consumed) = rewrite_setup(&pkt, &fake, Some(&real)).unwrap();
        assert_eq!(consumed, pkt.len() - b"trailing".len());
        // Rewritten packet verifies against the real cookie.
        let (_, consumed2) = rewrite_setup(&out, &real, None).unwrap();
        assert_eq!(consumed2, out.len());

        // No real cookie: auth is stripped.
        let (stripped, _) = rewrite_setup(&pkt, &fake, None).unwrap();
        assert_eq!(stripped.len(), 12);
        assert_eq!(&stripped[6..10], &[0, 0, 0, 0]);

        // Wrong fake cookie is rejected; short buffer needs more.
        assert_eq!(
            rewrite_setup(&pkt, &[0xcc; 16], Some(&real)),
            Err(SetupError::Invalid)
        );
        assert_eq!(
            rewrite_setup(&pkt[..8], &fake, Some(&real)),
            Err(SetupError::NeedMore)
        );
    }

    #[test]
    fn finds_cookie_in_xauthority() {
        let entry = |family: u16, number: &str, cookie: &[u8]| {
            let mut buf = Vec::new();
            let field = |buf: &mut Vec<u8>, data: &[u8]| {
                buf.extend_from_slice(&(data.len() as u16).to_be_bytes());
                buf.extend_from_slice(data);
            };
            buf.extend_from_slice(&family.to_be_bytes());
            field(&mut buf, b"");
            field(&mut buf, number.as_bytes());
            field(&mut buf, AUTH_NAME);
            field(&mut buf, cookie);
            buf
        };
        let mut data = entry(FAMILY_WILD, "0", &[1; 16]);
        data.extend_from_slice(&entry(256, "0", &[2; 16]));
        data.extend_from_slice(&entry(256, "1", &[3; 16]));
        // Exact (non-wild) entry wins over wild for the same display.
        assert_eq!(cookie_from_xauthority(&data, 0), Some(vec![2; 16]));
        assert_eq!(cookie_from_xauthority(&data, 1), Some(vec![3; 16]));
        assert_eq!(cookie_from_xauthority(&data, 2), None);
        // Mutter XWayland auth files use an empty display number.
        let mutter = entry(256, "", &[4; 16]);
        assert_eq!(cookie_from_xauthority(&mutter, 0), Some(vec![4; 16]));
        // An exact-number entry still wins over an empty-number one.
        let mut both = entry(256, "", &[4; 16]);
        both.extend_from_slice(&entry(FAMILY_WILD, "0", &[1; 16]));
        assert_eq!(cookie_from_xauthority(&both, 0), Some(vec![1; 16]));
    }
}
