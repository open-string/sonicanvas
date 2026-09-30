// SPDX-License-Identifier: MIT
// 守护进程日志：{home}/logs/daemon-yyyyMMdd-HHmmss.log 追加。
use crate::j;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;

pub struct Logger {
    file: Mutex<fs::File>,
}

impl Logger {
    pub fn create(home: &Path) -> std::io::Result<Logger> {
        let dir = home.join("logs");
        fs::create_dir_all(&dir)?;
        let path = dir.join(format!("daemon-{}.log", j::stamp_now()));
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        Ok(Logger {
            file: Mutex::new(file),
        })
    }

    pub fn log(&self, level: &str, message: &str) {
        if let Ok(mut file) = self.file.lock() {
            let _ = writeln!(file, "{} {}\t{}", j::iso_now(), level, message);
            let _ = file.flush();
        }
    }

    pub fn info(&self, message: &str) {
        self.log("INFO", message);
    }

    pub fn error(&self, message: &str) {
        self.log("ERROR", message);
    }
}
