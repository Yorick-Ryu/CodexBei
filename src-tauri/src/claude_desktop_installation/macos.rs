use crate::config::Result;
use serde_json::{json, Value};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Command,
};

const BINARY: &str = "claude.app/Contents/MacOS/claude";
const REQUIREMENT: &str = r#"anchor apple generic and identifier "com.anthropic.claude-code" and certificate leaf[subject.OU] = "Q6L2SF6YDW""#;

#[derive(Debug, PartialEq)]
pub(super) enum Cache {
    Unknown,
    Ready,
    Missing,
    Local { version: String, build: String },
}

pub(super) fn support() -> Result<PathBuf> {
    dirs::home_dir()
        .map(|home| home.join("Library/Application Support"))
        .ok_or_else(|| "无法定位用户目录。".into())
}

fn is_hash(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn valid_cache(path: &Path, build: &str) -> bool {
    let marker = path.join(".verified");
    is_hash(build, 12)
        && !path.is_symlink()
        && !path.join("claude.app").is_symlink()
        && marker
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() <= 66)
        && fs::read_to_string(marker)
            .is_ok_and(|s| is_hash(s.trim(), 64) && s.trim().starts_with(build))
        && path
            .join(BINARY)
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() != 0 && m.permissions().mode() & 0o111 != 0)
}

fn latest_version(root: &Path) -> Option<String> {
    fs::read_dir(root)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            if !entry.file_type().ok()?.is_dir() {
                return None;
            }
            let version = entry.file_name().into_string().ok()?;
            Some((crate::versions::app_parts(&version)?, version))
        })
        .max()
        .map(|(_, version)| version)
}

// Before the first 3p launch there may be no download or version directory.
// Seed only a single unambiguous desktop build, preserving its original path.
// Claude decides whether that cached build is usable for the current session.
fn candidate(base: &Path, version: String, requested: Option<String>) -> Cache {
    let source = base.join("Claude/claude-code").join(&version);
    let build = if let Some(build) = requested {
        build
    } else {
        let mut builds = fs::read_dir(&source)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                valid_cache(&entry.path(), &name).then_some(name)
            });
        let Some(build) = builds.next() else {
            return Cache::Missing;
        };
        if builds.next().is_some() {
            return Cache::Missing;
        }
        build
    };
    let target = base
        .join("Claude-3p/claude-code")
        .join(&version)
        .join(&build);
    if valid_cache(&target, &build) {
        return Cache::Ready;
    }
    if target.symlink_metadata().is_err() && valid_cache(&source.join(&build), &build) {
        Cache::Local { version, build }
    } else {
        Cache::Missing
    }
}

pub(super) fn inspect(base: &Path) -> Cache {
    let root = base.join("Claude-3p/claude-code");
    let Some(version) = latest_version(&root) else {
        let Some(version) = latest_version(&base.join("Claude/claude-code")) else {
            return Cache::Unknown;
        };
        return match candidate(base, version, None) {
            Cache::Missing => Cache::Unknown,
            other => other,
        };
    };
    let Ok(entries) = fs::read_dir(root.join(&version)) else {
        return Cache::Unknown;
    };
    let mut partial = None;
    let mut ready = false;
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if let Some(build) = name
            .strip_prefix("download.")
            .and_then(|s| s.strip_suffix(".zst.partial"))
            .filter(|s| is_hash(s, 12))
        {
            if !entry.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let candidate = (
                entry.metadata().and_then(|m| m.modified()).ok(),
                build.to_owned(),
            );
            if partial.as_ref().is_none_or(|old| &candidate > old) {
                partial = Some(candidate);
            }
        } else if valid_cache(&entry.path(), &name) {
            ready = true;
        }
    }
    match partial {
        Some((_, build)) => candidate(base, version, Some(build)),
        None if ready => Cache::Ready,
        None => candidate(base, version, None),
    }
}

fn verify(app: &Path, version: &str) -> Result<()> {
    let signed = Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict"])
        .arg(format!("-R={REQUIREMENT}"))
        .arg(app)
        .output()
        .is_ok_and(|out| out.status.success());
    if !signed {
        return Err("本机 Claude Code 组件未通过 Anthropic 签名校验。".into());
    }
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x86_64"
    };
    let compatible = Command::new("/usr/bin/file")
        .arg("-b")
        .arg(app.join("Contents/MacOS/claude"))
        .output()
        .is_ok_and(|out| {
            out.status.success() && String::from_utf8_lossy(&out.stdout).contains(arch)
        });
    if !compatible {
        return Err("本机 Claude Code 组件与当前 Mac 架构不匹配。".into());
    }
    let correct_version = Command::new("/usr/libexec/PlistBuddy")
        .args(["-c", "Print :CFBundleShortVersionString"])
        .arg(app.join("Contents/Info.plist"))
        .output()
        .is_ok_and(|out| {
            out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == version
        });
    if !correct_version {
        return Err("本机 Claude Code 组件版本不匹配。".into());
    }
    Ok(())
}

pub(super) fn repair(base: &Path) -> Result<Value> {
    let plan = inspect(base);
    let Cache::Local {
        ref version,
        ref build,
    } = plan
    else {
        return Err("未找到匹配的本机组件，或 Claude 已完成下载。请重新检测。".into());
    };
    let source = base.join("Claude/claude-code").join(version).join(build);
    let parent = base.join("Claude-3p/claude-code").join(version);
    let target = parent.join(build);
    for path in [
        base.join("Claude-3p"),
        base.join("Claude-3p/claude-code"),
        parent.clone(),
    ] {
        if path.is_symlink() {
            return Err("组件目标目录为符号链接，已停止自动复制。".into());
        }
    }
    verify(&source.join("claude.app"), version)?;
    fs::create_dir_all(&parent).map_err(|_| "无法创建 Claude Code 组件目录。")?;
    let stage = tempfile::Builder::new()
        .prefix(".codexbei-")
        .tempdir_in(&parent)
        .map_err(|_| "无法创建临时组件目录，请检查目录权限。")?;
    let app = stage.path().join("claude.app");
    // Copy only the signed bundle and its existing marker. Never copy profile data.
    let copied = Command::new("/usr/bin/ditto")
        .arg(source.join("claude.app"))
        .arg(&app)
        .output()
        .is_ok_and(|out| out.status.success());
    if !copied {
        return Err("无法复制 Claude Code 组件，请检查磁盘空间和权限。".into());
    }
    fs::copy(source.join(".verified"), stage.path().join(".verified"))
        .map_err(|_| "无法复制组件校验标记。")?;
    verify(&app, version)?;
    if !valid_cache(stage.path(), build) || inspect(base) != plan {
        return Err("组件状态已变化，请重新检测。".into());
    }
    fs::rename(stage.path(), &target)
        .map_err(|_| "无法安装本机组件，请退出 Claude 后重新检测。")?;
    Ok(json!({"repaired": true, "version": version, "targets": [target]}))
}

#[cfg(test)]
mod tests {
    use super::*;
    const VERSION: &str = "2.1.345";
    const BUILD: &str = "e2e7c90ab5e3";

    fn fixture(base: &Path, profile: &str, version: &str, build: &str) -> PathBuf {
        let dir = base
            .join(profile)
            .join("claude-code")
            .join(version)
            .join(build);
        let binary = dir.join(BINARY);
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        fs::write(&binary, b"unsigned fixture").unwrap();
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(dir.join(".verified"), format!("{build}{}", "a".repeat(52))).unwrap();
        dir
    }

    fn partial(base: &Path) -> PathBuf {
        let dir = base.join("Claude-3p/claude-code").join(VERSION);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("download.{BUILD}.zst.partial"));
        fs::write(&file, b"incomplete").unwrap();
        file
    }

    #[test]
    fn fresh_install_waits_for_the_first_complete_desktop_build() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        assert_eq!(inspect(base), Cache::Unknown);
        let src = fixture(base, "Claude", VERSION, BUILD);
        assert_eq!(
            inspect(base),
            Cache::Local {
                version: VERSION.into(),
                build: BUILD.into()
            }
        );
        fs::write(src.join(".verified"), "b".repeat(64)).unwrap();
        assert_eq!(inspect(base), Cache::Unknown);
        assert!(!base.join("Claude-3p").exists());
    }

    #[test]
    fn partial_requires_the_exact_build_and_never_overwrites_existing_data() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let download = partial(base);
        fixture(base, "Claude-3p", "2.1.99", BUILD);
        fixture(base, "Claude", VERSION, "bbbbbbbbbbbb");
        assert_eq!(inspect(base), Cache::Missing);
        fixture(base, "Claude", VERSION, BUILD);
        assert!(matches!(inspect(base), Cache::Local { .. }));
        assert!(repair(base).unwrap_err().contains("签名"));
        let target = download.parent().unwrap().join(BUILD);
        assert!(!target.exists());
        assert_eq!(fs::read(&download).unwrap(), b"incomplete");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("existing"), b"keep").unwrap();
        assert_eq!(inspect(base), Cache::Missing);
        assert!(repair(base).is_err());
        assert_eq!(fs::read(target.join("existing")).unwrap(), b"keep");
        fixture(base, "Claude-3p", VERSION, BUILD);
        assert_eq!(inspect(base), Cache::Ready);
    }

    #[test]
    fn ambiguous_builds_are_not_guessed_without_a_partial() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        fixture(base, "Claude", VERSION, BUILD);
        fixture(base, "Claude", VERSION, "bbbbbbbbbbbb");
        assert_eq!(inspect(base), Cache::Unknown);
    }

    #[test]
    #[ignore = "requires a real signed 2.1.345 arm64 Claude cache fixture"]
    fn signed_bundle_is_copied_once_into_an_isolated_profile() {
        let src = PathBuf::from(std::env::var_os("CODEXBEI_TEST_CLAUDE_CACHE").unwrap());
        for has_partial in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let base = dir.path();
            std::os::unix::fs::symlink(src.join("Claude"), base.join("Claude")).unwrap();
            let download = has_partial.then(|| partial(base));
            let result = repair(base).unwrap();
            assert_eq!(result["version"], VERSION);
            assert_eq!(inspect(base), Cache::Ready);
            if let Some(file) = download {
                assert!(file.exists());
            }
            assert!(repair(base).is_err());
            let dest = base.join("Claude-3p/claude-code").join(VERSION).join(BUILD);
            assert_eq!(fs::read_dir(dest).unwrap().count(), 2);
        }
    }
}
