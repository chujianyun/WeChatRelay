use anyhow::{anyhow, Result};

pub fn write_clipboard(text: &str) -> Result<()> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| anyhow!("无法访问系统剪贴板: {e}"))?;
    clipboard
        .set_text(text.to_string())
        .map_err(|e| anyhow!("写入系统剪贴板失败: {e}"))?;
    Ok(())
}

pub fn read_clipboard() -> Result<String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|e| anyhow!("无法访问系统剪贴板: {e}"))?;
    clipboard
        .get_text()
        .map_err(|e| anyhow!("读取系统剪贴板失败: {e}"))
}
