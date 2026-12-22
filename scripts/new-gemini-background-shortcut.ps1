param(
    [string]$GeminiPath = "$env:LOCALAPPDATA\Google\Gemini\Gemini.exe",
    [string]$ShortcutPath = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Gemini (background).lnk')
)
$ErrorActionPreference = 'Stop'
$exe = Get-Item -LiteralPath $GeminiPath
if ($exe.Name -ne 'Gemini.exe' -or $exe.PSIsContainer) { throw 'Expected a Gemini.exe file' }
if (Test-Path -LiteralPath $ShortcutPath) { throw "Shortcut already exists: $ShortcutPath" }
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($ShortcutPath)
$link.TargetPath = $exe.FullName
$link.WorkingDirectory = $exe.DirectoryName
$link.Arguments = '--disable-features=CalculateNativeWinOcclusion'
$link.Save()
