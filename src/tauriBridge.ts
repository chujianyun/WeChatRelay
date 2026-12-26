import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import type {
  AppSettings,
  BatchSummary,
  ChatBatch,
  CliInstallStatus,
  ClipboardRestoreResult,
  ImportOutcome,
  MergeOutcome,
  OutputFormat,
  RelayEffectPayload,
  RelayFeedbackEffect,
  RestoreResult,
  ShareExtensionStatus,
  SkillStatusReport,
  UpdateStatus,
} from "./types";
import { isTauriRuntime } from "./utils/platform";

function isPreviewMockEnabled(): boolean {
  if (isTauriRuntime) return false;
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).get("preview") === "1";
}

function makeSampleSvgDataUrl(title: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="520" height="300" viewBox="0 0 520 300">
    <rect width="520" height="300" fill="#f7f7f8"/>
    <rect x="28" y="24" width="464" height="252" rx="10" fill="#ffffff" stroke="#e4e4e7"/>
    <rect x="48" y="48" width="180" height="16" rx="4" fill="${accent}" fill-opacity="0.88"/>
    <text x="48" y="96" font-family="-apple-system, PingFang SC, sans-serif" font-size="16" font-weight="600" fill="#111112">${title}</text>
    <rect x="48" y="118" width="400" height="12" rx="4" fill="#e4e4e7"/>
    <rect x="48" y="142" width="340" height="12" rx="4" fill="#e4e4e7"/>
    <rect x="48" y="166" width="380" height="12" rx="4" fill="#e4e4e7"/>
    <rect x="48" y="206" width="140" height="28" rx="6" fill="${accent}" fill-opacity="0.14"/>
    <text x="64" y="225" font-family="-apple-system, PingFang SC, sans-serif" font-size="12" font-weight="600" fill="${accent}">本地离线预览图</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

// Lazy-initialized in-memory preview store (only active when ?preview=1 outside Tauri)
let mockState: {
  settings: AppSettings;
  batches: ChatBatch[];
  emptyMode: boolean;
  cliStatus: CliInstallStatus;
  cliSimulateReadonlyError: boolean;
} | null = null;

function buildMockCliMeta(shell: string) {
  switch (shell) {
    case "bash":
      return {
        shell_name: "bash",
        rc_file_path: "/Users/liuwangyang/.bash_profile",
        manual_command: `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bash_profile && source ~/.bash_profile`,
        reload_command: "source ~/.bash_profile",
      };
    case "fish":
      return {
        shell_name: "fish",
        rc_file_path: "/Users/liuwangyang/.config/fish/config.fish",
        manual_command: `fish_add_path -m "$HOME/.local/bin"`,
        reload_command: "source ~/.config/fish/config.fish",
      };
    case "powershell":
      return {
        shell_name: "powershell",
        rc_file_path: null,
        manual_command: "请将 %USERPROFILE%\\.local\\bin 加入用户环境变量 Path 后重新打开终端",
        reload_command: null,
      };
    default:
      return {
        shell_name: "zsh",
        rc_file_path: "/Users/liuwangyang/.zshrc",
        manual_command: `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`,
        reload_command: "source ~/.zshrc",
      };
  }
}

function buildInitialMockCliStatus(params: URLSearchParams): {
  status: CliInstallStatus;
  readonlyError: boolean;
} {
  const cliStateParam = params.get("cliState") ?? "ready";
  const shellParam = params.get("shell") ?? "zsh";
  const meta = buildMockCliMeta(shellParam);
  const localBin = "/Users/liuwangyang/.local/bin/wechat-relay";
  const brewBin = "/opt/homebrew/bin/wechat-relay";
  const bundled = "/Applications/WeChatRelay.app/Contents/MacOS/wechat-relay";

  if (cliStateParam === "not_installed") {
    return {
      readonlyError: false,
      status: {
        in_path: false,
        state: "not_installed",
        resolved_path: null,
        bundled_path: bundled,
        installed_path: null,
        local_bin_in_path: false,
        path_hint: meta.manual_command,
        shell_name: meta.shell_name,
        rc_file_path: meta.rc_file_path,
        install_strategy: null,
        manual_command: meta.manual_command,
        reload_command: meta.reload_command,
        error_message: null,
      },
    };
  }
  if (cliStateParam === "installed_not_in_path") {
    return {
      readonlyError: false,
      status: {
        in_path: false,
        state: "installed_not_in_path",
        resolved_path: null,
        bundled_path: bundled,
        installed_path: localBin,
        local_bin_in_path: false,
        path_hint: meta.manual_command,
        shell_name: meta.shell_name,
        rc_file_path: meta.rc_file_path,
        install_strategy: null,
        manual_command: meta.manual_command,
        reload_command: meta.reload_command,
        error_message: null,
      },
    };
  }
  if (cliStateParam === "error") {
    return {
      readonlyError: true,
      status: {
        in_path: false,
        state: "installed_not_in_path",
        resolved_path: null,
        bundled_path: bundled,
        installed_path: localBin,
        local_bin_in_path: false,
        path_hint: meta.manual_command,
        shell_name: meta.shell_name,
        rc_file_path: meta.rc_file_path,
        install_strategy: "local_bin_only",
        manual_command: meta.manual_command,
        reload_command: meta.reload_command,
        error_message: `CLI 已安装，但无法自动写入 ${meta.rc_file_path ? meta.rc_file_path.replace(/^\/Users\/[^/]+/, "~") : "Shell 配置文件"}（Permission denied），请复制下方命令手动配置`,
      },
    };
  }
  if (cliStateParam === "configured_pending_shell") {
    return {
      readonlyError: false,
      status: {
        in_path: true,
        state: "configured_pending_shell",
        resolved_path: localBin,
        bundled_path: bundled,
        installed_path: localBin,
        local_bin_in_path: true,
        path_hint: null,
        shell_name: meta.shell_name,
        rc_file_path: meta.rc_file_path,
        install_strategy: "shell_rc_updated",
        manual_command: null,
        reload_command: meta.reload_command,
        error_message: null,
      },
    };
  }
  if (cliStateParam === "bundled_missing") {
    return {
      readonlyError: false,
      status: {
        in_path: false,
        state: "bundled_missing",
        resolved_path: null,
        bundled_path: null,
        installed_path: null,
        local_bin_in_path: false,
        path_hint: null,
        shell_name: meta.shell_name,
        rc_file_path: meta.rc_file_path,
        install_strategy: null,
        manual_command: null,
        reload_command: meta.reload_command,
        error_message: null,
      },
    };
  }
  return {
    readonlyError: false,
    status: {
      in_path: true,
      state: "ready",
      resolved_path: brewBin,
      bundled_path: bundled,
      installed_path: brewBin,
      local_bin_in_path: true,
      path_hint: null,
      shell_name: meta.shell_name,
      rc_file_path: meta.rc_file_path,
      install_strategy: "existing_path_dir",
      manual_command: null,
      reload_command: meta.reload_command,
      error_message: null,
    },
  };
}

function getMockState() {
  if (mockState) return mockState;
  const now = Date.now();
  const params =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search)
      : new URLSearchParams();
  const emptyMode = params.get("empty") === "1";
  const themeParam = params.get("theme");
  const initialTheme: AppSettings["theme"] =
    themeParam === "dark" || themeParam === "light" || themeParam === "system"
      ? themeParam
      : "light";
  const cliInit = buildInitialMockCliStatus(params);

  const b0: ChatBatch = {
    id: "preview-nested",
    title: "微信聊天 · 1798287262-4D9B6F-Zip归档",
    created_at: new Date(now - 60 * 1000).toISOString(),
    source_dir: "/mock/batches/20261226-122015-edbdd486/files",
    raw_text: "",
    redacted: false,
    include_ocr: false,
    messages: [
      {
        id: "nm1",
        speaker: "何世勇",
        timestamp: "2026年12月26日 18:58",
        content: "[图片] 微信图片_202612261858_1.jpg",
        selected: true,
        is_noise: false,
        depth: 0,
        parent_id: null,
      },
      {
        id: "nm2",
        speaker: "何世勇",
        timestamp: "2026年12月26日 18:58",
        content: "[聊天记录]",
        selected: true,
        is_noise: false,
        depth: 0,
        parent_id: null,
      },
      {
        id: "nm3",
        speaker: "弘兆客服10-15669580955",
        timestamp: "2026年12月25日 18:57",
        content:
          "客户名称：彩城\n处理等级：1+\n问题说明：AI扫描生成的染色收货单，数据对应的字段不对，麻烦看下",
        selected: true,
        is_noise: false,
        depth: 1,
        parent_id: "nm2",
      },
      {
        id: "nm4",
        speaker: "弘兆客服10-15669580955",
        timestamp: "2026年12月25日 18:57",
        content: "[图片] 微信图片_202612251857_2.jpg",
        selected: true,
        is_noise: false,
        depth: 1,
        parent_id: "nm2",
      },
      {
        id: "nm4b",
        speaker: "弘兆客服10-15669580955",
        timestamp: "2026年12月25日 18:58",
        content: "[聊天记录]",
        selected: true,
        is_noise: false,
        depth: 1,
        parent_id: "nm2",
      },
      {
        id: "nm4c",
        speaker: "彩城厂务-陈工",
        timestamp: "2026年12月25日 18:40",
        content: "字段映射异常补充：\n缸号被填到了备注栏\n克重与缩水率两列串位，请优先看下",
        selected: true,
        is_noise: false,
        depth: 2,
        parent_id: "nm4b",
      },
      {
        id: "nm5",
        speaker: "悟鸣",
        timestamp: "2026年12月26日 18:59",
        content: "都提供哈",
        selected: true,
        is_noise: false,
        depth: 0,
        parent_id: null,
      },
      {
        id: "nm6",
        speaker: "何世勇",
        timestamp: "2026年12月26日 19:00",
        content: "[文件] 华川染色收货单_王嘉睿.rar",
        selected: true,
        is_noise: false,
        depth: 0,
        parent_id: null,
      },
      {
        id: "nm7",
        speaker: "何世勇",
        timestamp: "2026年12月26日 19:01",
        content: "[文件] 刘宁涛染色_周慧.rar",
        selected: true,
        is_noise: false,
        depth: 0,
        parent_id: null,
      },
      {
        id: "nm8",
        speaker: "何世勇",
        timestamp: "2026年12月26日 19:01",
        content: "[文件] 万利染厂_周慧.rar",
        selected: true,
        is_noise: false,
        depth: 0,
        parent_id: null,
      },
      {
        id: "nm9",
        speaker: "何世勇",
        timestamp: "2026年12月26日 19:01",
        content: "[文件] 彩城染色_陈航飞.rar",
        selected: true,
        is_noise: false,
        depth: 0,
        parent_id: null,
      },
      {
        id: "nm10",
        speaker: "何世勇",
        timestamp: "2026年12月26日 19:01",
        content: "[文件] 海川染色-朱小豪.zip",
        selected: true,
        is_noise: false,
        depth: 0,
        parent_id: null,
      },
      {
        id: "nm11",
        speaker: "何世勇",
        timestamp: "2026年12月26日 19:01",
        content: "[文件] 晶鑫染色_宗乾昊.rar",
        selected: true,
        is_noise: false,
        depth: 0,
        parent_id: null,
      },
      {
        id: "nm12",
        speaker: "何世勇",
        timestamp: "2026年12月26日 19:01",
        content: "[文件] 吴华染色-朱小豪.zip",
        selected: true,
        is_noise: false,
        depth: 0,
        parent_id: null,
      },
    ],
    attachments: [
      {
        id: "na1",
        file_name: "微信图片_202612261858_1.jpg",
        path: "/mock/微信图片_202612261858_1.jpg",
        kind: "image",
        ocr_text: null,
        selected: true,
      },
      {
        id: "na2",
        file_name: "微信图片_202612251857_2.jpg",
        path: "/mock/微信图片_202612251857_2.jpg",
        kind: "image",
        ocr_text: null,
        selected: true,
      },
      {
        id: "na3",
        file_name: "刘宁涛染色_周慧.rar",
        path: "/mock/刘宁涛染色_周慧.rar",
        kind: "file",
        ocr_text: null,
        selected: true,
      },
      {
        id: "na4",
        file_name: "万利染厂_周慧.rar",
        path: "/mock/万利染厂_周慧.rar",
        kind: "file",
        ocr_text: null,
        selected: true,
      },
      {
        id: "na5",
        file_name: "晶鑫染色_宗乾昊.rar",
        path: "/mock/晶鑫染色_宗乾昊.rar",
        kind: "file",
        ocr_text: null,
        selected: true,
      },
    ],
    missing_attachments: [
      "华川染色收货单_王嘉睿.rar",
      "彩城染色_陈航飞.rar",
      "海川染色-朱小豪.zip",
      "吴华染色-朱小豪.zip",
    ],
    redaction_map: [
      { placeholder: "[人物A]", original: "何世勇", category: "speaker", excluded: false, hit_count: 9 },
      { placeholder: "[人物B]", original: "弘兆客服10-15669580955", category: "speaker", excluded: false, hit_count: 3 },
      { placeholder: "[人物C]", original: "彩城厂务-陈工", category: "speaker", excluded: false, hit_count: 1 },
      { placeholder: "[人物D]", original: "悟鸣", category: "speaker", excluded: false, hit_count: 1 },
    ],
  };

  const b1: ChatBatch = {
    id: "preview-b1",
    title: "客户A 报价与合同讨论群",
    created_at: new Date(now - 2 * 60 * 1000).toISOString(),
    source_dir: null,
    raw_text: "",
    redacted: true,
    include_ocr: true,
    messages: [
      {
        id: "m1",
        speaker: "陈明",
        timestamp: "12:31",
        content: "大家好，星辰科技这边的年度合作报价我刚整理好了。",
        selected: true,
        is_noise: false,
      },
      {
        id: "m2",
        speaker: "林婉",
        timestamp: "12:32",
        content: "收到",
        selected: false,
        is_noise: true,
      },
      {
        id: "m3",
        speaker: "周杰",
        timestamp: "12:33",
        content: "[动画表情]",
        selected: false,
        is_noise: true,
      },
      {
        id: "m4",
        speaker: "陈明",
        timestamp: "12:34",
        content: "核心诉求是把首期报价控制在 18.5万元 以内，验收后 15 个工作日付款。",
        selected: true,
        is_noise: false,
      },
      {
        id: "m5",
        speaker: "赵凯",
        timestamp: "12:36",
        content: "没问题，星辰科技法务联系人是王涛，手机号 13800138999，合同模板今天发他。",
        selected: true,
        is_noise: false,
      },
      {
        id: "m6",
        speaker: "孙悦",
        timestamp: "12:38",
        content: "提醒一下，部署方案里需要保留「代号白泽」模块，别写漏了。",
        selected: true,
        is_noise: false,
      },
      {
        id: "m7",
        speaker: "吴峰",
        timestamp: "12:39",
        content: "我把报价单截图发群里了，大家核对一下明细。",
        selected: true,
        is_noise: false,
      },
      {
        id: "m8",
        speaker: "郑敏",
        timestamp: "12:41",
        content: "确认无误，下午 3 点前可以定稿发出。",
        selected: true,
        is_noise: false,
      },
    ],
    attachments: [
      {
        id: "att1",
        file_name: "报价明细截图_v2.png",
        path: "/mock/报价明细截图_v2.png",
        kind: "image",
        ocr_text:
          "客户：星辰科技\n总价：18.5万元（含税 6%）\n对接人：王涛 13800138999\n备注：含代号白泽定制接口",
        selected: true,
      },
      {
        id: "att2",
        file_name: "排期甘特图.png",
        path: "/mock/排期甘特图.png",
        kind: "image",
        ocr_text: "Phase 1 交付：12月28日\nPhase 2 验收：1月15日",
        selected: true,
      },
    ],
    redaction_map: [
      { placeholder: "[人物A]", original: "陈明", category: "person", excluded: false, hit_count: 2 },
      { placeholder: "[人物B]", original: "王涛", category: "person", excluded: false, hit_count: 2 },
      { placeholder: "[机构1]", original: "星辰科技", category: "org", excluded: false, hit_count: 3 },
      { placeholder: "[金额1]", original: "18.5万元", category: "amount", excluded: false, hit_count: 2 },
      { placeholder: "[手机1]", original: "13800138999", category: "phone", excluded: false, hit_count: 2 },
    ],
  };

  const b2: ChatBatch = {
    id: "preview-b2",
    title: "客户A 报价与合同讨论群（续）",
    created_at: new Date(now - 4 * 60 * 1000).toISOString(),
    source_dir: null,
    raw_text: "",
    redacted: true,
    include_ocr: false,
    messages: [
      {
        id: "m21",
        speaker: "陈明",
        timestamp: "12:20",
        content: "前面讨论的 SLA 响应时间要求是 2 小时内。",
        selected: true,
        is_noise: false,
      },
      {
        id: "m22",
        speaker: "林婉",
        timestamp: "12:24",
        content: "好的，已记入补充协议。",
        selected: true,
        is_noise: false,
      },
    ],
    attachments: [],
    redaction_map: [
      { placeholder: "[人物A]", original: "陈明", category: "person", excluded: false, hit_count: 1 },
      { placeholder: "[人物C]", original: "林婉", category: "person", excluded: false, hit_count: 1 },
    ],
  };

  const b3: ChatBatch = {
    id: "preview-b3",
    title: "研发周会 · Tauri 更新机制",
    created_at: new Date(now - 26 * 3600 * 1000).toISOString(),
    source_dir: null,
    raw_text: "",
    redacted: false,
    include_ocr: false,
    messages: [
      {
        id: "m31",
        speaker: "李明",
        timestamp: "19:10",
        content: "这周把应用内自动更新的签名校验接通了，不再跳浏览器下载。",
        selected: true,
        is_noise: false,
      },
      {
        id: "m32",
        speaker: "周杰",
        timestamp: "19:14",
        content: "赞！顺便把 Windows 的快捷键文案也同步修掉。",
        selected: true,
        is_noise: false,
      },
    ],
    attachments: [],
    redaction_map: [],
  };

  mockState = {
    emptyMode,
    settings: {
      auto_copy_markdown: true,
      auto_redact_on_import: true,
      auto_ocr_images: true,
      popup_on_import: false,
      default_format: "markdown",
      redact_speakers: true,
      custom_redact_terms: ["代号白泽"],
      auto_install_skill: true,
      auto_check_updates: true,
      history_retention_days: 30,
      close_to_tray: true,
      theme: initialTheme,
      relay_feedback_effect: "quantum_portal",
      relay_feedback_sound: true,
    },
    batches: emptyMode ? [] : [b0, b1, b2, b3],
    cliStatus: cliInit.status,
    cliSimulateReadonlyError: cliInit.readonlyError,
  };
  return mockState;
}

function mockApplyRedact(text: string, batch: ChatBatch): string {
  if (!batch.redacted) return text;
  let out = text;
  const active = batch.redaction_map
    .filter((e) => !e.excluded)
    .sort((a, b) => b.original.length - a.original.length);
  for (const e of active) {
    out = out.split(e.original).join(e.placeholder);
  }
  return out;
}

function mockRender(batch: ChatBatch, fmt: OutputFormat): [string, number] {
  const selMsgs = batch.messages.filter((m) => m.selected);
  const selAtts = batch.attachments.filter((a) => a.selected);
  const missing = batch.missing_attachments ?? [];
  const title = mockApplyRedact(batch.title, batch);
  let out = "";
  if (fmt === "markdown") {
    const parts: string[] = [];
    parts.push(
      `# ${title}（2026-12-26 20:20）\n\n> 消息数：${selMsgs.length} 条｜附件：${selAtts.length} 个｜状态：${batch.redacted ? "已脱敏" : "原文"}`
    );
    if (selMsgs.length > 0) {
      parts.push(
        selMsgs
          .map((m) => {
            const rawBlock = `**${mockApplyRedact(m.speaker ?? "消息", batch)}** \`${m.timestamp ?? ""}\`\n${mockApplyRedact(m.content, batch)}`;
            const depth = m.depth ?? 0;
            if (depth > 0) {
              const prefix = "> ".repeat(depth);
              return rawBlock
                .split("\n")
                .map((ln) => `${prefix}${ln}`)
                .join("\n");
            }
            return rawBlock;
          })
          .join("\n\n")
      );
    }
    const ocrs = selAtts.filter((a) => a.kind === "image" && a.ocr_text);
    if (batch.include_ocr && ocrs.length > 0) {
      parts.push(
        `### 图片文字识别（OCR）\n\n` +
          ocrs
            .map(
              (a) =>
                `> **[图片 OCR · ${mockApplyRedact(a.file_name, batch)}]**\n> ${mockApplyRedact(a.ocr_text ?? "", batch).replace(/\n/g, "\n> ")}`
            )
            .join("\n\n")
      );
    }
    if (selAtts.length > 0) {
      parts.push(
        `---\n\n### 附件（本地路径）\n` +
          selAtts
            .map(
              (a) =>
                `- [${a.kind === "image" ? "图片" : "文件"}] \`~/Library/Application Support/WeChatRelay/${mockApplyRedact(a.file_name, batch)}\``
            )
            .join("\n")
      );
    }
    if (missing.length > 0) {
      parts.push(
        `### 微信未导出附件提醒（${missing.length} 个）\n` +
          missing
            .map((name) => `- \`${mockApplyRedact(name, batch)}\`（微信未随转发打包，需先在微信内下载后重转）`)
            .join("\n")
      );
    }
    out = parts.join("\n\n");
  } else if (fmt === "xml") {
    const lines = [
      `<wechat_context title="${title}" redacted="${batch.redacted}">`,
      `  <messages>`,
      ...selMsgs.map((m) => {
        const depth = m.depth ?? 0;
        const pad = "  ".repeat(depth);
        const depthAttr = depth > 0 ? ` depth="${depth}"` : "";
        const parentAttr = m.parent_id ? ` parent_id="${m.parent_id}"` : "";
        const kindAttr = m.content.trim() === "[聊天记录]" ? ` kind="chat_record"` : "";
        return `    ${pad}<message speaker="${mockApplyRedact(m.speaker ?? "", batch)}" time="${m.timestamp ?? ""}"${depthAttr}${parentAttr}${kindAttr}>${mockApplyRedact(m.content, batch)}</message>`;
      }),
      `  </messages>`,
    ];
    if (missing.length > 0) {
      lines.push(`  <missing_attachments count="${missing.length}" reason="not_in_wechat_export">`);
      for (const name of missing) {
        lines.push(`    <missing_file name="${mockApplyRedact(name, batch)}" />`);
      }
      lines.push(`  </missing_attachments>`);
    }
    lines.push(`</wechat_context>`);
    out = lines.join("\n");
  } else {
    const parts = selMsgs.map((m) => {
      const rawLine = `${mockApplyRedact(m.speaker ?? "", batch)} ${m.timestamp ?? ""}\n${mockApplyRedact(m.content, batch)}`;
      const depth = m.depth ?? 0;
      if (depth > 0) {
        const prefix = `${"  ".repeat(depth)}| `;
        return rawLine
          .split("\n")
          .map((ln) => `${prefix}${ln}`)
          .join("\n");
      }
      return rawLine;
    });
    out = parts.join("\n\n");
    if (missing.length > 0) {
      out += `\n\n微信未导出附件提醒（${missing.length} 个）：\n${missing.map((n) => `- ${mockApplyRedact(n, batch)}`).join("\n")}`;
    }
  }
  const tokens = Math.max(40, Math.round(out.length * 0.65));
  return [out, tokens];
}

function mockOutcome(batch: ChatBatch): ImportOutcome {
  const [rendered, tokens] = mockRender(batch, "markdown");
  return {
    batch: structuredClone(batch),
    rendered_output: rendered,
    copied_to_clipboard: true,
    summary_line: `已同步（约 ${tokens} tokens · ${batch.redacted ? "已脱敏" : "原文"}）`,
    estimated_tokens: tokens,
  };
}

async function mockInvoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const st = getMockState();
  switch (cmd) {
    case "get_settings":
      return structuredClone(st.settings) as T;
    case "save_settings":
      st.settings = { ...st.settings, ...(args.settings as AppSettings) };
      return undefined as T;
    case "set_window_theme":
      st.settings.theme = args.theme as AppSettings["theme"];
      return undefined as T;
    case "list_batches": {
      const limit = Number(args.limit ?? 30);
      const list: BatchSummary[] = st.batches.slice(0, limit).map((b) => {
        const [r, tok] = mockRender(b, "markdown");
        return {
          id: b.id,
          title: b.title,
          created_at: b.created_at,
          message_count: b.messages.length,
          selected_count: b.messages.filter((m) => m.selected).length,
          attachment_count: b.attachments.length,
          selected_attachment_count: b.attachments.filter((a) => a.selected).length,
          redacted: b.redacted,
          char_count: r.length,
          estimated_tokens: tok,
        };
      });
      return list as T;
    }
    case "count_batches":
      return st.batches.length as T;
    case "get_batch": {
      const b = st.batches.find((x) => x.id === args.batchId);
      if (!b) throw new Error("未找到批次");
      return structuredClone(b) as T;
    }
    case "render_output": {
      const b = st.batches.find((x) => x.id === args.batchId);
      if (!b) throw new Error("未找到批次");
      return mockRender(b, (args.format as OutputFormat) ?? "markdown") as T;
    }
    case "copy_rendered": {
      const b = st.batches.find((x) => x.id === args.batchId);
      if (!b) throw new Error("未找到批次");
      const [r] = mockRender(b, (args.format as OutputFormat) ?? "markdown");
      return r as T;
    }
    case "copy_text":
      return undefined as T;
    case "read_attachment_preview": {
      const p = String(args.path ?? "");
      if (p.includes("甘特图")) {
        return makeSampleSvgDataUrl("排期甘特图（Phase 1 / Phase 2）", "#16a34a") as T;
      }
      return makeSampleSvgDataUrl("星辰科技 · 报价明细截图 v2", "#2563eb") as T;
    }
    case "set_redacted": {
      const b = st.batches.find((x) => x.id === args.batchId)!;
      b.redacted = Boolean(args.redacted);
      return mockOutcome(b) as T;
    }
    case "toggle_redaction_entry": {
      const b = st.batches.find((x) => x.id === args.batchId)!;
      const e = b.redaction_map.find((x) => x.placeholder === args.placeholder);
      if (e) e.excluded = Boolean(args.excluded);
      return mockOutcome(b) as T;
    }
    case "add_custom_redact_term": {
      const term = String(args.term ?? "").trim();
      if (term && !st.settings.custom_redact_terms.includes(term)) {
        st.settings.custom_redact_terms.push(term);
      }
      const b = st.batches.find((x) => x.id === args.batchId);
      if (!b) return null as T;
      if (!b.redaction_map.some((e) => e.original === term)) {
        const idx = b.redaction_map.filter((e) => e.placeholder.startsWith("[词条")).length + 1;
        b.redaction_map.push({
          placeholder: `[词条${idx}]`,
          original: term,
          category: "custom",
          excluded: false,
          hit_count: 1,
        });
      }
      b.redacted = true;
      return mockOutcome(b) as T;
    }
    case "set_message_selected": {
      const b = st.batches.find((x) => x.id === args.batchId)!;
      const m = b.messages.find((x) => x.id === args.messageId);
      if (m) m.selected = Boolean(args.selected);
      return mockOutcome(b) as T;
    }
    case "set_messages_selected_bulk": {
      const b = st.batches.find((x) => x.id === args.batchId)!;
      const updates = (args.updates as [string, boolean][]) ?? [];
      const map = new Map(updates);
      for (const m of b.messages) {
        if (map.has(m.id)) m.selected = Boolean(map.get(m.id));
      }
      return mockOutcome(b) as T;
    }
    case "set_attachment_selected": {
      const b = st.batches.find((x) => x.id === args.batchId)!;
      const a = b.attachments.find((x) => x.id === args.attachmentId);
      if (a) a.selected = Boolean(args.selected);
      return mockOutcome(b) as T;
    }
    case "set_attachments_selected_bulk": {
      const b = st.batches.find((x) => x.id === args.batchId)!;
      for (const a of b.attachments) a.selected = Boolean(args.selected);
      return mockOutcome(b) as T;
    }
    case "rename_batch": {
      const b = st.batches.find((x) => x.id === args.batchId)!;
      b.title = String(args.newTitle ?? b.title);
      return structuredClone(b) as T;
    }
    case "delete_batch": {
      st.batches = st.batches.filter((x) => x.id !== args.batchId);
      return undefined as T;
    }
    case "merge_batches_detailed":
    case "merge_batches_multi": {
      const ids: string[] =
        cmd === "merge_batches_multi"
          ? ((args.batchIds as string[]) ?? [])
          : [String(args.targetId), String(args.sourceId)];
      const picked = st.batches.filter((b) => ids.includes(b.id));
      if (picked.length < 2) throw new Error("请至少选择 2 个批次");
      const target = picked[0];
      for (let i = 1; i < picked.length; i++) {
        target.messages = [...picked[i].messages, ...target.messages];
        st.batches = st.batches.filter((x) => x.id !== picked[i].id);
      }
      const res: MergeOutcome = {
        outcome: mockOutcome(target),
        deduplicated_count: 0,
        reordered: true,
      };
      return res as T;
    }
    case "restore_clipboard": {
      const b = st.batches.find((x) => x.id === args.batchId) ?? st.batches[0];
      const res: ClipboardRestoreResult = {
        batch_id: b?.id ?? "",
        batch_title: b?.title ?? "",
        restored_text: "已与陈明沟通，星辰科技接受 18.5万元 报价。",
        replaced_count: 3,
        remaining_placeholders: [],
      };
      return res as T;
    }
    case "restore_text_detailed": {
      const b = st.batches.find((x) => x.id === args.batchId)!;
      let text = String(args.text ?? "");
      let count = 0;
      for (const e of b.redaction_map) {
        if (text.includes(e.placeholder)) {
          text = text.split(e.placeholder).join(e.original);
          count++;
        }
      }
      const res: RestoreResult = {
        restored_text: text,
        replaced_count: count,
        remaining_placeholders: [],
      };
      return res as T;
    }
    case "check_cli_status": {
      return structuredClone(st.cliStatus) as T;
    }
    case "install_cli_to_path": {
      if (st.cliStatus.state === "bundled_missing") {
        throw new Error(
          "未找到内置 wechat-relay 可执行文件，请先将 WeChatRelay.app 拖入「应用程序」目录"
        );
      }
      if (st.cliSimulateReadonlyError) {
        return structuredClone(st.cliStatus) as T;
      }
      const meta = buildMockCliMeta(st.cliStatus.shell_name ?? "zsh");
      const localBin = "/Users/liuwangyang/.local/bin/wechat-relay";
      if (st.cliStatus.state === "ready") {
        return structuredClone(st.cliStatus) as T;
      }
      st.cliStatus = {
        in_path: true,
        state: "configured_pending_shell",
        resolved_path: localBin,
        bundled_path: "/Applications/WeChatRelay.app/Contents/MacOS/wechat-relay",
        installed_path: localBin,
        local_bin_in_path: true,
        path_hint: null,
        shell_name: meta.shell_name,
        rc_file_path: meta.rc_file_path,
        install_strategy:
          meta.shell_name === "powershell" ? "windows_user_path" : "shell_rc_updated",
        manual_command: null,
        reload_command: meta.reload_command,
        error_message: null,
      };
      return structuredClone(st.cliStatus) as T;
    }
    case "check_share_extension_status": {
      const res: ShareExtensionStatus = {
        supported: true,
        appex_bundled: true,
        registered: true,
        enabled: true,
        state: "enabled",
        plugin_path:
          "/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex",
        detail:
          "已在 macOS 共享菜单中启用，可在微信「合并转发 → 其他应用 → 选择电脑中的应用」直接选择 WeChatRelay。",
      };
      return res as T;
    }
    case "enable_share_extension": {
      const res: ShareExtensionStatus = {
        supported: true,
        appex_bundled: true,
        registered: true,
        enabled: true,
        state: "enabled",
        plugin_path:
          "/Applications/WeChatRelay.app/Contents/PlugIns/WeChatRelayShareExtension.appex",
        detail:
          "已在 macOS 共享菜单中启用，可在微信「合并转发 → 其他应用 → 选择电脑中的应用」直接选择 WeChatRelay。",
      };
      return res as T;
    }
    case "open_share_extension_settings":
      return undefined as T;
    case "check_skill_status": {
      const res: SkillStatusReport = {
        current_version: "0.3.1",
        files: [
          {
            path: "/Users/wuming/.agents/skills/wechat-relay/SKILL.md",
            installed: true,
            version: "0.3.1",
            user_modified: false,
          },
        ],
      };
      return res as T;
    }
    case "get_update_status":
      return { kind: "idle" } as UpdateStatus as T;
    case "preview_relay_effect": {
      const b = st.batches[0];
      const chosenEffect =
        (args.effect as RelayFeedbackEffect | undefined) ?? st.settings.relay_feedback_effect;
      const chosenSound =
        (args.sound as boolean | undefined) ?? st.settings.relay_feedback_sound;
      const msgCount = b ? b.messages.filter((m) => m.selected).length || b.messages.length : 18;
      const redCount = b ? b.redaction_map.filter((e) => !e.excluded).length : 5;
      const payload: RelayEffectPayload = {
        id: Date.now() + Math.floor(Math.random() * 1000),
        effect: chosenEffect,
        sound: chosenSound,
        message_count: msgCount,
        estimated_tokens: b ? Math.max(120, b.messages.length * 155) : 1240,
        redacted: b ? b.redacted : true,
        redacted_count: b && b.redacted ? redCount : 0,
        title: b ? b.title : "示例预览 · 客户沟通群",
        summary_line:
          b && b.redacted
            ? `已脱敏 ${redCount} 处 · 约 ${Math.max(120, b.messages.length * 155)} tokens`
            : `已整理 ${msgCount} 条 · 可直接 ⌘V`,
        is_preview: true,
      };
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("wr-preview-relay-effect", { detail: payload }));
      }
      return undefined as T;
    }
    case "take_pending_relay_effect":
      return null as T;
    case "hide_relay_effect_overlay":
    case "open_workbench_from_overlay":
      return undefined as T;
    case "pick_import_files":
      return [] as T;
    default:
      return undefined as T;
  }
}

export async function invokeCmd<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (isPreviewMockEnabled()) {
    return mockInvoke<T>(cmd, args);
  }
  return tauriInvoke<T>(cmd, args);
}

export async function listenEvent<T>(
  event: string,
  handler: (event: { payload: T }) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime) {
    return () => {};
  }
  return tauriListen<T>(event, handler);
}

export async function listenDragDrop(
  handler: (event: { payload: { type: string; paths?: string[] } }) => void
): Promise<UnlistenFn> {
  if (!isTauriRuntime) {
    return () => {};
  }
  return getCurrentWebview().onDragDropEvent(handler as never);
}
