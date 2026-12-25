#[cfg(unix)]
mod unix_e2e {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use tempfile::TempDir;
    use wechat_relay_core::{
        check_cli_status_with_env, install_cli_to_path_with_env, CliEnvContext, CliInstallState,
    };

    fn make_fake_cli(dir: &Path) -> PathBuf {
        fs::create_dir_all(dir).unwrap();
        let bin = dir.join("wechat-relay");
        fs::write(&bin, "#!/bin/sh\necho 'wechat-relay 0.3.0-e2e'\n").unwrap();
        let mut perms = fs::metadata(&bin).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&bin, perms).unwrap();
        bin
    }

    #[test]
    fn e2e_isolated_home_install_makes_wechat_relay_callable_in_fresh_zsh() {
        if !Path::new("/bin/zsh").exists() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let bundled = make_fake_cli(&tmp.path().join("bundle"));

        let minimal_path = vec![
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            PathBuf::from("/usr/sbin"),
            PathBuf::from("/sbin"),
        ];

        let ctx = CliEnvContext {
            home_dir: Some(home.clone()),
            process_path: minimal_path.clone(),
            login_shell_path: minimal_path,
            shell_path: Some("/bin/zsh".to_string()),
            bundled_cli_path: Some(bundled),
            system_bin_dirs: vec![],
            windows_registry_path: vec![],
        };

        let status = install_cli_to_path_with_env(&ctx).unwrap();
        assert!(
            status.in_path,
            "install_cli_to_path_with_env returned in_path=false: {status:?}"
        );
        assert_eq!(status.state, CliInstallState::ConfiguredPendingShell);

        // Spawn a brand-new interactive login zsh with minimal GUI PATH and isolated HOME
        let out = Command::new("/bin/zsh")
            .env_clear()
            .env("HOME", &home)
            .env("USER", "testuser")
            .env("SHELL", "/bin/zsh")
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            .args(["-ilc", "command -v wechat-relay && wechat-relay --version"])
            .output()
            .expect("failed to launch /bin/zsh");

        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            out.status.success(),
            "fresh zsh could not execute wechat-relay.\nstdout: {stdout}\nstderr: {stderr}"
        );
        assert!(
            stdout.contains(".local/bin/wechat-relay"),
            "expected resolved path in stdout, got: {stdout}"
        );
        assert!(
            stdout.contains("wechat-relay 0.3.0-e2e"),
            "expected version output in stdout, got: {stdout}"
        );

        // Re-check status under the same minimal GUI PATH (simulating next app launch)
        let recheck = check_cli_status_with_env(&ctx);
        assert!(
            recheck.in_path,
            "re-check under minimal GUI PATH must recognize configured ~/.zshrc: {recheck:?}"
        );
        assert_eq!(recheck.state, CliInstallState::Ready);
    }

    #[test]
    fn e2e_probe_login_shell_path_reads_zprofile_under_minimal_gui_path() {
        if !Path::new("/bin/zsh").exists() {
            return;
        }
        let tmp = TempDir::new().unwrap();
        let home = tmp.path().join("home");
        let custom_bin = tmp.path().join("custom_brew_bin");
        fs::create_dir_all(&home).unwrap();
        let cli_bin = make_fake_cli(&custom_bin);
        fs::write(
            home.join(".zprofile"),
            format!("export PATH=\"{}:$PATH\"\n", custom_bin.display()),
        )
        .unwrap();

        let probed = wechat_relay_core::skill::probe_login_shell_path(Some("/bin/zsh"), Some(&home));
        assert!(
            probed.iter().any(|p| p == &custom_bin),
            "probe_login_shell_path should pick up ~/.zprofile PATH, got: {probed:?}"
        );

        let ctx = CliEnvContext {
            home_dir: Some(home),
            process_path: vec![PathBuf::from("/usr/bin"), PathBuf::from("/bin")],
            login_shell_path: probed,
            shell_path: Some("/bin/zsh".to_string()),
            bundled_cli_path: Some(cli_bin.clone()),
            system_bin_dirs: vec![custom_bin],
            windows_registry_path: vec![],
        };
        let status = check_cli_status_with_env(&ctx);
        assert!(status.in_path);
        assert_eq!(status.state, CliInstallState::Ready);
        assert_eq!(
            status.resolved_path.as_deref(),
            Some(cli_bin.to_string_lossy().as_ref())
        );
    }
}
