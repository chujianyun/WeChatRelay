use anyhow::{anyhow, Result};
use std::io::Read;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

pub const DEFAULT_OCR_TIMEOUT: Duration = Duration::from_secs(15);

/// Cross-platform offline OCR using OS-native engines:
/// - macOS: Apple Vision Framework (`VNRecognizeTextRequest`, zh-Hans + en-US)
/// - Windows: WinRT `Windows.Media.Ocr.OcrEngine` via PowerShell
pub fn recognize_image_text(image_path: &Path) -> Result<String> {
    recognize_image_text_with_cancel(image_path, DEFAULT_OCR_TIMEOUT, None)
}

pub fn recognize_image_text_with_cancel(
    image_path: &Path,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<String> {
    if let Some(flag) = cancel {
        if flag.load(Ordering::Relaxed) {
            return Err(anyhow!("已取消离线 OCR 识别"));
        }
    }
    if !image_path.exists() {
        return Err(anyhow!("图片文件不存在: {}", image_path.display()));
    }

    #[cfg(target_os = "macos")]
    {
        recognize_macos_vision(image_path, timeout, cancel)
    }

    #[cfg(target_os = "windows")]
    {
        recognize_windows_ocr(image_path, timeout, cancel)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (timeout, cancel);
        Err(anyhow!("当前平台暂未内置离线 OCR 引擎"))
    }
}

pub(crate) fn run_command_with_timeout(
    mut cmd: Command,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<Output> {
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;

    let stdout_handle = child.stdout.take().map(|mut pipe| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|mut pipe| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });

    let start = Instant::now();
    let status = loop {
        if let Some(flag) = cancel {
            if flag.load(Ordering::Relaxed) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(anyhow!("已取消离线 OCR 识别"));
            }
        }
        match child.try_wait()? {
            Some(status) => break status,
            None => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(anyhow!(
                        "离线 OCR 超时（单张超过 {} 秒），已中止该图片识别",
                        timeout.as_secs()
                    ));
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

#[cfg(target_os = "macos")]
fn recognize_macos_vision(
    image_path: &Path,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<String> {
    // Prefer bundled compiled helper if available beside the executable
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let helper = dir.join("wechat-relay-vision-ocr");
            if helper.exists() {
                let mut cmd = Command::new(helper);
                cmd.arg(image_path);
                let output = run_command_with_timeout(cmd, timeout, cancel)?;
                if output.status.success() {
                    return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
                }
            }
        }
    }

    // Fallback to inline swift script calling Apple Vision directly
    let script = r#"
import Foundation
import Vision
import AppKit

guard CommandLine.arguments.count > 1 else { exit(1) }
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let image = NSImage(contentsOf: url),
      let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fputs("Failed to load image\n", stderr)
    exit(2)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = ["zh-Hans", "en-US"]

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
try handler.perform([request])

let lines = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
print(lines.joined(separator: "\n"))
"#;

    let mut cmd = Command::new("swift");
    cmd.arg("-e").arg(script).arg("--").arg(image_path);
    let output = run_command_with_timeout(cmd, timeout, cancel)?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!("macOS Vision OCR 失败: {}", err.trim()));
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(target_os = "windows")]
fn recognize_windows_ocr(
    image_path: &Path,
    timeout: Duration,
    cancel: Option<&AtomicBool>,
) -> Result<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let ps_script = r#"
param([string]$Path)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]

function Await($WinRtTask, $ResultType) {
    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
    foreach ($tag in @('zh-Hans-CN', 'zh-CN', 'en-US')) {
        $lang = [Windows.Globalization.Language]::new($tag)
        if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) {
            $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
            if ($null -ne $engine) { break }
        }
    }
}
if ($null -eq $engine) {
    [Console]::Error.WriteLine('当前 Windows 系统未安装可用的离线 OCR 语言包（请安装中文或英文语言包）')
    exit 3
}
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
Write-Output $result.Text
"#;

    let mut cmd = Command::new("powershell");
    cmd.creation_flags(CREATE_NO_WINDOW).args([
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        ps_script,
        "-Path",
        &image_path.to_string_lossy(),
    ]);
    let output = run_command_with_timeout(cmd, timeout, cancel)?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!("Windows OCR 失败: {}", err.trim()));
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}
