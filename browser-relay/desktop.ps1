# DSH Desktop同梱のランタイムをNodeモードで使う。DSHアプリは起動・再起動しない。
param(
  [Parameter(Mandatory, Position = 0)][ValidateSet('start', 'list', 'pair', 'probe')][string]$Action,
  [Parameter(Position = 1)][string]$ExtensionId
)
$ErrorActionPreference = 'Stop'
$runtime = $env:DSH_NODE_EXECUTABLE
if (-not $runtime) { $runtime = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe' }
if (-not (Test-Path -LiteralPath $runtime -PathType Leaf)) { throw 'DSH Desktopの実行ファイルが見つかりません。' }
$install = $env:DSH_INSTALL_DIR
if (-not $install) { $install = Join-Path (Split-Path -Parent $runtime) 'resources\app.asar\dsh\node_modules\@deepseek-ai\dsh' }
$dshHomePath = $env:DSH_HOME
if (-not $dshHomePath) { $dshHomePath = Join-Path $HOME '.dsh' }
$start = [System.Diagnostics.ProcessStartInfo]::new($runtime)
$start.ArgumentList.Add((Join-Path $PSScriptRoot 'desktop.mjs'))
$start.ArgumentList.Add($Action)
if ($ExtensionId) { $start.ArgumentList.Add($ExtensionId) }
$start.Environment['DSH_INSTALL_DIR'] = $install
$start.Environment['DSH_HOME'] = $dshHomePath
$start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
$start.UseShellExecute = $false
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
$start.StandardErrorEncoding = [System.Text.Encoding]::UTF8
$child = [System.Diagnostics.Process]::Start($start)
try {
  $failure = $child.StandardError.ReadToEndAsync()
  while ($null -ne ($line = $child.StandardOutput.ReadLine())) { Write-Output $line }
  $child.WaitForExit()
  [Console]::Error.Write($failure.Result)
  exit $child.ExitCode
} finally {
  if (-not $child.HasExited) { $child.Kill(); $child.WaitForExit() }
  $child.Dispose()
}
