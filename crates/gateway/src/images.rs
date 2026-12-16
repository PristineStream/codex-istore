//! Uploaded bytes are staged by LuCI session and materialized only for the owning turn.
use crate::{
    protocol::Result,
    runtime::{string, Project},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::os::unix::fs::{fchown, OpenOptionsExt, PermissionsExt};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

pub fn hex(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
struct Upload {
    ext: &'static str,
    bytes: Vec<u8>,
    size: usize,
    expires: Instant,
}
#[derive(Default)]
pub struct Images(HashMap<String, Upload>);
#[derive(Default)]
pub struct Files(Vec<PathBuf>);
impl Drop for Files {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}
impl Files {
    pub fn inputs(&self, host: bool) -> Vec<Value> {
        if host {
            return self
                .0
                .iter()
                .map(|p| json!({"type":"localImage","path":p}))
                .collect();
        }
        self.0.iter().filter_map(|p|p.file_name()).map(|name|json!({"type":"localImage","path":format!("/uploads/{}",name.to_string_lossy())})).collect()
    }
}
pub fn sweep(dir: &str) {
    if let Ok(entries) = fs::read_dir(dir) {
        for e in entries.flatten() {
            if e.file_name()
                .to_str()
                .and_then(|s| s.split_once('.'))
                .is_some_and(|(id, ext)| hex(id) && matches!(ext, "png" | "jpg" | "webp"))
            {
                let _ = fs::remove_file(e.path());
            }
        }
    }
}
fn png(mut data: &[u8]) -> bool {
    let Some(rest) = data.strip_prefix(b"\x89PNG\r\n\x1a\n") else {
        return false;
    };
    data = rest;
    let (mut first, mut pixels) = (true, false);
    while data.len() >= 12 {
        let len = u32::from_be_bytes(data[..4].try_into().unwrap()) as usize;
        if data.len() < len + 12 {
            return false;
        }
        let kind = &data[4..8];
        if first && (kind != b"IHDR" || len != 13)
            || crc32fast::hash(&data[4..8 + len]).to_be_bytes() != data[len + 8..len + 12]
        {
            return false;
        }
        first = false;
        pixels |= kind == b"IDAT";
        if kind == b"IEND" {
            return pixels && len == 0 && data.len() == 12;
        }
        data = &data[len + 12..];
    }
    false
}
impl Images {
    pub fn prune(&mut self) {
        self.0.retain(|_, v| v.expires > Instant::now())
    }
    pub fn upload(&mut self, p: &Value) -> Result<Value> {
        self.prune();
        let (session, key) = (string(p, "session"), string(p, "upload"));
        if !hex(session) || !hex(key) {
            return Err("image");
        }
        let key = format!("{session}{key}");
        if p["size"] == "0" && p["data"] == "" {
            self.0.remove(&key);
            return Ok(json!({}));
        }
        let ext = match string(p, "type") {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/webp" => "webp",
            _ => return Err("image"),
        };
        let offset = string(p, "offset").parse::<usize>().map_err(|_| "image")?;
        let size = string(p, "size").parse::<usize>().map_err(|_| "image")?;
        let bytes = STANDARD.decode(string(p, "data")).map_err(|_| "image")?;
        if bytes.is_empty()
            || bytes.len() > 20480
            || size > 3145728
            || offset.saturating_add(bytes.len()) > size
        {
            return Err("image");
        }
        if !self.0.contains_key(&key) {
            if offset != 0
                || !match ext {
                    "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                    "jpg" => bytes.starts_with(b"\xff\xd8\xff"),
                    _ => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
                }
            {
                return Err("image");
            }
            if self.0.len() >= 4 {
                return Err("image_capacity");
            }
            self.0.insert(
                key.clone(),
                Upload {
                    ext,
                    bytes: Vec::new(),
                    size,
                    expires: Instant::now(),
                },
            );
        }
        let e = self.0.get_mut(&key).ok_or("image")?;
        if e.ext != ext || e.size != size {
            return Err("image");
        }
        if offset == e.bytes.len() {
            e.bytes.extend_from_slice(&bytes)
        } else if e.bytes.get(offset..offset + bytes.len()) != Some(bytes.as_slice()) {
            return Err("image");
        }
        if e.bytes.len() == size && ext == "png" && !png(&e.bytes) {
            self.0.remove(&key);
            return Err("image_invalid");
        }
        e.expires = Instant::now() + Duration::from_secs(300);
        Ok(json!({}))
    }
    pub fn files(&mut self, p: &Project, session: &str, ids: &[Value]) -> Result<Files> {
        self.prune();
        let mut files = Files::default();
        let mut keys = vec![];
        if ids.len() > 3 {
            return Err("image");
        }
        for value in ids {
            let id = value.as_str().filter(|s| hex(s)).ok_or("image")?;
            let key = format!("{session}{id}");
            if keys.contains(&key) {
                return Err("image");
            }
            let upload = self
                .0
                .get(&key)
                .filter(|e| e.bytes.len() == e.size)
                .ok_or("image")?;
            keys.push(key);
            let path =
                Path::new(&p.images).join(format!("{}.{}", crate::runtime::id(), upload.ext));
            let mut f = fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&path)
                .map_err(|_| "image")?;
            files.0.push(path);
            f.write_all(&upload.bytes)
                .and_then(|_| fchown(&f, None, Some(p.gid)))
                .and_then(|_| f.set_permissions(fs::Permissions::from_mode(0o640)))
                .map_err(|_| "image")?;
        }
        for key in keys {
            self.0.remove(&key);
        }
        Ok(files)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::id;
    #[test]
    fn session_scoped_chunk_retry() {
        let mut store = Images::default();
        let mut p = json!({"session":id(),"upload":id(),"size":"8","offset":"0","type":"image/jpeg","data":"/9j/"});
        store.upload(&p).unwrap();
        store.upload(&p).unwrap();
        p["offset"] = json!("3");
        p["data"] = json!("MTIzNDU=");
        let s = p["session"].clone();
        p["session"] = json!(id());
        assert_eq!(store.upload(&p), Err("image"));
        p["session"] = s;
        store.upload(&p).unwrap();
        assert_eq!(store.0.len(), 1)
    }
    #[test]
    fn corrupt_png_is_rejected() {
        assert!(!png(b"\x89PNG\r\n\x1a\n"));
    }
}
