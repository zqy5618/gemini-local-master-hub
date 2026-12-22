param([long]$WindowId, [int]$ProcessId, [ValidateSet('new','send')] [string]$Action)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class GeminiAccessibility {
    [DllImport("oleacc.dll")]
    public static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid,
        [MarshalAs(UnmanagedType.Interface)] out object acc);
}
"@
$process = Get-Process -Id $ProcessId
if ($process.ProcessName -ne 'Gemini' -or $process.MainWindowHandle.ToInt64() -ne $WindowId) {
    throw 'Gemini window changed'
}
$element = [Windows.Automation.AutomationElement]
$root = $element::FromHandle([IntPtr]$WindowId)
function Find-Control($names) {
    foreach ($name in $names) {
        $condition = [Windows.Automation.PropertyCondition]::new($element::NameProperty, $name)
        $item = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
        if ($item -and $item.Current.IsEnabled -and !$item.Current.IsOffscreen) { return $item }
    }
    throw 'Gemini control unavailable'
}
$edit = Find-Control @('为 Gemini 输入提示','Enter a prompt for Gemini','Ask Gemini','為 Gemini 輸入提示','輸入提示')
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$expected = [Console]::In.ReadToEnd()
function Read-Prompt {
    $value = $edit.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
    return ($value -replace '\r','').Trim()
}
if ($Action -eq 'send') {
    $button = Find-Control @('发送','傳送','Send','Send message')
    $roles = @(43)
} else {
    $button = Find-Control @('发起新对话','新对话','發起新對話','New chat')
    $roles = @(30, 43)
}
# Resolve the accessible object within this renderer only. Never click the covering window.
$parent = $button
while ($parent -and !$parent.Current.NativeWindowHandle) {
    $parent = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($parent)
}
if (!$parent -or $parent.Current.ClassName -ne 'Chrome_RenderWidgetHostHWND') { throw 'Renderer unavailable' }
$guid = [guid]'618736E0-3C3D-11CF-810C-00AA00389B71'
for ($attempt = 0; $attempt -lt 6; $attempt++) {
    if ($attempt) { Start-Sleep -Milliseconds 250 }
    $obj = $null
    $hr = [GeminiAccessibility]::AccessibleObjectFromWindow($parent.Current.NativeWindowHandle, [uint32]4294967292, [ref]$guid, [ref]$obj)
    if ($hr -ne 0) { throw 'MSAA unavailable' }
    $b = $button.Current.BoundingRectangle
    for ($i = 0; $i -lt 20; $i++) {
        $next = $obj.accHitTest([int]($b.X+$b.Width/2), [int]($b.Y+$b.Height/2))
        if (!$next -or $next -is [int]) { break }
        $obj = $next
        if (($roles -contains $obj.accRole(0)) -and $obj.accName(0) -eq $button.Current.Name) {
            if ($Action -eq 'send' -and (Read-Prompt) -cne ($expected -replace '\r','').Trim()) { throw 'Prompt changed before send' }
            $obj.accDoDefaultAction(0)
            return
        }
    }
}
throw 'Gemini control mismatch'
