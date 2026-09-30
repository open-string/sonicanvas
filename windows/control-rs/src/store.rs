// SPDX-License-Identifier: MIT
// 配置持久化：原子写 + 单实例文件锁。移植自 windows/control/ConfigStore.cs。
use crate::j;
use crate::model::ModelError;
use serde_json::Value;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub struct ConfigStore {
    file: PathBuf,
    // 持有独占锁文件句柄直到进程退出。
    _ownership: fs::File,
}

impl ConfigStore {
    pub fn new(home: &Path) -> io::Result<ConfigStore> {
        fs::create_dir_all(home)?;
        let file = home.join("config.json");
        let lock_path = home.join("control.lock");
        #[cfg(windows)]
        let ownership = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .write(true)
                .create(true)
                .share_mode(0) // FILE_SHARE_NONE：独占
                .open(&lock_path)?
        };
        #[cfg(not(windows))]
        let ownership = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)?;
        Ok(ConfigStore {
            file,
            _ownership: ownership,
        })
    }

    pub fn load(&self) -> Result<Option<Value>, ModelError> {
        if !self.file.exists() {
            return Ok(None);
        }
        let text = fs::read_to_string(&self.file)
            .map_err(|e| ModelError(format!("配置文件读取失败：{}；{}", self.file.display(), e)))?;
        match serde_json::from_str::<Value>(&text) {
            Ok(v @ Value::Object(_)) => Ok(Some(v)),
            Ok(_) => Err(ModelError("expected an object".into())),
            Err(e) => {
                let backup = self.file.with_file_name(format!(
                    "config.json.corrupt.{}.{}",
                    j::stamp_now(),
                    j::rand_hex(6)
                ));
                let _ = fs::copy(&self.file, &backup);
                Err(ModelError(format!(
                    "配置文件损坏：{}；原文件保留，备份：{}；{}",
                    self.file.display(),
                    backup.display(),
                    e
                )))
            }
        }
    }

    pub fn save(&self, state: &Value) -> Result<(), ModelError> {
        let temp = self.file.with_file_name(format!(
            "config.json.{}.{}.tmp",
            j::rand_hex(8),
            j::rand_hex(4)
        ));
        let result = (|| -> Result<(), ModelError> {
            let bytes = serde_json::to_vec_pretty(state)
                .map_err(|e| ModelError(format!("config serialize failed: {}", e)))?;
            fs::write(&temp, &bytes)
                .map_err(|e| ModelError(format!("config write failed: {}", e)))?;
            fs::rename(&temp, &self.file)
                .map_err(|e| ModelError(format!("config replace failed: {}", e)))?;
            Ok(())
        })();
        let _ = fs::remove_file(&temp);
        result
    }
}
