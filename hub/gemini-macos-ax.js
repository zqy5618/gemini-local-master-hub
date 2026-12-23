#!/usr/bin/env osascript -l JavaScript
/**
 * gemini-macos-ax.js
 * Native macOS Accessibility (AXUIElement) bridge for ask-gemini-mcp targeting Gemini.app.
 * Executed via: /usr/bin/osascript -l JavaScript hub/gemini-macos-ax.js <locate|inspect|new_chat|inject> [appName] [sendMode]
 * For "inject", prompt text is read as UTF-8 from stdin to avoid argv length limits and shell escaping.
 *
 * Optimizations (v2.11.8 / Issue #13):
 * - Recognizes native Gemini.app Bundle ID `com.google.GeminiMacOS`.
 * - Lazy attribute reads during tree traversal (reads role first; only queries labels/enabled on interactive controls).
 * - Scoped composer-container scanning after locating the prompt box (avoids repeated full-window scans on Send retries).
 * - Multi-strategy Send button resolution for unlabelled native AXButton controls:
 *     1) Explicit label (SEND_RE) or AXIdentifier (SEND_ID_RE)
 *     2) Pre/post-fill state diff (newly appeared or newly enabled button inside the composer container)
 *     3) Composer geometry heuristic (rightmost/bottom-right enabled action button beside the prompt input)
 *     4) Background Return key via CGEventPostToPid (no window activation / no focus steal) with post-send verification
 */

ObjC.import("Cocoa");
ObjC.import("ApplicationServices");
try { ObjC.import("CoreGraphics"); } catch (e) {}

var STOP_RE = /^(?:停止回答|停止生成|停止回應|Stop(?:\s+response)?)$/i;
var EDIT_RE = /(?:为 Gemini 输入提示|Enter a prompt(?: for Gemini)?|Ask Gemini|為 Gemini 輸入提示|輸入提示)/i;
var SEND_RE = /^(?:发送|傳送|提交|Send(?:\s+message)?|Submit)$/i;
var SEND_ID_RE = /(?:^|[_.\-\s])(?:send|submit|composer[_-]?send|prompt[_-]?send)(?:$|[_.\-\s]|button|btn)/i;
var NEW_CHAT_RE = /^(?:发起新对话|新对话|發起新對話|New chat)$/i;
var APPROVAL_RE = /^(?:允许一次|允许|允許一次|允許|Allow once|Allow)$/i;
var NON_SEND_RE = /^(?:停止回答|停止生成|停止回應|Stop(?:\s+response)?|发起新对话|新对话|發起新對話|New chat|允许一次|允许|允許一次|允許|Allow(?:\s+once)?|关闭|取消|Close|Cancel|菜单|侧边栏|Menu|Sidebar|History|Settings|设置|语音|麦克风|听写|Mic|Microphone|Voice|Dictate|Audio|Live|添加|附件|上传|图片|文件|工具|模型|Add|Attach|Upload|File|Image|Photo|Tools?|Model|Plus|\+)$/i;
var NON_SEND_ID_RE = /(?:stop|cancel|close|attach|upload|mic|microphone|voice|audio|dictate|live|new[_-]?chat|sidebar|menu|settings|model|tool|plus|add|allow|approve)/i;
var GENERIC_BUTTON_LABEL_RE = /^(?:button|axbutton|btn|icon)?$/i;

var KNOWN_BUNDLE_IDS = [
  "com.google.GeminiMacOS",
  "com.google.Gemini",
  "com.google.gemini.desktop",
  "com.google.GeminiDesktop",
  "com.google.chrome.app.gemini"
];

var INTERACTIVE_ROLES = {
  AXButton: true,
  AXLink: true,
  AXTextArea: true,
  AXTextField: true,
  AXPopUpButton: true,
  AXMenuButton: true
};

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

function readElementRole(el) {
  try { return safeStr(el.role()); } catch (e) { return ""; }
}

function readElementMeta(el, knownRole) {
  var role = knownRole || readElementRole(el);
  var title = "";
  var desc = "";
  var help = "";
  var identifier = "";
  var enabled = true;
  try { title = safeStr(el.title()); } catch (e) {}
  try { desc = safeStr(el.description()); } catch (e) {}
  try { help = safeStr(el.help()); } catch (e) {}
  try { identifier = safeStr(el.attributes.byName("AXIdentifier").value()); } catch (e) {}
  try {
    var enAttr = el.attributes.byName("AXEnabled").value();
    if (enAttr !== null && enAttr !== undefined) enabled = Boolean(enAttr);
  } catch (e) {}
  var label = title || desc || help || "";
  return {
    role: role,
    title: title,
    desc: desc,
    help: help,
    identifier: identifier,
    label: label,
    enabled: enabled
  };
}

function readElementFrame(el) {
  try {
    var pos = el.position();
    var sz = el.size();
    if (pos && sz && pos.length >= 2 && sz.length >= 2) {
      var x = Number(pos[0]);
      var y = Number(pos[1]);
      var w = Number(sz[0]);
      var h = Number(sz[1]);
      if (isFinite(x) && isFinite(y) && isFinite(w) && isFinite(h) && w > 0 && h > 0) {
        return { x: x, y: y, w: w, h: h, cx: x + w / 2, cy: y + h / 2 };
      }
    }
  } catch (e) {}
  return null;
}

function readElementValue(el) {
  try {
    return safeStr(el.attributes.byName("AXValue").value());
  } catch (e) {
    try { return safeStr(el.value()); } catch (e2) { return ""; }
  }
}

function isExcludedSendButton(meta) {
  var label = safeStr(meta.label).trim();
  var id = safeStr(meta.identifier).trim();
  if (label && NON_SEND_RE.test(label)) return true;
  if (id && NON_SEND_ID_RE.test(id)) return true;
  return false;
}

function isExplicitSendButton(meta) {
  if (!meta.enabled || isExcludedSendButton(meta)) return false;
  var label = safeStr(meta.label).trim();
  var id = safeStr(meta.identifier).trim();
  if (label && SEND_RE.test(label)) return true;
  if (id && SEND_ID_RE.test(id)) return true;
  return false;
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

  var queue = [{ el: win, depth: 0, ancestors: [] }];
  while (queue.length > 0 && visited < maxNodes) {
    var cur = queue.shift();
    visited++;
    var role = readElementRole(cur.el);

    if (INTERACTIVE_ROLES[role]) {
      var meta = readElementMeta(cur.el, role);
      var label = meta.label.trim();
      var idTag = meta.identifier ? " id=" + meta.identifier.replace(/\s+/g, "_") : "";

      if (label || meta.identifier) {
        result.lines.push(
          "[" + visited + "] " + role + ' "' + label.replace(/"/g, "'") + '"' +
          idTag +
          (meta.enabled ? "" : " enabled=false")
        );
      }

      if (role === "AXButton" || role === "AXLink") {
        if (!result.stopEl && STOP_RE.test(label) && meta.enabled) {
          result.stopEl = { el: cur.el, token: "ax:" + visited, label: label };
        }
        if (!result.sendEl && isExplicitSendButton(meta)) {
          result.sendEl = { el: cur.el, token: "ax:" + visited, label: label || meta.identifier };
        }
        if (!result.newChatEl && NEW_CHAT_RE.test(label) && meta.enabled) {
          result.newChatEl = { el: cur.el, token: "ax:" + visited, label: label };
        }
        if (APPROVAL_RE.test(label) && meta.enabled) {
          result.awaitingApproval = true;
        }
      } else if (role === "AXTextArea" || role === "AXTextField") {
        if (meta.enabled) {
          var nodeInfo = {
            el: cur.el,
            token: "ax:" + visited,
            label: label,
            ancestors: cur.ancestors
          };
          if (!result.editEl && EDIT_RE.test(label)) {
            result.editEl = nodeInfo;
          } else if (!result.fallbackEditEl) {
            result.fallbackEditEl = nodeInfo;
          }
        }
      }
    }

    if (cur.depth < maxDepth) {
      try {
        var children = cur.el.uiElements();
        if (children && children.length) {
          var nextAncestors = [cur.el].concat(cur.ancestors).slice(0, 4);
          for (var i = 0; i < children.length && visited + queue.length < maxNodes; i++) {
            queue.push({ el: children[i], depth: cur.depth + 1, ancestors: nextAncestors });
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

function scanScopedButtons(rootEl, maxNodes, maxDepth) {
  var limitNodes = maxNodes || 90;
  var limitDepth = maxDepth || 6;
  var visited = 0;
  var buttons = [];
  var hasStop = false;
  var queue = [{ el: rootEl, depth: 0 }];

  while (queue.length > 0 && visited < limitNodes) {
    var cur = queue.shift();
    visited++;
    var role = readElementRole(cur.el);

    if (role === "AXButton") {
      var meta = readElementMeta(cur.el, role);
      var label = meta.label.trim();
      var frame = readElementFrame(cur.el);
      if (STOP_RE.test(label) && meta.enabled) {
        hasStop = true;
      }
      buttons.push({
        el: cur.el,
        index: buttons.length,
        label: label,
        identifier: meta.identifier,
        enabled: meta.enabled,
        frame: frame,
        meta: meta
      });
    }

    if (cur.depth < limitDepth) {
      try {
        var children = cur.el.uiElements();
        if (children && children.length) {
          for (var i = 0; i < children.length && visited + queue.length < limitNodes; i++) {
            queue.push({ el: children[i], depth: cur.depth + 1 });
          }
        }
      } catch (e) {}
    }
  }

  return { buttons: buttons, visited: visited, hasStop: hasStop };
}

function findComposerRoot(editNode, mainWin) {
  var ancestors = (editNode && editNode.ancestors) ? editNode.ancestors : [];
  var bestRoot = null;
  var bestScan = null;

  for (var i = 0; i < ancestors.length; i++) {
    var candidate = ancestors[i];
    var scoped = scanScopedButtons(candidate, 90, 6);
    if (scoped.buttons.length > 0) {
      bestRoot = candidate;
      bestScan = scoped;
      // Prefer a container that includes the composer action bar (typically >= 2 buttons) while staying compact.
      if (scoped.buttons.length >= 2 || scoped.visited >= 25) {
        return { root: bestRoot, scan: bestScan, scope: "ancestor_" + (i + 1) };
      }
    }
  }

  if (bestRoot && bestScan) {
    return { root: bestRoot, scan: bestScan, scope: "ancestor_single" };
  }
  return { root: mainWin, scan: scanScopedButtons(mainWin, 220, 8), scope: "window_fallback" };
}

function buttonMatchKey(btn) {
  if (btn.identifier) return "id:" + btn.identifier;
  if (btn.frame) {
    var gx = Math.round(btn.frame.cx / 18);
    var gy = Math.round(btn.frame.cy / 18);
    return "pos:" + gx + "," + gy;
  }
  return "idx:" + btn.index + ":" + btn.label;
}

function isInComposerSendZone(btn, editFrame) {
  if (!btn.frame) return false;
  // Filter out tiny decorative buttons or giant layout containers
  if (btn.frame.w < 12 || btn.frame.h < 12 || btn.frame.w > 180 || btn.frame.h > 100) return false;
  if (!editFrame) return true;
  var rightHalf = btn.frame.cx >= (editFrame.x + editFrame.w * 0.45);
  var nearVertical = btn.frame.cy >= (editFrame.y - 45) && btn.frame.cy <= (editFrame.y + editFrame.h + 100);
  return rightHalf && nearVertical;
}

function pickRightmostCandidate(candidates, editFrame) {
  if (!candidates || candidates.length === 0) return null;
  var scored = candidates.slice().sort(function (a, b) {
    var aZone = isInComposerSendZone(a, editFrame) ? 1 : 0;
    var bZone = isInComposerSendZone(b, editFrame) ? 1 : 0;
    if (aZone !== bZone) return bZone - aZone;
    var ax = a.frame ? a.frame.cx : a.index;
    var bx = b.frame ? b.frame.cx : b.index;
    if (Math.abs(bx - ax) > 6) return bx - ax;
    var ay = a.frame ? a.frame.cy : 0;
    var by = b.frame ? b.frame.cy : 0;
    return by - ay;
  });
  return scored[0];
}

function resolveSendButton(preButtons, postButtons, editFrame, allowGeometryFallback) {
  // Priority 1: Explicit label (SEND_RE) or AXIdentifier (SEND_ID_RE)
  var explicitMatches = postButtons.filter(function (b) { return isExplicitSendButton(b.meta); });
  if (explicitMatches.length > 0) {
    return { button: pickRightmostCandidate(explicitMatches, editFrame), method: "ax_label" };
  }

  // Priority 2: Pre/post-fill state diff (newly appeared, newly enabled, or changed label/id in composer)
  var preMap = {};
  for (var i = 0; i < preButtons.length; i++) {
    preMap[buttonMatchKey(preButtons[i])] = preButtons[i];
  }
  var diffMatches = [];
  for (var j = 0; j < postButtons.length; j++) {
    var pb = postButtons[j];
    if (!pb.enabled || isExcludedSendButton(pb.meta)) continue;
    var prev = preMap[buttonMatchKey(pb)];
    var newlyAppeared = !prev;
    var newlyEnabled = prev && !prev.enabled && pb.enabled;
    var labelChanged = prev && (prev.label !== pb.label || prev.identifier !== pb.identifier);
    if (newlyAppeared || newlyEnabled || labelChanged) {
      diffMatches.push(pb);
    }
  }
  if (diffMatches.length > 0) {
    return { button: pickRightmostCandidate(diffMatches, editFrame), method: "ax_diff" };
  }

  // Priority 3: Geometry heuristic for unlabelled native AXButton controls (e.g. AXButton "button")
  if (allowGeometryFallback) {
    var geomMatches = postButtons.filter(function (b) {
      if (!b.enabled || isExcludedSendButton(b.meta)) return false;
      if (!isInComposerSendZone(b, editFrame)) return false;
      // Prefer unlabelled or generic "button" controls; avoid clicking unrelated clearly named buttons
      return GENERIC_BUTTON_LABEL_RE.test(b.label) || !b.label;
    });
    if (geomMatches.length > 0) {
      return { button: pickRightmostCandidate(geomMatches, editFrame), method: "ax_geometry" };
    }
  }

  return null;
}

function summarizeButtons(buttons) {
  return buttons.slice(0, 16).map(function (b) {
    return {
      idx: b.index,
      label: b.label,
      id: b.identifier || "",
      enabled: b.enabled,
      frame: b.frame ? [Math.round(b.frame.x), Math.round(b.frame.y), Math.round(b.frame.w), Math.round(b.frame.h)] : null
    };
  });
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

function sendBackgroundReturnToPid(pid, editEl) {
  try {
    try { editEl.attributes.byName("AXFocused").value = true; } catch (e) {}
    delay(0.1);
    var keyDown = $.CGEventCreateKeyboardEvent(null, 36, true);
    var keyUp = $.CGEventCreateKeyboardEvent(null, 36, false);
    if (!keyDown || !keyUp) return false;
    $.CGEventPostToPid(pid, keyDown);
    delay(0.05);
    $.CGEventPostToPid(pid, keyUp);
    try { $.CFRelease(keyDown); } catch (e) {}
    try { $.CFRelease(keyUp); } catch (e) {}
    return true;
  } catch (e) {
    return false;
  }
}

function verifyPromptSent(editEl, composerRoot, initialLen) {
  var clearThreshold = Math.min(20, Math.floor(initialLen * 0.25));
  for (var i = 0; i < 4; i++) {
    delay(0.35);
    var curVal = readElementValue(editEl).trim();
    if (!curVal || curVal.length <= clearThreshold) {
      return { verified: true, reason: "input_cleared" };
    }
    var check = scanScopedButtons(composerRoot, 60, 5);
    if (check.hasStop) {
      return { verified: true, reason: "stop_appeared" };
    }
  }
  return { verified: false, reason: "unconfirmed" };
}

function run(argv) {
  var action = argv && argv.length > 0 ? safeStr(argv[0]).trim() : "locate";
  var preferredApp = argv && argv.length > 1 ? safeStr(argv[1]).trim() : "Gemini";
  var sendMode = argv && argv.length > 2 ? safeStr(argv[2]).trim().toLowerCase() : "auto";
  if (sendMode !== "ax_only" && sendMode !== "manual") sendMode = "auto";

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

    var editFrame = readElementFrame(scan.editEl.el);
    var composer = findComposerRoot(scan.editEl, mainWin.win);
    var preButtons = composer.scan.buttons;

    if (!setElementValue(scan.editEl.el, promptText)) {
      return JSON.stringify({ ok: false, error: "Failed to set AXValue on Gemini.app prompt input box." });
    }

    if (sendMode === "manual") {
      return JSON.stringify({
        ok: true,
        method: "manual_fill_only",
        verified: false,
        manualConfirmRequired: true,
        scope: composer.scope
      });
    }

    // Poll ONLY the compact composer subtree for the Send button (milliseconds instead of full-tree rescan)
    var resolved = null;
    var lastPostButtons = preButtons;
    for (var retry = 0; retry < 6; retry++) {
      delay(0.35);
      var postScan = scanScopedButtons(composer.root, 90, 6);
      lastPostButtons = postScan.buttons;
      resolved = resolveSendButton(preButtons, lastPostButtons, editFrame, retry >= 1);
      if (resolved && resolved.button) break;
    }

    if (resolved && resolved.button) {
      if (!pressElement(resolved.button.el)) {
        return JSON.stringify({
          ok: false,
          error: "Failed to trigger AXPress on Gemini.app Send button (" + resolved.method + ").",
          diagnostics: {
            scope: composer.scope,
            method: resolved.method,
            editFrame: editFrame,
            buttons: summarizeButtons(lastPostButtons)
          }
        });
      }
      var checkAx = verifyPromptSent(scan.editEl.el, composer.root, promptText.length);
      return JSON.stringify({
        ok: true,
        method: resolved.method,
        verified: checkAx.verified,
        verifyReason: checkAx.reason,
        scope: composer.scope
      });
    }

    // Fallback (auto mode): post background Return key directly to Gemini.app PID without stealing focus
    if (sendMode === "auto") {
      var posted = sendBackgroundReturnToPid(foundProc.pid, scan.editEl.el);
      if (posted) {
        var checkKey = verifyPromptSent(scan.editEl.el, composer.root, promptText.length);
        if (checkKey.verified) {
          return JSON.stringify({
            ok: true,
            method: "cgevent_return",
            verified: true,
            verifyReason: checkKey.reason,
            scope: composer.scope
          });
        }
      }
    }

    return JSON.stringify({
      ok: false,
      error: "Send button did not appear or could not be reliably triggered after AXValue update (prompt was filled; set ASK_GEMINI_MACOS_SEND_MODE=manual to confirm manually).",
      diagnostics: {
        scope: composer.scope,
        bundleId: foundProc.bundleId,
        sendMode: sendMode,
        editFrame: editFrame,
        preButtonCount: preButtons.length,
        buttons: summarizeButtons(lastPostButtons)
      }
    });
  }

  return JSON.stringify({ ok: false, error: "Unknown action: " + action });
}
