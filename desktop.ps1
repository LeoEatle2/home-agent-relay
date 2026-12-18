# Windows Accessibility API only. No global input, clipboard, focus changes or screen coordinates.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Reply($result) {
  [Console]::WriteLine((ConvertTo-Json -InputObject $result -Compress -Depth 5))
  exit 0
}
function Fail([string]$why) { Reply @{ok=$false;error=$why} }
try {
  $r = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())) | ConvertFrom-Json
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
  $A = [Windows.Automation.AutomationElement]
  $T = [Windows.Automation.ControlType]
  $invoke = [Windows.Automation.InvokePattern]::Pattern
  $value = [Windows.Automation.ValuePattern]::Pattern
  $scope = [Windows.Automation.TreeScope]::Descendants
  function WindowsFor($names) {
    Get-Process -Name $names -ErrorAction SilentlyContinue | Where-Object {
      $_.MainWindowHandle -ne 0 -and $_.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId
    }
  }
  if ($r.action -eq 'probe') {
    $agents = @()
    foreach ($prop in $r.clients.PSObject.Properties) {
      if (@(WindowsFor $prop.Value).Count -eq 1) { $agents += $prop.Name }
    }
    Reply @{ok=$true;agents=$agents}
  }
  $processes = @(WindowsFor $r.processes)
  if ($r.fixturePid) { $processes = @($processes | Where-Object { $_.Id -eq $r.fixturePid -and $_.MainWindowTitle -eq "Home Agent Relay UI test" }) }
  if ($processes.Count -ne 1) { Fail 'Expected exactly one open client window' }
  $window = $A::FromHandle($processes[0].MainWindowHandle)
  function Controls($kind) {
    $cond = [Windows.Automation.PropertyCondition]::new($A::ControlTypeProperty,$kind)
    $window.FindAll($scope,$cond) | Where-Object { -not $_.Current.IsOffscreen }
  }
  function Buttons($regex) {
    Controls $T::Button | Where-Object { $_.Current.Name -match $regex -and $_.Current.IsEnabled }
  }
  function ClickOne($regex) {
    $buttons = @(Buttons $regex)
    if ($buttons.Count -ne 1) { Fail 'Button unavailable or ambiguous' }
    $buttons[0].GetCurrentPattern($invoke).Invoke()
  }
  function Editor {
    $all = @(Controls $T::Edit) + @(Controls $T::Document)
    $edits = @($all | Where-Object {
      $_.Current.IsEnabled -and -not $_.Current.IsPassword -and
      $_.Current.Name -notmatch 'Search|Find|搜索|查找' -and $_.GetCurrentPropertyValue($A::IsValuePatternAvailableProperty)
    })
    if ($edits.Count -ne 1) {
      $n = $all.Count
      $m = $edits.Count
      $k = @($window.FindAll($scope,[Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.ControlType.ProgrammaticName }) -join ','
      if ($r.fixturePid) { Fail "Expected a single accessible composer ($m of $n): $k" }
      Fail "Expected a single accessible composer ($m of $n)"
    }
    return $edits[0].GetCurrentPattern($value)
  }
  function Texts { @(Controls $T::Text | ForEach-Object { $_.Current.Name -split "\r?\n" }) }
  function IsBusy {
    return (@(Buttons '^(Stop|Stop generating|Stop response|Interrupt|停止|停止生成|停止响应|中断)(\s.*)?$').Count -gt 0)
  }
  function Idle {
    if (IsBusy) { Fail 'The selected client is busy' }
  }
  function CheckMode {
    if ($r.agent -eq 'codex') {
      $labels = @(Controls $T::Button | ForEach-Object { $_.Current.Name }) -join ' '
      if ($labels -notmatch 'Full access|完全访问' -or $labels -notmatch '6\.3[ -]*Astra' -or $labels -notmatch 'Persistent|持续') {
        Fail 'Confirm 6.3 Astra, persistent and full access in the desktop client'
      }
    }
    if ($r.agent -eq 'claude' -and @(Buttons '^(Claude Code|Code|代码)$').Count -ne 1) { Fail 'Claude Code mode not confirmed' }
  }
  $tag = "HAR-$($r.id)"
  $start = "BEGIN-$($r.jobId)"
  $end = "END-$($r.jobId)"
  $result = @{ok=$true;id=$r.id;jobId=$r.jobId}
  if ($r.action -eq 'result') {
    $texts = @(Texts)
    $result.busy = IsBusy
    $i = [array]::IndexOf($texts,[string]$start)
    $j = [array]::IndexOf($texts,[string]$end)
    if ($i -ge 0 -and $j -gt ($i+1)) {
      $result.text = $texts[($i+1)..($j-1)] -join [Environment]::NewLine
    } else { $result.pending = $true }
    Reply $result
  }
  if ($r.action -notin 'new','follow') { Fail 'Unknown desktop action' }
  Idle
  if ((Editor).Current.Value) { Fail 'Existing draft left intact' }
  if ($r.action -eq 'follow' -and $r.agent -eq 'codex' -and $r.nativeId -and -not ((Texts) -match ([regex]::Escape($tag)))) {
    Start-Process -FilePath ("codex://threads/" + $r.nativeId)
    Start-Sleep -Milliseconds 1700
  }
  if ($r.action -eq 'new') {
    if ($r.agent -eq 'codex') {
      # Only an opaque marker and a newly created, local workspace go in the link.
      $link = 'codex://threads/new?path=' + [Uri]::EscapeDataString($r.cwd) + '&prompt=' + $tag
      Start-Process -FilePath $link
    } else {
      ClickOne '^(New chat|New conversation|New session|新建对话|新对话|开启新对话|新建会话)(\s.*)?$'
    }
    Start-Sleep -Milliseconds 1700
  }
  Idle
  CheckMode
  $editor = Editor
  $expected = if ($r.action -eq 'new' -and $r.agent -eq 'codex') { $tag } else { '' }
  if ($editor.Current.Value.Trim() -cne $expected) { Fail 'Cannot confirm the new composer' }
  if ($r.action -eq 'follow' -and -not ((Texts) -match ([regex]::Escape($tag)))) { Fail 'Reopen the matching client conversation before continuing' }
  $body = "$tag $($r.topic)`n$($r.message)`n`nPlease put $start and $end on separate lines before and after your final answer. Do not use Markdown for these two lines."
  if ($r.action -eq 'new' -and $r.agent -ne 'codex' -and ((Texts) -match 'HAR-[a-f0-9-]{36}')) { Fail 'Previous conversation still visible' }
  $editor.SetValue($body)
  Start-Sleep -Milliseconds 400
  Idle
  if ((Editor).Current.Value.Replace("`r","") -cne $body.Replace("`r","")) { Fail 'Composer did not accept message' }
  $send = @(Buttons '^(Send|Send message|Submit|发送|发送消息|提交)(\s*[(（].*[)）])?$')
  if ($send.Count -ne 1 -or (Editor).Current.Value.Replace("`r","") -cne $body.Replace("`r","")) { Fail 'Cannot confirm send control or draft' }
  $send[0].GetCurrentPattern($invoke).Invoke()
  $result.submitted=$true
  Reply $result
} catch { Fail ("Desktop controls unavailable at line " + $_.InvocationInfo.ScriptLineNumber) }
