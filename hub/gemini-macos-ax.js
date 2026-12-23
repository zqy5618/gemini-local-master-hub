#!/usr/bin/env osascript -l JavaScript
/**
 * gemini-macos-ax.js
 * Native macOS Accessibility (AXUIElement) bridge for ask-gemini-mcp targeting Gemini.app.
 * Executed via: /usr/bin/osascript -l JavaScript hub/gemini-macos-ax.js <locate|inspect|new_chat|inject> [appName]
 * For "inject", prompt text is read as UTF-8 from stdin to avoid argv length limits and shell escaping.
 */

ObjC.import("Cocoa");
ObjC.import("ApplicationServices");

var STOP_RE = /^(?:停止回答|停止生成|停止回應|Stop(?:\s+response)?)$/i;
var EDIT_RE = /(?:为 Gemini 输入提示|Enter a prompt(?: for Gemini)?|Ask Gemini|為 Gemini 輸入提示|輸入提示)/i;
var SEND_RE = /^(?:发送|傳送|Send(?:\s+message)?)$/i;
var NEW_CHAT_RE = /^(?:发起新对话|新对话|發起新對話|New chat)$/i;
var APPROVAL_RE = /^(?:允许一次|允许|允許一次|允許|Allow once|Allow)$/i;

var KNOWN_BUNDLE_IDS = [
  "com.google.Gemini",
  "com.google.gemini.desktop",
  "com.google.GeminiDesktop",
  "com.google.chrome.app.gemini"
];

function safeStr(v) {
  try {
    if (v === null || v === undefined) return "";
    return String(v);
  } catch (e) {
    return "";
  }
}

function readStdinUtf8() {
  try {
    var handle = $.NSFileHandle.fileHandleWithStandardInput;
    var data = handle.readDataToEndOfFile;
    if (!data || data.length === 0) return "";
    var nsStr = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding);
    return ObjC.unwrap(nsStr) || "";
  } catch (e) {
    return "";
  }
}

function isProcessTrusted() {
  try {
    return Boolean($.AXIsProcessTrusted());
  } catch (e) {
    return false;
  }
}

function findGeminiProcess(preferredApp) {
  var se = Application("System Events");
  var procs = se.applicationProcesses();
  var targetLower = safeStr(preferredApp || "Gemini").trim().toLowerCase();

  for (var i = 0; i < procs.length; i++) {
    var p = procs[i];
    var name = "";
    var bundleId = "";
    try { name = safeStr(p.name()); } catch (e) {}
    try { bundleId = safeStr(p.bundleIdentifier()); } catch (e) {}
    var nameLower = name.toLowerCase();
    var bundleLower = bundleId.toLowerCase();

    if (
      nameLower === targetLower ||
      nameLower === "gemini" ||
      KNOWN_BUNDLE_IDS.some(function (id) { return id.toLowerCase() === bundleLower; })
    ) {
      return { proc: p, name: name || "Gemini", bundleId: bundleId, pid: Number(p.unixId()) };
    }
  }
  return null;
}

function getMainWindow(proc) {
  var wins = [];
  try { wins = proc.windows(); } catch (e) { wins = []; }
  if (!wins || wins.length === 0) return null;
  for (var i = 0; i < wins.length; i++) {
    var w = wins[i];
    try {
      var subrole = safeStr(w.attributes.byName("AXSubrole").value());
      if (subrole === "AXStandardWindow") return { win: w, index: i + 1 };
    } catch (e) {}
  }
  return { win: wins[0], index: 1 };
}

function isWindowMinimized(win) {
  try {
    return Boolean(win.attributes.byName("AXMinimized").value());
  } catch (e) {
    return false;
  }
}

function readElementMeta(el) {
  var role = "";
  var title = "";
  var desc = "";
  var help = "";
  var enabled = true;
  try { role = safeStr(el.role()); } catch (e) {}
  try { title = safeStr(el.title()); } catch (e) {}
  try { desc = safeStr(el.description()); } catch (e) {}
  try { help = safeStr(el.help()); } catch (e) {}
  try {
    var enAttr = el.attributes.byName("AXEnabled").value();
    if (enAttr !== null && enAttr !== undefined) enabled = Boolean(enAttr);
  } catch (e) {}
  var label = title || desc || help || "";
  return { role: role, title: title, desc: desc, help: help, label: label, enabled: enabled };
}

function scanWindowControls(win) {
  var maxNodes = 800;
  var maxDepth = 14;
  var visited = 0;
  var result = {
    stopEl: null,
    editEl: null,
    fallbackEditEl: null,
    sendEl: null,
    newChatEl: null,
    awaitingApproval: false,
    lines: []
  };

  var queue = [{ el: win, depth: 0 }];
  while (queue.length > 0 && visited < maxNodes) {
    var cur = queue.shift();
    visited++;
    var meta = readElementMeta(cur.el);
    var role = meta.role;
    var label = meta.label.trim();

    if (label) {
      result.lines.push("[" + visited + "] " + role + ' "' + label.replace(/"/g, "'") + '"' + (meta.enabled ? "" : " enabled=false"));
    }

    if (role === "AXButton" || role === "AXLink") {
      if (!result.stopEl && STOP_RE.test(label) && meta.enabled) {
        result.stopEl = { el: cur.el, token: "ax:" + visited, label: label };
      }
      if (!result.sendEl && SEND_RE.test(label) && meta.enabled) {
        result.sendEl = { el: cur.el, token: "ax:" + visited, label: label };
      }
      if (!result.newChatEl && NEW_CHAT_RE.test(label) && meta.enabled) {
        result.newChatEl = { el: cur.el, token: "ax:" + visited, label: label };
      }
      if (APPROVAL_RE.test(label) && meta.enabled) {
        result.awaitingApproval = true;
      }
    } else if (role === "AXTextArea" || role === "AXTextField") {
      if (meta.enabled) {
        if (!result.editEl && EDIT_RE.test(label)) {
          result.editEl = { el: cur.el, token: "ax:" + visited, label: label };
        } else if (!result.fallbackEditEl) {
          result.fallbackEditEl = { el: cur.el, token: "ax:" + visited, label: label };
        }
      }
    }

    if (cur.depth < maxDepth) {
      try {
        var children = cur.el.uiElements();
        if (children && children.length) {
          for (var i = 0; i < children.length && visited + queue.length < maxNodes; i++) {
            queue.push({ el: children[i], depth: cur.depth + 1 });
          }
        }
      } catch (e) {}
    }
  }

  if (!result.editEl && result.fallbackEditEl) {
    result.editEl = result.fallbackEditEl;
  }
  return result;
}

function pressElement(el) {
  try {
    el.actions.byName("AXPress").perform();
    return true;
  } catch (e) {
    try {
      el.click();
      return true;
    } catch (e2) {
      return false;
    }
  }
}

function setElementValue(el, text) {
  try {
    el.attributes.byName("AXValue").value = text;
    return true;
  } catch (e) {
    try {
      el.value = text;
      return true;
    } catch (e2) {
      return false;
    }
  }
}

function run(argv) {
  var action = argv && argv.length > 0 ? safeStr(argv[0]).trim() : "locate";
  var preferredApp = argv && argv.length > 1 ? safeStr(argv[1]).trim() : "Gemini";

  if (!isProcessTrusted()) {
    return JSON.stringify({
      ok: false,
      found: false,
      trusted: false,
      error: "macOS Accessibility permission required for AXUIElement control. Grant access to your terminal/Node host in System Settings -> Privacy & Security -> Accessibility."
    });
  }

  var foundProc = findGeminiProcess(preferredApp);
  if (!foundProc) {
    return JSON.stringify({
      ok: false,
      found: false,
      trusted: true,
      error: "Gemini.app process not found (open Gemini Desktop and stay signed in)."
    });
  }

  var mainWin = getMainWindow(foundProc.proc);
  if (!mainWin) {
    return JSON.stringify({
      ok: false,
      found: false,
      trusted: true,
      pid: foundProc.pid,
      appName: foundProc.name,
      error: "Gemini.app has no open window."
    });
  }

  var minimized = isWindowMinimized(mainWin.win);
  var winTitle = "";
  try { winTitle = safeStr(mainWin.win.name()); } catch (e) {}

  if (action === "locate") {
    return JSON.stringify({
      ok: true,
      found: true,
      trusted: true,
      pid: foundProc.pid,
      window_id: mainWin.index,
      minimized: minimized,
      appName: foundProc.name,
      bundleId: foundProc.bundleId,
      raw: foundProc.name + " (pid " + foundProc.pid + ") [window_id: " + mainWin.index + "] " + winTitle
    });
  }

  if (minimized) {
    return JSON.stringify({
      ok: false,
      found: true,
      minimized: true,
      pid: foundProc.pid,
      window_id: mainWin.index,
      error: "Gemini.app is minimized; restore it (can stay in background behind other windows)."
    });
  }

  var scan = scanWindowControls(mainWin.win);

  if (action === "inspect") {
    return JSON.stringify({
      ok: true,
      generating: Boolean(scan.stopEl),
      awaitingApproval: Boolean(scan.awaitingApproval),
      stopTok: scan.stopEl ? scan.stopEl.token : null,
      editTok: scan.editEl ? scan.editEl.token : null,
      sendTok: scan.sendEl ? scan.sendEl.token : null,
      newChatTok: scan.newChatEl ? scan.newChatEl.token : null,
      tree: scan.lines.join("\n")
    });
  }

  if (action === "new_chat") {
    if (!scan.newChatEl) {
      return JSON.stringify({ ok: false, error: "Gemini.app New chat control unavailable." });
    }
    var pressed = pressElement(scan.newChatEl.el);
    return JSON.stringify({ ok: pressed, error: pressed ? null : "Failed to trigger AXPress on New chat control." });
  }

  if (action === "inject") {
    var promptText = readStdinUtf8();
    if (!promptText) {
      return JSON.stringify({ ok: false, error: "Empty prompt received on stdin." });
    }
    if (!scan.editEl) {
      return JSON.stringify({ ok: false, error: "Gemini.app prompt input box not found (keep Gemini window open and logged in)." });
    }
    if (!setElementValue(scan.editEl.el, promptText)) {
      return JSON.stringify({ ok: false, error: "Failed to set AXValue on Gemini.app prompt input box." });
    }

    // Poll briefly for Send button to become enabled after AXValue update
    var sendEl = null;
    for (var retry = 0; retry < 6; retry++) {
      delay(0.3);
      var postScan = scanWindowControls(mainWin.win);
      if (postScan.sendEl) {
        sendEl = postScan.sendEl.el;
        break;
      }
    }
    if (!sendEl) {
      return JSON.stringify({ ok: false, error: "Send button did not appear or become enabled after AXValue update." });
    }
    if (!pressElement(sendEl)) {
      return JSON.stringify({ ok: false, error: "Failed to trigger AXPress on Gemini.app Send button." });
    }
    return JSON.stringify({ ok: true });
  }

  return JSON.stringify({ ok: false, error: "Unknown action: " + action });
}
