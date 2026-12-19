import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import type { MediaSessionInfo } from '../shared/types'

const SCRIPT = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait(5000) | Out-Null
  return $task.Result
}
$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
function Get-BrowserUrl([string]$appId) {
  $name = [System.IO.Path]::GetFileNameWithoutExtension($appId)
  if ($name -notmatch 'chrome|msedge|firefox|brave|opera') { return $null }
  foreach ($p in (Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })) {
    try {
      $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $p.Id)
      $win = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
      if (-not $win) { continue }
      $editType = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
      $edits = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editType)
      foreach ($edit in $edits) {
        try {
          $pattern = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
          $value = $pattern.Current.Value
          if ($value -match '^https?://') { return $value }
        } catch {}
      }
    } catch {}
  }
  return $null
}
foreach ($s in $mgr.GetSessions()) {
  $props = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  $info = $s.GetPlaybackInfo()
  $url = Get-BrowserUrl $s.SourceAppUserModelId
  [pscustomobject]@{ app = $s.SourceAppUserModelId; title = $props.Title; artist = $props.Artist; status = [string]$info.PlaybackStatus; url = $url } | ConvertTo-Json -Compress
}
`

export function listMediaSessions(): Promise<MediaSessionInfo[]> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve([])
      return
    }
    let script = path.join(app.getPath('userData'), '.now-playing.ps1')
    try {
      fs.writeFileSync(script, SCRIPT, 'utf8')
    } catch {
      script = path.join(app.getPath('temp'), 'omnifetch-now-playing.ps1')
      fs.writeFileSync(script, SCRIPT, 'utf8')
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      { timeout: 12000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        if (err) {
          resolve([])
          return
        }
        const sessions: MediaSessionInfo[] = []
        for (const line of String(stdout || '').split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('{')) continue
          try {
            const data = JSON.parse(trimmed) as MediaSessionInfo
            if (data && data.app) sessions.push(data)
          } catch {
            /* ignore */
          }
        }
        resolve(sessions)
      }
    )
  })
}
